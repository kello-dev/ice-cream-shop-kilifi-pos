import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { DbExecutor, DbPool, QueryResult, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';

class PglitePoolAdapter implements DbPool {
  constructor(private pg: PGlite) {}

  async query<T = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
    const res = await this.pg.query<T>(text, params);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  }

  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
  }

  async transaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (tx) => {
      return fn({
        query: async <R = any>(text: string, params?: any[]) => {
          const res = await tx.query<R>(text, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        exec: async (sql: string) => {
          await tx.exec(sql);
        },
      });
    });
  }

  async close(): Promise<void> {
    await this.pg.close();
  }
}

describe('Ice Cream Shop Kilifi POS API', () => {
  let pg: PGlite;
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;

  let adminToken = '';
  let managerToken = '';
  let cashierToken = '';
  let cashier2Token = '';

  let vanillaProductId = '';
  let mangoProductId = '';
  let milkshakeProductId = '';
  let bananaFlavourId = '';
  let bananaSplitId = '';

  beforeAll(async () => {
    pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('logs in seeded admin and loads official Kilifi menu catalog', async () => {
    const loginRes = await request(app).post('/api/auth/login').send({
      username: env.seedAdminUsername,
      password: env.seedAdminPassword,
      terminalId: 'TERM-1',
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.role).toBe('ADMIN');
    adminToken = loginRes.body.token;

    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(catRes.status).toBe(200);
    expect(catRes.body.categories).toHaveLength(6);
    expect(catRes.body.flavours).toHaveLength(23);

    const vanilla = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    );
    expect(vanilla.base_price).toBe(150);
    expect(vanilla.toppings_price).toBe(250);
    vanillaProductId = vanilla.id;

    const mango = catRes.body.products.find(
      (p: any) => p.name === 'Mango' && p.category_name === 'Exotics'
    );
    expect(mango.base_price).toBe(200);
    expect(mango.toppings_price).toBe(300);
    mangoProductId = mango.id;

    const milkshake = catRes.body.products.find((p: any) => p.name === 'Medium Milkshake');
    expect(milkshake.base_price).toBe(450);
    milkshakeProductId = milkshake.id;

    const bananaSplit = catRes.body.products.find((p: any) => p.name === 'Banana Split');
    expect(bananaSplit.base_price).toBe(500);
    bananaSplitId = bananaSplit.id;

    bananaFlavourId = catRes.body.flavours.find((f: any) => f.name === 'Banana').id;
  });

  it('enforces RBAC for user creation, pricing, and reports', async () => {
    // Admin creates Manager (no discount auth) and two Cashiers
    const mgrCreate = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'manager1',
        full_name: 'Kilifi Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_manage_products: true,
        can_manage_inventory: true,
        can_authorize_discounts: false,
      });
    expect(mgrCreate.status).toBe(201);

    const c1Create = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'cashier1',
        full_name: 'Amina Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });
    expect(c1Create.status).toBe(201);

    const c2Create = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'cashier2',
        full_name: 'Juma Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });
    expect(c2Create.status).toBe(201);

    managerToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'manager1', password: 'Password123!' })
    ).body.token;

    cashierToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'cashier1', password: 'Password123!' })
    ).body.token;

    cashier2Token = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'cashier2', password: 'Password123!' })
    ).body.token;

    // Manager cannot create users / admins
    const mgrCreateAdmin = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        username: 'rogueadmin',
        full_name: 'Rogue',
        password: 'Password123!',
        role: 'ADMIN',
      });
    expect(mgrCreateAdmin.status).toBe(403);

    // Cashier cannot change product prices
    const cashierEditPrice = await request(app)
      .patch(`/api/catalog/products/${vanillaProductId}`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ base_price: 50 });
    expect(cashierEditPrice.status).toBe(403);

    // Cashier cannot access business-wide reports
    const cashierReports = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(cashierReports.status).toBe(403);
  });

  it('processes cash sales, blocks unauthorized discounts, and keeps M-Pesa/Card PENDING until verified', async () => {
    // Cashier cannot apply discount on their own
    const unauthDiscount = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'TERM-1',
        items: [{ productId: vanillaProductId, hasToppings: false, quantity: 1 }],
        discountAmount: 50,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(unauthDiscount.status).toBe(403);

    // Cashier processes valid cash sale (1x Vanilla w/ toppings = 250, 1x Banana Milkshake = 450 => 700)
    const cashSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'TERM-1',
        items: [
          { productId: vanillaProductId, hasToppings: true, quantity: 1 },
          { productId: milkshakeProductId, flavourId: bananaFlavourId, quantity: 1 },
        ],
        paymentMethod: 'CASH',
        amountTendered: 1000,
      });
    expect(cashSale.status).toBe(201);
    expect(Number(cashSale.body.sale.total_amount)).toBe(700);
    expect(cashSale.body.sale.status).toBe('COMPLETED');
    expect(cashSale.body.payments[0].status).toBe('PAID');
    expect(Number(cashSale.body.payments[0].change_given)).toBe(300);

    // M-Pesa sale must remain PENDING until verified
    const mpesaSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({
        terminalId: 'TERM-2',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaPhone: '254712345678',
      });
    expect(mpesaSale.status).toBe(201);
    expect(mpesaSale.body.sale.status).toBe('PENDING_PAYMENT');
    expect(mpesaSale.body.payments[0].status).toBe('PENDING');

    // Manager verifies M-Pesa payment with reference
    const paymentId = mpesaSale.body.payments[0].id;
    const verifyRes = await request(app)
      .post(`/api/payments/${paymentId}/verify`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ transactionReference: 'QWE123RTY9' });
    expect(verifyRes.status).toBe(200);

    // Cashier 1 sees only their own sales (1 sale), Manager sees both (2 sales)
    const c1Sales = await request(app)
      .get('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(c1Sales.body.sales).toHaveLength(1);

    const mgrSales = await request(app)
      .get('/api/sales')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(mgrSales.body.sales).toHaveLength(2);
  });

  it('handles offline cash sync idempotently and flags price drift conflicts', async () => {
    const offlineTxId = uuidv4();
    const syncPayload = {
      transactions: [
        {
          clientTxId: offlineTxId,
          receiptNumber: 'KLF-T9-OFFLINE-001',
          terminalId: 'TERM-9',
          items: [{ productId: mangoProductId, hasToppings: false, quantity: 2, unitPrice: 180 }], // drifted from 200
          paymentMethod: 'CASH',
          amountTendered: 400,
          soldAt: new Date().toISOString(),
        },
      ],
    };

    // SEC-01: Un-enrolled Bearer CASHIER cannot lower unitPrice without discountAuthToken
    const unauthSync = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send(syncPayload);
    expect(unauthSync.status).toBe(200);
    expect(unauthSync.body.results[0].status).toBe('ERROR');

    // Enrolled trusted terminal preserves legitimate offline catalog price drift as CONFLICT
    const enrollRes = await request(app)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ deviceName: 'POS-TEST-TERM-9', terminalCode: 'TERM-9' });
    expect(enrollRes.status).toBe(201);

    const firstSync = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('x-device-id', enrollRes.body.deviceId)
      .set('x-device-token', enrollRes.body.deviceToken)
      .send(syncPayload);
    expect(firstSync.status).toBe(200);
    expect(firstSync.body.results[0].status).toBe('CONFLICT');

    // Re-syncing the same clientTxId must deduplicate
    const secondSync = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('x-device-id', enrollRes.body.deviceId)
      .set('x-device-token', enrollRes.body.deviceToken)
      .send(syncPayload);
    expect(secondSync.status).toBe(200);
    expect(secondSync.body.results[0].status).toBe('DEDUPLICATED');
  });

  it('generates full analytics overview and CSV export for Managers and Admins', async () => {
    const overview = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(overview.status).toBe(200);
    expect(overview.body.summary.completed_orders).toBe(3);
    expect(overview.body.summary.gross_revenue).toBe(700 + 500 + 360);
    expect(overview.body.bestSellingFlavours.length).toBeGreaterThan(0);
    expect(overview.body.plainVsToppings.length).toBeGreaterThan(0);

    const csvRes = await request(app)
      .get('/api/reports/export')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.text).toContain('Receipt Number');
    expect(csvRes.text).toContain('KLF-T9-OFFLINE-001');
  });
});
