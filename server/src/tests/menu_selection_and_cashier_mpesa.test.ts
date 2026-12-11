import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { runMigrations } from '../db/migrate.js';
import { DbExecutor, DbPool, QueryResult, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

function createPglitePool(pg: PGlite): DbPool {
  const exec = (target: { query: PGlite['query']; exec: PGlite['exec'] }) => ({
    query: async <T = any>(text: string, params?: any[]): Promise<QueryResult<T>> => {
      const res = await target.query<T>(text, params);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
    exec: async (sql: string) => {
      await target.exec(sql);
    },
  });
  return {
    ...exec(pg),
    transaction: async <T>(fn: (client: DbExecutor) => Promise<T>) =>
      pg.transaction((tx) => fn(exec(tx as any))),
    close: async () => {
      await pg.close();
    },
  };
}

describe('Priority Fix: Direct Menu Selection (No Flavour Popup) & Cashier M-Pesa Verification', () => {
  let db: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let adminId: string;
  let cashier1Token: string;
  let cashier1Id: string;
  let cashier2Token: string;

  beforeAll(async () => {
    process.env.HYBRID_LOCAL_MODE = 'false';
    const pg = new PGlite();
    db = createPglitePool(pg);
    setDb(db);
    await runMigrations(db);
    await seedDatabase(db);
    app = createApp();

    const adminLogin = await request(app).post('/api/auth/login').send({
      username: 'admin',
      password: env.seedAdminPassword,
    });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.token;
    adminId = adminLogin.body.user.id;

    const c1Create = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'pos_cashier_1',
        full_name: 'POS Cashier 1',
        password: 'CashierPass!2026',
        role: 'CASHIER',
      });
    expect(c1Create.status).toBe(201);
    cashier1Id = c1Create.body.user.id;

    const c1Login = await request(app).post('/api/auth/login').send({
      username: 'pos_cashier_1',
      password: 'CashierPass!2026',
    });
    cashier1Token = c1Login.body.token;

    const c2Create = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'pos_cashier_2',
        full_name: 'POS Cashier 2',
        password: 'CashierPass!2026',
        role: 'CASHIER',
      });
    expect(c2Create.status).toBe(201);

    const c2Login = await request(app).post('/api/auth/login').send({
      username: 'pos_cashier_2',
      password: 'CashierPass!2026',
    });
    cashier2Token = c2Login.body.token;
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('Task 1: removes forced flavour-selection modal in PosPage and sells Blackish, requires_flavour items, all categories, and newly created items directly with accurate pricing & stock deduction', async () => {
    // 1. Verify PosPage.tsx removed the forced flavour picker workflow at source level
    const posPageSrc = fs.readFileSync(
      path.resolve(process.cwd(), '../client/src/pages/PosPage.tsx'),
      'utf8'
    );
    expect(posPageSrc).not.toContain('flavourPickerProduct');
    expect(posPageSrc).not.toContain('Select Flavour for');
    expect(posPageSrc).not.toContain('Choose from {activeFlavours.length} menu flavours');

    // 2. Verify TransactionsPage & PosPage expose verification cleanly to Cashiers without granting refund/admin UI
    const txPageSrc = fs.readFileSync(
      path.resolve(process.cwd(), '../client/src/pages/TransactionsPage.tsx'),
      'utf8'
    );
    expect(txPageSrc).toContain('canVerifyMpesa');

    // 3. Create categories and menu items covering Blackish, requires_flavour=true (no flavour_id), regular, and pre-linked items
    const flavCatRes = await db.query<{ id: string }>(
      `INSERT INTO categories (name, sort_order, has_toppings_option, requires_flavour, is_active)
       VALUES ('Signature Shakes', 91, TRUE, TRUE, TRUE)
       RETURNING id`
    );
    const flavCatId = flavCatRes.rows[0].id;

    const stdCatRes = await db.query<{ id: string }>(
      `INSERT INTO categories (name, sort_order, has_toppings_option, requires_flavour, is_active)
       VALUES ('Retail Drinks', 92, FALSE, FALSE, TRUE)
       RETURNING id`
    );
    const stdCatId = stdCatRes.rows[0].id;

    // Seed/create Blackish (under a requires_flavour category, no flavour_id)
    const blackishRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: flavCatId,
        name: 'Blackish',
        base_price: 350,
        toppings_price: 400,
        stock_units: 20,
      });
    expect(blackishRes.status).toBe(201);
    const blackish = blackishRes.body.product;
    expect(blackish.flavour_id).toBeNull();

    // Another newly created product in a requires_flavour category without flavour_id
    const newItemRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: flavCatId,
        name: 'Mango Freeze Special',
        base_price: 300,
        stock_units: 15,
      });
    expect(newItemRes.status).toBe(201);
    const newItem = newItemRes.body.product;

    // Item in a category that never required flavour selection
    const waterRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: stdCatId,
        name: 'Still Water 500ml',
        base_price: 60,
        stock_units: 30,
      });
    expect(waterRes.status).toBe(201);
    const water = waterRes.body.product;

    // Also include seeded scoop product across existing categories
    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${cashier1Token}`);
    expect(catRes.status).toBe(200);
    const seededProduct = catRes.body.products.find(
      (p: any) => p.name !== 'Blackish' && p.name !== 'Mango Freeze Special' && p.name !== 'Still Water 500ml' && Number(p.stock_units) >= 2
    );
    expect(seededProduct).toBeTruthy();

    // 4. Open order endpoint also succeeds without flavourId for Blackish / requires_flavour items
    const openOrderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'POS-1',
        customerLabel: 'Walk-in Direct',
        items: [
          {
            key: `${blackish.id}_none_plain`,
            productId: blackish.id,
            productName: blackish.name,
            categoryName: 'Signature Shakes',
            quantity: 2,
            hasToppings: false,
          },
          {
            key: `${newItem.id}_none_plain`,
            productId: newItem.id,
            productName: newItem.name,
            categoryName: 'Signature Shakes',
            quantity: 1,
            hasToppings: false,
          },
        ],
      });
    expect(openOrderRes.status).toBe(201);

    // 5. Direct checkout with Blackish (toppings quantity 2), Mango Freeze Special (quantity 1), Still Water (quantity 3), and seeded item (quantity 1) without selecting a flavour
    const expectedTotal =
      400 * 2 + // Blackish w/ toppings
      300 * 1 + // Mango Freeze Special
      60 * 3 + // Still Water
      Number(seededProduct.base_price) * 1;

    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'POS-1',
        openOrderId: openOrderRes.body.order.id,
        items: [
          { productId: blackish.id, flavourId: null, hasToppings: true, quantity: 2 },
          { productId: newItem.id, flavourId: null, hasToppings: false, quantity: 1 },
          { productId: water.id, flavourId: null, hasToppings: false, quantity: 3 },
          { productId: seededProduct.id, flavourId: seededProduct.flavour_id ?? null, hasToppings: false, quantity: 1 },
        ],
        paymentMethod: 'CASH',
        amountTendered: expectedTotal,
      });
    expect(saleRes.status).toBe(201);
    expect(Number(saleRes.body.sale.total_amount)).toBe(expectedTotal);
    expect(saleRes.body.sale.status).toBe('COMPLETED');

    // Verify exact stock deduction (Blackish 20->18, Mango Freeze 15->14, Water 30->27)
    const afterCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${cashier1Token}`);
    const blackAfter = afterCat.body.products.find((p: any) => p.id === blackish.id);
    const mangoAfter = afterCat.body.products.find((p: any) => p.id === newItem.id);
    const waterAfter = afterCat.body.products.find((p: any) => p.id === water.id);
    expect(Number(blackAfter.stock_units)).toBe(18);
    expect(Number(mangoAfter.stock_units)).toBe(14);
    expect(Number(waterAfter.stock_units)).toBe(27);
  });

  it('Task 2: allows ADMIN and CASHIER (own M-Pesa sales) to verify manual M-Pesa references while enforcing least privilege, ref integrity, duplicate prevention, and audit logs', async () => {
    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${cashier1Token}`);
    const prod = catRes.body.products.find((p: any) => p.name === 'Still Water 500ml');
    expect(prod).toBeTruthy();

    // 1. Cashier 1 submits manual M-Pesa sale with transaction reference
    const c1Sale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'POS-1',
        items: [{ productId: prod.id, quantity: 2 }], // 120
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
        transactionReference: 'CASHIER_REF_001',
      });
    expect(c1Sale.status).toBe(201);
    expect(c1Sale.body.sale.status).toBe('PENDING_PAYMENT');
    const c1PayId = c1Sale.body.payments[0].id;

    // 2. Cashier 1 opens pending sales via GET /api/sales and sees their pending M-Pesa payment
    const txList = await request(app)
      .get('/api/sales?limit=50')
      .set('Authorization', `Bearer ${cashier1Token}`);
    expect(txList.status).toBe(200);
    const foundSale = txList.body.sales.find((s: any) => s.id === c1Sale.body.sale.id);
    expect(foundSale).toBeTruthy();
    expect(foundSale.payment_status).toBe('PENDING');

    // 3. Unauthenticated request rejected (401)
    const unauthVerify = await request(app)
      .post(`/api/payments/${c1PayId}/verify`)
      .send({ transactionReference: 'CASHIER_REF_001', receivedAmount: 120 });
    expect(unauthVerify.status).toBe(401);

    // 4. Cashier 2 cannot verify Cashier 1's M-Pesa payment (403 IDOR block)
    const otherCashierVerify = await request(app)
      .post(`/api/payments/${c1PayId}/verify`)
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({ transactionReference: 'CASHIER_REF_001', receivedAmount: 120 });
    expect(otherCashierVerify.status).toBe(403);

    // 5. Invalid reference rejected (400)
    const invalidRefVerify = await request(app)
      .post(`/api/payments/${c1PayId}/verify`)
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({ transactionReference: 'bad!', receivedAmount: 120 });
    expect(invalidRefVerify.status).toBe(400);

    // 6. Cashier 1 verifies and confirms their own M-Pesa payment (200)
    const c1Verify = await request(app)
      .post(`/api/payments/${c1PayId}/verify`)
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        confirmShopPhone: true,
        transactionReference: 'CASHIER_REF_001',
        receivedAmount: 120,
      });
    expect(c1Verify.status).toBe(200);
    expect(c1Verify.body.saleCompleted).toBe(true);

    // Confirm updated payment status, verified_by, and audit log
    const payRow = await db.query<{ status: string; verification_status: string; verified_by: string; mpesa_receipt_number: string }>(
      'SELECT status, verification_status, verified_by, mpesa_receipt_number FROM payments WHERE id = $1',
      [c1PayId]
    );
    expect(payRow.rows[0].status).toBe('PAID');
    expect(payRow.rows[0].verification_status).toBe('CONFIRMED');
    expect(payRow.rows[0].verified_by).toBe(cashier1Id);
    expect(payRow.rows[0].mpesa_receipt_number).toBe('CASHIER_REF_001');

    const auditRow = await db.query<{ actor_id: string; action: string }>(
      `SELECT actor_id, action FROM audit_logs WHERE entity_id = $1 AND action = 'PAYMENT_MANUALLY_VERIFIED'`,
      [c1PayId]
    );
    expect(auditRow.rows[0]?.actor_id).toBe(cashier1Id);

    // 7. Duplicate verification of already-PAID payment prevented (400)
    const dupVerify = await request(app)
      .post(`/api/payments/${c1PayId}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'CASHIER_REF_001', receivedAmount: 120 });
    expect(dupVerify.status).toBe(400);

    // 8. Reusing the same M-Pesa transaction reference on a second sale is rejected (409)
    const c1Sale2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'POS-1',
        items: [{ productId: prod.id, quantity: 1 }], // 60
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const c1Pay2Id = c1Sale2.body.payments[0].id;

    const dupRef = await request(app)
      .post(`/api/payments/${c1Pay2Id}/verify`)
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({ transactionReference: 'CASHIER_REF_001', receivedAmount: 60 });
    expect(dupRef.status).toBe(409);

    // 9. ADMIN can still verify pending M-Pesa sales
    const adminVerify = await request(app)
      .post(`/api/payments/${c1Pay2Id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'ADMIN_REF_002', receivedAmount: 60 });
    expect(adminVerify.status).toBe(200);
    expect(adminVerify.body.saleCompleted).toBe(true);

    const adminAudit = await db.query<{ actor_id: string }>(
      `SELECT actor_id FROM audit_logs WHERE entity_id = $1 AND action = 'PAYMENT_MANUALLY_VERIFIED'`,
      [c1Pay2Id]
    );
    expect(adminAudit.rows[0]?.actor_id).toBe(adminId);

    // 10. Failed/rejected M-Pesa payment cannot silently become PAID
    const failedSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'POS-1',
        items: [{ productId: prod.id, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const failedPayId = failedSale.body.payments[0].id;

    // Cashier cannot fail/reject payment (remains ADMIN/MANAGER only)
    const cashierFail = await request(app)
      .post(`/api/payments/${failedPayId}/fail`)
      .set('Authorization', `Bearer ${cashier1Token}`);
    expect(cashierFail.status).toBe(403);

    const adminFail = await request(app)
      .post(`/api/payments/${failedPayId}/fail`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminFail.status).toBe(200);

    const verifyFailed = await request(app)
      .post(`/api/payments/${failedPayId}/verify`)
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({ transactionReference: 'FAIL_REVIVE_99', receivedAmount: 60 });
    expect(verifyFailed.status).toBe(400);

    // 11. Cashier remains blocked from non-M-Pesa verification & unrelated Admin/Manager routes
    const ihSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'POS-1',
        items: [{ productId: prod.id, quantity: 1 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Staff Member',
        inHouseStatus: 'UNPAID',
      });
    expect(ihSale.status).toBe(201);
    const ihPayId = ihSale.body.payments[0].id;

    const cashierVerifyNonMpesa = await request(app)
      .post(`/api/payments/${ihPayId}/verify`)
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({ confirmShopPhone: true, receivedAmount: 60 });
    expect(cashierVerifyNonMpesa.status).toBe(403);

    expect(
      (await request(app).get('/api/users').set('Authorization', `Bearer ${cashier1Token}`)).status
    ).toBe(403);
    expect(
      (await request(app).get('/api/payments/unmatched').set('Authorization', `Bearer ${cashier1Token}`)).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/payments/${ihPayId}/settle-in-house`)
          .set('Authorization', `Bearer ${cashier1Token}`)
          .send({ settledMethod: 'CASH', amount: 60 })
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/sales/${c1Sale.body.sale.id}/refund`)
          .set('Authorization', `Bearer ${cashier1Token}`)
          .send({ reason: 'Unauthorized' })
      ).status
    ).toBe(403);

    // 12. Sales report overview reflects confirmed M-Pesa totals (180) and excludes failed sale from collections
    const summaryRes = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(summaryRes.status).toBe(200);
    expect(Number(summaryRes.body.summary.unconfirmed_mpesa_count)).toBe(1);
    expect(Number(summaryRes.body.summary.actual_mpesa_collected)).toBe(180);
  });
});
