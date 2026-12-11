import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { translatePgSqlToSqlite } from '../db/sqlDialect.js';
import { DbPool, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('SQLite Embedded Engine Parity', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-sqlite-parity-'));
    dbPath = path.join(tmpDir, 'kilifi-pos.sqlite');
    process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.HYBRID_LOCAL_MODE = 'false';
    process.env.USE_EMBEDDED_SQLITE = 'true';
    process.env.USE_EMBEDDED_PG = 'false';

    db = await createEmbeddedSqlitePool(dbPath);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    const loginRes = await request(app).post('/api/auth/login').send({
      username: 'admin',
      password: env.seedAdminPassword,
    });
    expect(loginRes.status).toBe(200);
    adminToken = loginRes.body.token;
  });

  afterAll(async () => {
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.BACKUP_DIR;
    delete process.env.HYBRID_LOCAL_MODE;
    delete process.env.USE_EMBEDDED_SQLITE;
    delete process.env.USE_EMBEDDED_PG;
  });

  it('translates PostgreSQL SQL syntax to SQLite safely without corrupting literals', () => {
    const input = `
      SELECT id, '100::int FOR UPDATE $1' AS lit
      FROM sales s
      WHERE s.id = ANY($1::uuid[])
        AND s.receipt_number ILIKE $2
      FOR UPDATE OF s
    `;
    const out = translatePgSqlToSqlite(input);
    expect(out).toContain(`'100::int FOR UPDATE $1'`);
    expect(out).toContain('IN (SELECT value FROM json_each(?1))');
    expect(out).toContain('LIKE ?2');
    expect(out).not.toContain('FOR UPDATE OF s');
    expect(out).not.toContain('::uuid[]');
  });

  it('reports dbEngine=sqlite and has all 22 schema_migrations recorded', async () => {
    const statusRes = await request(app).get('/api/hybrid/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.dbEngine).toBe('sqlite');
    expect(statusRes.body.hasLocalUsers).toBe(true);

    const migRes = await db.query<{ count: number }>('SELECT COUNT(*) AS count FROM schema_migrations');
    expect(Number(migRes.rows[0]?.count)).toBe(22);
  });

  it('supports shift, sale, purchase, expenditure, stock adjustment, in-house settlement, reports, and backup', async () => {
    const authHeader = { Authorization: `Bearer ${adminToken}` };

    // 1. Open shift
    const openShiftRes = await request(app).post('/api/shifts/open').set(authHeader).send({
      terminalId: 'WIN-TEST-01',
      openingFloat: 1500,
    });
    expect(openShiftRes.status).toBe(201);
    const shiftId = openShiftRes.body.shift.id;

    // 2. Create a product to test inventory, sales, purchases & adjustments
    const catRes = await request(app).get('/api/catalog').set(authHeader);
    expect(catRes.status).toBe(200);
    const cat = catRes.body.categories.find((c: any) => !c.requires_flavour) || catRes.body.categories[0];
    expect(cat).toBeTruthy();
    const createProdRes = await request(app)
      .post('/api/catalog/products')
      .set(authHeader)
      .send({
        category_id: cat.id,
        name: 'SQLite Parity Cone',
        base_price: 200,
        stock_units: 20,
        low_stock_threshold: 5,
        is_active: true,
      });
    expect(createProdRes.status).toBe(201);
    const product = createProdRes.body.product;
    const initialStock = Number(product.stock_units);

    // 3. Purchase 1 packet
    const purchaseRes = await request(app)
      .post('/api/purchases/product-stock')
      .set(authHeader)
      .send({
        productId: product.id,
        packetsPurchased: 1,
        subtotal: 500,
        vatTreatment: 'EXEMPT',
        clientPurchaseId: uuidv4(),
      });
    expect(purchaseRes.status).toBe(201);
    const expectedAfterPurchase = initialStock + Number(product.scoops_per_packet || 1);

    // 4. Create IN_HOUSE sale
    const lineTotal = Number(product.base_price) * 2;
    const saleRes = await request(app)
      .post('/api/sales')
      .set(authHeader)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WIN-TEST-01',
        shiftId,
        items: [{ productId: product.id, quantity: 2, hasToppings: false }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Staff Member',
        inHouseStatus: 'UNPAID',
      });
    expect(saleRes.status).toBe(201);
    const inHousePaymentId = saleRes.body.payments[0].id;

    // 4b. Manual M-Pesa sale (verifies lockMpesaRef + isMpesaRefUsed on SQLite)
    const mpesaSaleRes = await request(app)
      .post('/api/sales')
      .set(authHeader)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WIN-TEST-01',
        shiftId,
        items: [{ productId: product.id, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
        transactionReference: `MP${uuidv4().replace(/-/g, '').slice(0, 8).toUpperCase()}`,
      });
    expect(mpesaSaleRes.status).toBe(201);

    // 5. Settle IN_HOUSE payment
    const settleRes = await request(app)
      .post(`/api/payments/${inHousePaymentId}/settle-in-house`)
      .set(authHeader)
      .send({
        amount: lineTotal,
        settledMethod: 'CASH',
        clientSettlementId: uuidv4(),
      });
    expect(settleRes.status).toBe(200);
    const settledCheck = await db.query<{ in_house_settled: boolean }>(
      'SELECT in_house_settled FROM payments WHERE id = $1',
      [inHousePaymentId]
    );
    expect(settledCheck.rows[0]?.in_house_settled).toBe(true);

    // 6. Stock adjustment (-1)
    const adjRes = await request(app)
      .patch(`/api/catalog/products/${product.id}`)
      .set(authHeader)
      .send({
        stock_units: expectedAfterPurchase - 4,
      });
    expect(adjRes.status).toBe(200);
    expect(Number(adjRes.body.product.stock_units)).toBe(expectedAfterPurchase - 4);

    // 7. Submit & approve expenditure
    const expCreate = await request(app).post('/api/expenditures').set(authHeader).send({
      clientExpenseId: uuidv4(),
      purchasedByName: 'Tester',
      description: 'Paper cups',
      category: 'SUPPLIES',
      quantity: 2,
      unitOfMeasure: 'Packs',
      unitCost: 250,
    });
    expect(expCreate.status).toBe(201);
    const expApprove = await request(app)
      .post(`/api/expenditures/${expCreate.body.expenditure.id}/approve`)
      .set(authHeader)
      .send({ reviewNote: 'Approved in SQLite parity test' });
    expect(expApprove.status).toBe(200);

    // 8. Reports (verifies periodExpr SQLite day/week/month)
    const salesReportRes = await request(app).get('/api/reports/overview').set(authHeader);
    expect(salesReportRes.status).toBe(200);
    expect(salesReportRes.body).toBeTruthy();

    const expSummaryRes = await request(app).get('/api/expenditures/reports').set(authHeader);
    expect(expSummaryRes.status).toBe(200);
    expect(expSummaryRes.body).toBeTruthy();

    // 9. Backup + verify + restore (verifies PRAGMA table_info allowlist)
    const backupCreate = await request(app).post('/api/data-management/backups/create').set(authHeader).send({});
    expect(backupCreate.status).toBe(200);
    const filename = backupCreate.body.backupFile;
    const backupVerify = await request(app)
      .post(`/api/data-management/backups/${filename}/verify`)
      .set(authHeader)
      .send({});
    expect(backupVerify.status).toBe(200);
    expect(backupVerify.body.valid).toBe(true);

    const backupRestore = await request(app)
      .post(`/api/data-management/backups/${filename}/restore`)
      .set(authHeader)
      .send({ password: env.seedAdminPassword, confirmed: true });
    expect(backupRestore.status).toBe(200);

    // 10. Close shift
    const closeShiftRes = await request(app)
      .post(`/api/shifts/${shiftId}/close`)
      .set(authHeader)
      .send({ actualClosingCash: 1500 + lineTotal });
    expect(closeShiftRes.status).toBe(200);
  });
});
