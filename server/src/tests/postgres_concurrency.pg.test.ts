import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { getDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import * as auditUtils from '../utils/audit.js';

const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', 'postgres']);
const ALLOWED_DB_PREFIXES = ['kilifi_pos_ci_', 'kilifi_pos_test_'];

function assertSafeDisposablePostgresEnv(): { host: string; dbName: string } {
  if (process.env.POSTGRES_CONCURRENCY_ALLOWED !== 'true') {
    throw new Error('POSTGRES_CONCURRENCY_ALLOWED=true is required to run real PostgreSQL concurrency tests.');
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run PostgreSQL concurrency suite in NODE_ENV=production.');
  }
  if (process.env.RENDER || process.env.RENDER_SERVICE_ID || process.env.RENDER_EXTERNAL_URL) {
    throw new Error('Refusing to run PostgreSQL concurrency suite in a Render environment.');
  }
  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) {
    throw new Error('DATABASE_URL must be set to a disposable local/CI PostgreSQL database.');
  }
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!ALLOWED_LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing non-local PostgreSQL host: ${host}`);
  }
  if (!ALLOWED_DB_PREFIXES.some((prefix) => dbName.startsWith(prefix))) {
    throw new Error(`Refusing non-disposable database name: ${dbName}`);
  }
  return { host, dbName };
}

describe('Real PostgreSQL 16 Multi-Connection Concurrency Suite (AUD-001, AUD-003, AUD-004, AUD-005, AUD-007)', () => {
  let app: ReturnType<typeof createApp>;
  let verifyPool: Pool;
  let adminToken = '';
  let managerToken = '';
  let cashierToken = '';
  let categoryId = '';
  let waterId = '';
  let waterPrice = 50;
  let supplierId = '';

  beforeAll(async () => {
    const { host, dbName } = assertSafeDisposablePostgresEnv();
    const db = getDb();
    await seedDatabase(db);
    app = createApp();

    verifyPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 6,
    });

    const meta = await verifyPool.query<{ version: string; db_name: string }>(
      'SELECT version() AS version, current_database() AS db_name'
    );
    expect(meta.rows[0].db_name).toBe(dbName);
    console.info(
      `[PG-CONCURRENCY] Connected to ${host}/${meta.rows[0].db_name} | ${meta.rows[0].version.split(',')[0]} | app pool max=${process.env.PG_POOL_MAX || 20}`
    );

    adminToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: env.seedAdminUsername, password: env.seedAdminPassword })
    ).body.token;

    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'pg_mgr',
      full_name: 'PG Concurrency Manager',
      password: 'Password123!',
      role: 'MANAGER',
      can_manage_shifts: true,
      can_manage_inventory: true,
      can_manage_suppliers_purchases: true,
      can_authorize_discounts: true,
    });
    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'pg_cashier',
      full_name: 'PG Concurrency Cashier',
      password: 'Password123!',
      role: 'CASHIER',
    });

    managerToken = (
      await request(app).post('/api/auth/login').send({ username: 'pg_mgr', password: 'Password123!' })
    ).body.token;
    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'pg_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const nonFlavourCat = catRes.body.categories.find((c: any) => !c.requires_flavour) ?? catRes.body.categories[0];
    categoryId = nonFlavourCat.id;
    const water = catRes.body.products.find((p: any) => p.name === 'Water 500ml');
    waterId = water.id;
    waterPrice = Number(water.base_price);

    const supRes = await request(app)
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: `PG Supplier ${Date.now()}` });
    expect(supRes.status).toBe(201);
    supplierId = supRes.body.supplier.id;
  }, 60000);

  afterAll(async () => {
    await verifyPool?.end();
    await getDb().close();
  });

  it('AUD-001: proves PostgreSQL FOR UPDATE lock overlap and single-restoration across concurrent refunds + rollback', async () => {
    const ingRes = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: `ING-PG1-${Date.now()}`,
        name: 'PG Refund Milk',
        purchase_unit: 'L',
        consumption_unit: 'ml',
        purchase_cost: 200,
        current_stock: 1000,
      });
    const ingId = ingRes.body.ingredient.id as string;

    const prodRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: categoryId,
        name: `PG Refund Shake ${Date.now()}`,
        base_price: 300,
        stock_units: 20,
        is_active: true,
      });
    const prodId = prodRes.body.product.id as string;

    await request(app)
      .post('/api/recipes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: `PG Refund Recipe ${Date.now()}`,
        productId: prodId,
        servingsYield: 1,
        ingredients: [{ ingredientId: ingId, quantity: 100, unit: 'ml' }],
      });

    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PG1',
        items: [{ productId: prodId, quantity: 2 }],
        paymentMethod: 'CASH',
        amountTendered: 600,
      });
    expect(saleRes.status).toBe(201);
    const saleId = saleRes.body.sale.id as string;

    // 1) Prove genuine multi-connection lock overlap via explicit synchronization:
    //    lockClient holds FOR UPDATE on the sales row while both refund requests are launched,
    //    we confirm neither completes while the lock is held, then COMMIT and verify [200, 409].
    const lockClient = await verifyPool.connect();
    let lockHeld = false;
    let completedWhileLocked = 0;
    let raceResults: Array<request.Response>;
    try {
      await lockClient.query('BEGIN');
      await lockClient.query('SELECT id FROM sales WHERE id = $1 FOR UPDATE', [saleId]);
      lockHeld = true;

      const req1 = request(app)
        .post(`/api/sales/${saleId}/refund`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'PG concurrent refund 1' })
        .then((res) => {
          if (lockHeld) completedWhileLocked += 1;
          return res;
        });
      const req2 = request(app)
        .post(`/api/sales/${saleId}/refund`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ reason: 'PG concurrent refund 2' })
        .then((res) => {
          if (lockHeld) completedWhileLocked += 1;
          return res;
        });
      const concurrentPromise = Promise.all([req1, req2]);

      const probe = await Promise.race([
        concurrentPromise.then(() => 'completed' as const),
        new Promise<'still_blocked'>((r) => setTimeout(() => r('still_blocked'), 100)),
      ]);
      expect(probe).toBe('still_blocked');
      expect(completedWhileLocked).toBe(0);

      lockHeld = false;
      await lockClient.query('COMMIT');
      raceResults = await concurrentPromise;
    } finally {
      lockClient.release();
    }

    expect(completedWhileLocked).toBe(0);
    expect(raceResults.map((r) => r.status).sort()).toEqual([200, 409]);

    const [prodRow, ingRow, prodMovs, ingMovs, audits] = await Promise.all([
      verifyPool.query<{ stock_units: number }>('SELECT stock_units FROM products WHERE id = $1', [prodId]),
      verifyPool.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [ingId]),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM product_stock_movements WHERE reference_id = $1 AND movement_type = 'REFUND'`,
        [saleId]
      ),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ingredient_stock_movements WHERE sale_id = $1 AND movement_type = 'SALE_REVERSAL'`,
        [saleId]
      ),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'SALE_REFUNDED'`,
        [saleId]
      ),
    ]);
    expect(prodRow.rows[0].stock_units).toBe(20);
    expect(Number(ingRow.rows[0].current_stock)).toBe(1000);
    expect(prodMovs.rows[0].cnt).toBe(1);
    expect(ingMovs.rows[0].cnt).toBe(1);
    expect(audits.rows[0].cnt).toBe(1);

    // 2) Mid-transaction rollback
    const sale2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PG1',
        items: [{ productId: prodId, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: 300,
      });
    const sale2Id = sale2.body.sale.id as string;

    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('PG simulated refund rollback'));
    const failed = await request(app)
      .post(`/api/sales/${sale2Id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Rollback check' });
    expect(failed.status).toBe(500);
    spy.mockRestore();

    const s2Row = await verifyPool.query<{ status: string }>('SELECT status FROM sales WHERE id = $1', [sale2Id]);
    expect(s2Row.rows[0].status).toBe('COMPLETED');
  });

  it('AUD-003: enforces PostgreSQL PO + item row locks across concurrent receiving and rolls back on failure', async () => {
    const ingRes = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: `ING-PG3-${Date.now()}`,
        name: 'PG PO Sugar',
        purchase_unit: 'kg',
        consumption_unit: 'g',
        purchase_cost: 200,
        current_stock: 1000,
      });
    const ingId = ingRes.body.ingredient.id as string;

    const poRes = await request(app)
      .post('/api/purchases/orders')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ supplierId, items: [{ ingredientId: ingId, orderedQty: 3, unitCost: 200 }] });
    const poId = poRes.body.order.id as string;
    const poItemId = (
      await verifyPool.query<{ id: string }>('SELECT id FROM purchase_order_items WHERE purchase_order_id = $1', [poId])
    ).rows[0].id;

    // Concurrent receive for full remaining 3 kg
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/purchases/orders/${poId}/receive`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 3 }] }),
      request(app)
        .post(`/api/purchases/orders/${poId}/receive`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 3 }] }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);

    const ingRow = await verifyPool.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [
      ingId,
    ]);
    expect(Number(ingRow.rows[0].current_stock)).toBe(4000);

    const poiRow = await verifyPool.query<{ received_qty: string }>(
      'SELECT received_qty FROM purchase_order_items WHERE id = $1',
      [poItemId]
    );
    expect(Number(poiRow.rows[0].received_qty)).toBe(3);

    // Rollback on second PO
    const po2 = await request(app)
      .post('/api/purchases/orders')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ supplierId, items: [{ ingredientId: ingId, orderedQty: 1, unitCost: 200 }] });
    const po2Id = po2.body.order.id as string;
    const po2ItemId = (
      await verifyPool.query<{ id: string }>('SELECT id FROM purchase_order_items WHERE purchase_order_id = $1', [po2Id])
    ).rows[0].id;

    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('PG simulated PO rollback'));
    const failPo = await request(app)
      .post(`/api/purchases/orders/${po2Id}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ purchaseOrderItemId: po2ItemId, receivedQty: 1 }] });
    expect(failPo.status).toBe(500);
    spy.mockRestore();

    const ingAfterRollback = await verifyPool.query<{ current_stock: string }>(
      'SELECT current_stock FROM ingredients WHERE id = $1',
      [ingId]
    );
    expect(Number(ingAfterRollback.rows[0].current_stock)).toBe(4000);
  });

  it('AUD-004: serializes concurrent ingredient adjustments under PostgreSQL FOR UPDATE without lost movement deltas', async () => {
    const ingRes = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: `ING-PG4-${Date.now()}`,
        name: 'PG Adjust Cocoa',
        purchase_unit: 'kg',
        consumption_unit: 'g',
        purchase_cost: 400,
        current_stock: 500,
      });
    const ingId = ingRes.body.ingredient.id as string;

    const [a1, a2] = await Promise.all([
      request(app)
        .post(`/api/ingredients/${ingId}/adjust`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ newStockQuantity: 620, reason: 'PG concurrent adjust 1' }),
      request(app)
        .post(`/api/ingredients/${ingId}/adjust`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ newStockQuantity: 700, reason: 'PG concurrent adjust 2' }),
    ]);
    expect(a1.status).toBe(200);
    expect(a2.status).toBe(200);

    const [ingRow, movSum] = await Promise.all([
      verifyPool.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [ingId]),
      verifyPool.query<{ sum: string }>(
        'SELECT COALESCE(SUM(quantity_delta), 0) AS sum FROM ingredient_stock_movements WHERE ingredient_id = $1',
        [ingId]
      ),
    ]);
    expect(Number(ingRow.rows[0].current_stock)).toBe(Number(movSum.rows[0].sum));

    const preStock = Number(ingRow.rows[0].current_stock);
    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('PG simulated adjust rollback'));
    const failAdj = await request(app)
      .post(`/api/ingredients/${ingId}/adjust`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newStockQuantity: 999, reason: 'Rollback adjust' });
    expect(failAdj.status).toBe(500);
    spy.mockRestore();

    const afterRow = await verifyPool.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [
      ingId,
    ]);
    expect(Number(afterRow.rows[0].current_stock)).toBe(preStock);
  });

  it('AUD-005: enforces PostgreSQL shift FOR UPDATE locking across concurrent close and reconcile', async () => {
    const openRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 1000, terminalId: 'T-PG5' });
    expect(openRes.status).toBe(201);
    const shiftId = openRes.body.shift.id as string;

    const [c1, c2] = await Promise.all([
      request(app)
        .post(`/api/shifts/${shiftId}/close`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ actualClosingCash: 1000 }),
      request(app)
        .post(`/api/shifts/${shiftId}/close`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ actualClosingCash: 1000 }),
    ]);
    expect([c1.status, c2.status].sort()).toEqual([200, 409]);

    const [r1, r2] = await Promise.all([
      request(app).post(`/api/shifts/${shiftId}/reconcile`).set('Authorization', `Bearer ${adminToken}`).send({ notes: 'R1' }),
      request(app).post(`/api/shifts/${shiftId}/reconcile`).set('Authorization', `Bearer ${managerToken}`).send({ notes: 'R2' }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    const shiftRow = await verifyPool.query<{ status: string }>('SELECT status FROM shifts WHERE id = $1', [shiftId]);
    expect(shiftRow.rows[0].status).toBe('RECONCILED');
  });

  it('AUD-007: races payment verify vs fail under PostgreSQL FOR UPDATE and protects PAID/REFUNDED states', async () => {
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PG7',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    expect(saleRes.status).toBe(201);
    const payId = saleRes.body.payments[0].id as string;

    const [vRes, fRes] = await Promise.all([
      request(app)
        .post(`/api/payments/${payId}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          transactionReference: `PG7REF${Date.now().toString().slice(-4)}`,
          receivedAmount: waterPrice,
          confirmShopPhone: true,
        }),
      request(app).post(`/api/payments/${payId}/fail`).set('Authorization', `Bearer ${managerToken}`),
    ]);

    const payRow = await verifyPool.query<{ status: string }>('SELECT status FROM payments WHERE id = $1', [payId]);
    if (vRes.status === 200) {
      expect(fRes.status).toBe(409);
      expect(payRow.rows[0].status).toBe('PAID');
    } else {
      expect(fRes.status).toBe(200);
      expect(payRow.rows[0].status).toBe('FAILED');
    }
  });
});
