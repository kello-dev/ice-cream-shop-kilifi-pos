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
  let managerNoShiftToken = '';
  let cashierToken = '';
  let cashier2Token = '';
  let categoryId = '';
  let waterId = '';
  let waterPrice = 50;
  let supplierId = '';

  /**
   * Acquires a PostgreSQL row lock on an independent connection, launches competing operations,
   * verifies none can complete while the lock is held, releases the lock, and returns results.
   */
  async function holdRowLockAndRace<T>(
    lockSql: string,
    lockParams: any[],
    opFactories: Array<() => Promise<T>>
  ): Promise<T[]> {
    const lockClient = await verifyPool.connect();
    let lockHeld = false;
    let completedWhileLocked = 0;
    let raceResults: T[] = [];
    try {
      await lockClient.query('BEGIN');
      await lockClient.query(lockSql, lockParams);
      lockHeld = true;

      const concurrentPromise = Promise.all(
        opFactories.map((fn) =>
          fn().then((res) => {
            if (lockHeld) completedWhileLocked += 1;
            return res;
          })
        )
      );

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
      if (lockHeld) {
        await lockClient.query('ROLLBACK').catch(() => {});
      }
      lockClient.release();
    }
    expect(completedWhileLocked).toBe(0);
    return raceResults;
  }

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
      username: 'pg_mgr_noshift',
      full_name: 'PG Manager No Shifts',
      password: 'Password123!',
      role: 'MANAGER',
      can_manage_shifts: false,
    });
    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'pg_cashier',
      full_name: 'PG Concurrency Cashier',
      password: 'Password123!',
      role: 'CASHIER',
    });
    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'pg_cashier2',
      full_name: 'PG Concurrency Cashier 2',
      password: 'Password123!',
      role: 'CASHIER',
    });

    managerToken = (
      await request(app).post('/api/auth/login').send({ username: 'pg_mgr', password: 'Password123!' })
    ).body.token;
    managerNoShiftToken = (
      await request(app).post('/api/auth/login').send({ username: 'pg_mgr_noshift', password: 'Password123!' })
    ).body.token;
    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'pg_cashier', password: 'Password123!' })
    ).body.token;
    cashier2Token = (
      await request(app).post('/api/auth/login').send({ username: 'pg_cashier2', password: 'Password123!' })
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

    const raceResults = await holdRowLockAndRace('SELECT id FROM sales WHERE id = $1 FOR UPDATE', [saleId], [
      () =>
        request(app)
          .post(`/api/sales/${saleId}/refund`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ reason: 'PG concurrent refund 1' }),
      () =>
        request(app)
          .post(`/api/sales/${saleId}/refund`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ reason: 'PG concurrent refund 2' }),
    ]);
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

    // Partial receive 1 kg -> PARTIALLY_RECEIVED (2000 g)
    const partial = await request(app)
      .post(`/api/purchases/orders/${poId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 1 }] });
    expect(partial.status).toBe(200);
    expect(partial.body.status).toBe('PARTIALLY_RECEIVED');

    // Excessive receive (3 kg when only 2 kg remaining) -> 400
    const excessive = await request(app)
      .post(`/api/purchases/orders/${poId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 3 }] });
    expect(excessive.status).toBe(400);

    // Concurrent receive for remaining 2 kg under explicit PO lock-overlap barrier
    const poRace = await holdRowLockAndRace('SELECT id FROM purchase_orders WHERE id = $1 FOR UPDATE', [poId], [
      () =>
        request(app)
          .post(`/api/purchases/orders/${poId}/receive`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 2 }] }),
      () =>
        request(app)
          .post(`/api/purchases/orders/${poId}/receive`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 2 }] }),
    ]);
    expect(poRace.map((r) => r.status).sort()).toEqual([200, 409]);

    const [ingRow, poiRow, poMovs, poAudits] = await Promise.all([
      verifyPool.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [ingId]),
      verifyPool.query<{ received_qty: string }>('SELECT received_qty FROM purchase_order_items WHERE id = $1', [
        poItemId,
      ]),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ingredient_stock_movements WHERE ingredient_id = $1 AND movement_type = 'PURCHASE_RECEIPT'`,
        [ingId]
      ),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'GOODS_RECEIVED'`,
        [poId]
      ),
    ]);
    expect(Number(ingRow.rows[0].current_stock)).toBe(4000);
    expect(Number(poiRow.rows[0].received_qty)).toBe(3);
    expect(poMovs.rows[0].cnt).toBe(2);
    expect(poAudits.rows[0].cnt).toBe(2);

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

    const [ingAfterRollback, po2Row, po2Audits] = await Promise.all([
      verifyPool.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [ingId]),
      verifyPool.query<{ status: string }>('SELECT status FROM purchase_orders WHERE id = $1', [po2Id]),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'GOODS_RECEIVED'`,
        [po2Id]
      ),
    ]);
    expect(Number(ingAfterRollback.rows[0].current_stock)).toBe(4000);
    expect(po2Row.rows[0].status).toBe('ORDERED');
    expect(po2Audits.rows[0].cnt).toBe(0);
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

    const adjRace = await holdRowLockAndRace('SELECT id FROM ingredients WHERE id = $1 FOR UPDATE', [ingId], [
      () =>
        request(app)
          .post(`/api/ingredients/${ingId}/adjust`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ newStockQuantity: 620, reason: 'PG concurrent adjust 1' }),
      () =>
        request(app)
          .post(`/api/ingredients/${ingId}/adjust`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ newStockQuantity: 700, reason: 'PG concurrent adjust 2' }),
    ]);
    expect(adjRace.map((r) => r.status)).toEqual([200, 200]);

    const [ingRow, movSum, adjAudits] = await Promise.all([
      verifyPool.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [ingId]),
      verifyPool.query<{ sum: string }>(
        'SELECT COALESCE(SUM(quantity_delta), 0) AS sum FROM ingredient_stock_movements WHERE ingredient_id = $1',
        [ingId]
      ),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'STOCK_COUNT_ADJUSTMENT'`,
        [ingId]
      ),
    ]);
    expect(Number(ingRow.rows[0].current_stock)).toBe(Number(movSum.rows[0].sum));
    expect(adjAudits.rows[0].cnt).toBe(2);

    const preStock = Number(ingRow.rows[0].current_stock);
    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('PG simulated adjust rollback'));
    const failAdj = await request(app)
      .post(`/api/ingredients/${ingId}/adjust`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newStockQuantity: 999, reason: 'Rollback adjust' });
    expect(failAdj.status).toBe(500);
    spy.mockRestore();

    const [afterRow, afterAudits] = await Promise.all([
      verifyPool.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [ingId]),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'STOCK_COUNT_ADJUSTMENT'`,
        [ingId]
      ),
    ]);
    expect(Number(afterRow.rows[0].current_stock)).toBe(preStock);
    expect(afterAudits.rows[0].cnt).toBe(2);
  });

  it('AUD-005: enforces PostgreSQL shift FOR UPDATE locking, permissions, cash movement audit, and rollback', async () => {
    const openRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 1000, terminalId: 'T-PG5' });
    expect(openRes.status).toBe(201);
    const shiftId = openRes.body.shift.id as string;

    // Permission checks: unauthorized cashier2 and manager without can_manage_shifts get 403
    expect(
      (
        await request(app)
          .post(`/api/shifts/${shiftId}/cash-movement`)
          .set('Authorization', `Bearer ${cashier2Token}`)
          .send({ type: 'PAYOUT', amount: 50, reason: 'Unauthorized' })
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/shifts/${shiftId}/cash-movement`)
          .set('Authorization', `Bearer ${managerNoShiftToken}`)
          .send({ type: 'PAYOUT', amount: 50, reason: 'No flag' })
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/shifts/${shiftId}/close`)
          .set('Authorization', `Bearer ${managerNoShiftToken}`)
          .send({ actualClosingCash: 1000 })
      ).status
    ).toBe(403);

    // Valid cash movement (FLOAT_TOPUP 200) + audit
    const movRes = await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ type: 'FLOAT_TOPUP', amount: 200, reason: 'PG shift topup' });
    expect(movRes.status).toBe(201);

    // Rollback on cash-movement failure
    const movSpy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('PG shift cash mov rollback'));
    const failedMov = await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ type: 'PAYOUT', amount: 100, reason: 'Should roll back' });
    expect(failedMov.status).toBe(500);
    movSpy.mockRestore();

    const [movRows, movAudits] = await Promise.all([
      verifyPool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM shift_cash_movements WHERE shift_id = $1', [
        shiftId,
      ]),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'SHIFT_CASH_MOVEMENT'`,
        [shiftId]
      ),
    ]);
    expect(movRows.rows[0].cnt).toBe(1);
    expect(movAudits.rows[0].cnt).toBe(1);

    // Concurrent close under explicit shift row lock
    const closeRace = await holdRowLockAndRace('SELECT id FROM shifts WHERE id = $1 FOR UPDATE', [shiftId], [
      () =>
        request(app)
          .post(`/api/shifts/${shiftId}/close`)
          .set('Authorization', `Bearer ${cashierToken}`)
          .send({ actualClosingCash: 1200 }),
      () =>
        request(app)
          .post(`/api/shifts/${shiftId}/close`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ actualClosingCash: 1200 }),
    ]);
    expect(closeRace.map((r) => r.status).sort()).toEqual([200, 409]);

    // Unauthorized reconcile -> 403
    expect(
      (await request(app).post(`/api/shifts/${shiftId}/reconcile`).set('Authorization', `Bearer ${cashierToken}`).send({}))
        .status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/shifts/${shiftId}/reconcile`)
          .set('Authorization', `Bearer ${managerNoShiftToken}`)
          .send({})
      ).status
    ).toBe(403);

    // Concurrent reconcile under explicit shift row lock
    const recRace = await holdRowLockAndRace('SELECT id FROM shifts WHERE id = $1 FOR UPDATE', [shiftId], [
      () =>
        request(app)
          .post(`/api/shifts/${shiftId}/reconcile`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ notes: 'R1' }),
      () =>
        request(app)
          .post(`/api/shifts/${shiftId}/reconcile`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ notes: 'R2' }),
    ]);
    expect(recRace.map((r) => r.status).sort()).toEqual([200, 409]);

    const [shiftRow, closeAudits, recAudits] = await Promise.all([
      verifyPool.query<{
        status: string;
        opening_float: string;
        expected_closing_cash: string;
        actual_closing_cash: string;
        cash_variance: string;
      }>(
        'SELECT status, opening_float, expected_closing_cash, actual_closing_cash, cash_variance FROM shifts WHERE id = $1',
        [shiftId]
      ),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'SHIFT_CLOSED'`,
        [shiftId]
      ),
      verifyPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'SHIFT_RECONCILED'`,
        [shiftId]
      ),
    ]);
    expect(shiftRow.rows[0].status).toBe('RECONCILED');
    expect(Number(shiftRow.rows[0].opening_float)).toBe(1000);
    expect(Number(shiftRow.rows[0].expected_closing_cash)).toBe(1200);
    expect(Number(shiftRow.rows[0].actual_closing_cash)).toBe(1200);
    expect(Number(shiftRow.rows[0].cash_variance)).toBe(0);
    expect(closeAudits.rows[0].cnt).toBe(1);
    expect(recAudits.rows[0].cnt).toBe(1);
  });

  it('AUD-007: enforces PostgreSQL payment/sale FOR UPDATE locking, PAID/REFUNDED protection, and rollback', async () => {
    // 1) Race verify vs fail under explicit payment row lock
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
    const saleId = saleRes.body.sale.id as string;
    const payId = saleRes.body.payments[0].id as string;

    const [vRes, fRes] = await holdRowLockAndRace('SELECT id FROM payments WHERE id = $1 FOR UPDATE', [payId], [
      () =>
        request(app)
          .post(`/api/payments/${payId}/verify`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({
            transactionReference: `PG7REF${Date.now().toString().slice(-4)}`,
            receivedAmount: waterPrice,
            confirmShopPhone: true,
          }),
      () => request(app).post(`/api/payments/${payId}/fail`).set('Authorization', `Bearer ${managerToken}`),
    ]);

    const [payRow, saleRow] = await Promise.all([
      verifyPool.query<{ status: string }>('SELECT status FROM payments WHERE id = $1', [payId]),
      verifyPool.query<{ status: string }>('SELECT status FROM sales WHERE id = $1', [saleId]),
    ]);
    if (fRes.status === 409) {
      expect(vRes.status).toBe(200);
      expect(payRow.rows[0].status).toBe('PAID');
      expect(saleRow.rows[0].status).toBe('COMPLETED');
    } else {
      expect(fRes.status).toBe(200);
      expect(['FAILED', 'PAID']).toContain(payRow.rows[0].status);
    }

    // 2) PAID payment cannot be marked FAILED -> 409
    const paidSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PG7',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: waterPrice,
      });
    const paidSaleId = paidSale.body.sale.id as string;
    const paidPayId = paidSale.body.payments[0].id as string;
    expect(
      (await request(app).post(`/api/payments/${paidPayId}/fail`).set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(409);
    expect((await verifyPool.query<{ status: string }>('SELECT status FROM payments WHERE id = $1', [paidPayId])).rows[0].status).toBe(
      'PAID'
    );

    // 3) REFUNDED payment cannot be marked FAILED -> 409
    expect(
      (
        await request(app)
          .post(`/api/sales/${paidSaleId}/refund`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ reason: 'AUD-007 refund test' })
      ).status
    ).toBe(200);
    expect(
      (await request(app).post(`/api/payments/${paidPayId}/fail`).set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(409);
    expect((await verifyPool.query<{ status: string }>('SELECT status FROM payments WHERE id = $1', [paidPayId])).rows[0].status).toBe(
      'REFUNDED'
    );
    const paidFailAudits = await verifyPool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'PAYMENT_MARKED_FAILED'`,
      [paidPayId]
    );
    expect(paidFailAudits.rows[0].cnt).toBe(0);

    // 4) Concurrent fail vs fail on PENDING payment under lock -> [200, 409] + single audit
    const pending2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PG7',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const pending2PayId = pending2.body.payments[0].id as string;
    const failRace = await holdRowLockAndRace('SELECT id FROM payments WHERE id = $1 FOR UPDATE', [pending2PayId], [
      () => request(app).post(`/api/payments/${pending2PayId}/fail`).set('Authorization', `Bearer ${adminToken}`),
      () => request(app).post(`/api/payments/${pending2PayId}/fail`).set('Authorization', `Bearer ${managerToken}`),
    ]);
    expect(failRace.map((r) => r.status).sort()).toEqual([200, 409]);
    const pending2Audits = await verifyPool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'PAYMENT_MARKED_FAILED'`,
      [pending2PayId]
    );
    expect(pending2Audits.rows[0].cnt).toBe(1);

    // 5) Rollback on fail
    const pending3 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PG7',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const pending3PayId = pending3.body.payments[0].id as string;
    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('PG payment fail rollback'));
    expect(
      (await request(app).post(`/api/payments/${pending3PayId}/fail`).set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(500);
    spy.mockRestore();
    expect(
      (await verifyPool.query<{ status: string }>('SELECT status FROM payments WHERE id = $1', [pending3PayId])).rows[0].status
    ).toBe('PENDING');
  });
});
