import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import * as auditUtils from '../utils/audit.js';

describe('AUD-001 (Concurrent Refund Lock) & AUD-002 (Migration 019 Order Delete Constraint)', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashierToken = '';
  let waterId = '';

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    adminToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: env.seedAdminUsername, password: env.seedAdminPassword })
    ).body.token;

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'aud_cashier',
        full_name: 'Audit Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });

    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'aud_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    waterId = catRes.body.products.find((p: any) => p.name === 'Water 500ml').id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('AUD-001: enforces atomic FOR UPDATE refund lock so concurrent refunds restore stock exactly once', async () => {
    await request(app)
      .patch(`/api/catalog/products/${waterId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 20 });

    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-AUD1',
        items: [{ productId: waterId, quantity: 3 }],
        paymentMethod: 'CASH',
        amountTendered: 150,
      });
    expect(saleRes.status, JSON.stringify(saleRes.body)).toBe(201);
    const saleId = saleRes.body.sale.id;

    // Cashier cannot refund -> 403
    const cashierRefund = await request(app)
      .post(`/api/sales/${saleId}/refund`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ reason: 'Unauthorized attempt' });
    expect(cashierRefund.status).toBe(403);

    // Concurrent refund attempts -> 1 succeeds (200), 1 conflicts (409)
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/sales/${saleId}/refund`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Concurrent refund 1' }),
      request(app)
        .post(`/api/sales/${saleId}/refund`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Concurrent refund 2' }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    // Sequential repeat refund -> 409
    const r3 = await request(app)
      .post(`/api/sales/${saleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Repeat refund' });
    expect(r3.status).toBe(409);

    // Stock restored exactly once (20 - 3 + 3 = 20)
    const catAfter = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catAfter.body.products.find((p: any) => p.id === waterId).stock_units).toBe(20);

    const refMovs = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM product_stock_movements
       WHERE reference_type = 'sale' AND reference_id = $1 AND movement_type = 'REFUND'`,
      [saleId]
    );
    expect(refMovs.rows[0].cnt).toBe(1);

    const refAudits = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs
       WHERE entity_id = $1 AND action = 'SALE_REFUNDED'`,
      [saleId]
    );
    expect(refAudits.rows[0].cnt).toBe(1);
  });

  it('AUD-002: preserves consumed ORDER discount authorizations across OPEN_ORDERS and ALL clearing without constraint violations or replay', async () => {
    const orderId = crypto.randomUUID();
    const ordAuth = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        username: env.seedAdminUsername,
        password: env.seedAdminPassword,
        targetType: 'ORDER',
        orderId,
        maxDiscountAmount: 20,
      });
    expect(ordAuth.status).toBe(200);
    const ordToken = ordAuth.body.discountAuthToken as string;
    const ordJti = ordAuth.body.jti as string;

    const createOrd = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        id: orderId,
        terminalId: 'T-AUD2',
        items: [
          {
            key: `w-${waterId}`,
            productId: waterId,
            productName: 'Water 500ml',
            categoryName: 'Beverages & Water',
            quantity: 2,
            unitPrice: 50,
          },
        ],
        discountAmount: 20,
        discountAuthToken: ordToken,
      });
    expect(createOrd.status).toBe(201);

    // Complete the discounted held order
    const completeOrd = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        clientTxId: crypto.randomUUID(),
        openOrderId: orderId,
        terminalId: 'T-AUD2',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(completeOrd.status).toBe(201);

    // Clearing OPEN_ORDERS deletes the completed open_order row (ON DELETE SET NULL on bound_order_id)
    // Must succeed without violating discount_authorizations CHECK constraint
    const clearOrders = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'OPEN_ORDERS', password: env.seedAdminPassword, confirmed: true });
    expect(clearOrders.status).toBe(200);

    const authAfterClear = await db.query(
      'SELECT bound_order_id, order_was_bound, consumed_at, consumed_sale_id FROM discount_authorizations WHERE jti = $1',
      [ordJti]
    );
    expect(authAfterClear.rows[0].bound_order_id).toBeNull();
    expect(authAfterClear.rows[0].order_was_bound).toBe(true);
    expect(authAfterClear.rows[0].consumed_at).not.toBeNull();
    expect(authAfterClear.rows[0].consumed_sale_id).toBe(completeOrd.body.sale.id);

    // Consumed authorization cannot be replayed after order deletion
    const replayAttempt = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-AUD2',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: ordToken,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(replayAttempt.status).toBe(403);

    // Also verify SALE token works and ALL clearing succeeds with unconsumed held order present
    const pendingOrdId = crypto.randomUUID();
    const pendingOrdAuth = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        username: env.seedAdminUsername,
        password: env.seedAdminPassword,
        targetType: 'ORDER',
        orderId: pendingOrdId,
        maxDiscountAmount: 10,
      });
    await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        id: pendingOrdId,
        terminalId: 'T-AUD2',
        items: [
          {
            key: `w-${waterId}`,
            productId: waterId,
            productName: 'Water 500ml',
            categoryName: 'Beverages & Water',
            quantity: 1,
            unitPrice: 50,
          },
        ],
        discountAmount: 10,
        discountAuthToken: pendingOrdAuth.body.discountAuthToken,
      });

    const saleTxId = crypto.randomUUID();
    const saleAuth = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        username: env.seedAdminUsername,
        password: env.seedAdminPassword,
        targetType: 'SALE',
        clientTxId: saleTxId,
        maxDiscountAmount: 10,
      });
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        clientTxId: saleTxId,
        terminalId: 'T-AUD2',
        items: [{ productId: waterId, quantity: 1 }],
        discountAmount: 10,
        discountAuthToken: saleAuth.body.discountAuthToken,
        paymentMethod: 'CASH',
        amountTendered: 50,
      });
    expect(saleRes.status, JSON.stringify(saleRes.body)).toBe(201);

    const clearAll = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'ALL', password: env.seedAdminPassword, confirmed: true });
    expect(clearAll.status).toBe(200);

    const pendingAuthState = await db.query(
      'SELECT revoked_at, bound_order_id FROM discount_authorizations WHERE jti = $1',
      [pendingOrdAuth.body.jti]
    );
    expect(pendingAuthState.rows[0].revoked_at).not.toBeNull();
    expect(pendingAuthState.rows[0].bound_order_id).toBeNull();
  });

  it('AUD-001: restores recipe ingredient stock exactly once on refund and rejects repeat refunds', async () => {
    const ingRes = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'ING-AUD1-MILK',
        name: 'Audit Milk',
        category: 'Dairy',
        purchase_unit: 'L',
        consumption_unit: 'ml',
        purchase_cost: 200,
        current_stock: 1000,
        reorder_level: 100,
      });
    expect(ingRes.status).toBe(201);
    const ingredientId = ingRes.body.ingredient.id as string;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const nonFlavourCategory = catRes.body.categories.find((c: any) => !c.requires_flavour) ?? catRes.body.categories[0];
    const categoryId = nonFlavourCategory.id as string;

    const prodRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: categoryId,
        name: 'Audit Recipe Shake',
        base_price: 400,
        stock_units: 10,
        is_active: true,
      });
    expect(prodRes.status).toBe(201);
    const recipeProductId = prodRes.body.product.id as string;

    const recRes = await request(app)
      .post('/api/recipes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Audit Shake Recipe',
        productId: recipeProductId,
        servingsYield: 1,
        ingredients: [{ ingredientId, quantity: 150, unit: 'ml' }],
      });
    expect(recRes.status).toBe(201);

    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-AUD1-REC',
        items: [{ productId: recipeProductId, quantity: 2 }],
        paymentMethod: 'CASH',
        amountTendered: 800,
      });
    expect(saleRes.status, JSON.stringify(saleRes.body)).toBe(201);
    const saleId = saleRes.body.sale.id as string;

    let ingList = await request(app).get('/api/ingredients').set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === ingredientId).current_stock).toBe(700);

    const refund1 = await request(app)
      .post(`/api/sales/${saleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Recipe refund' });
    expect(refund1.status).toBe(200);

    ingList = await request(app).get('/api/ingredients').set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === ingredientId).current_stock).toBe(1000);

    const refund2 = await request(app)
      .post(`/api/sales/${saleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Repeat recipe refund' });
    expect(refund2.status).toBe(409);

    ingList = await request(app).get('/api/ingredients').set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === ingredientId).current_stock).toBe(1000);

    const ingReversals = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM ingredient_stock_movements
       WHERE sale_id = $1 AND movement_type = 'SALE_REVERSAL'`,
      [saleId]
    );
    expect(ingReversals.rows[0].cnt).toBe(1);

    const refAudits = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs
       WHERE entity_id = $1 AND action = 'SALE_REFUNDED'`,
      [saleId]
    );
    expect(refAudits.rows[0].cnt).toBe(1);
  });

  it('AUD-001: rolls back all refund changes atomically when a failure occurs mid-transaction', async () => {
    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const nonFlavourCategory = catRes.body.categories.find((c: any) => !c.requires_flavour) ?? catRes.body.categories[0];
    const categoryId = nonFlavourCategory.id as string;
    const flavourProduct = catRes.body.products.find((p: any) => Boolean(p.flavour_id));
    expect(flavourProduct).toBeDefined();
    const flavourProdId = flavourProduct.id as string;
    const flavourId = flavourProduct.flavour_id as string;

    await db.query('UPDATE products SET stock_units = 20 WHERE id = $1', [flavourProdId]);
    await db.query('UPDATE flavours SET stock_units = 20 WHERE id = $1', [flavourId]);

    const ingRes = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'ING-AUD1-RBK',
        name: 'Rollback Syrup',
        category: 'Syrups',
        purchase_unit: 'L',
        consumption_unit: 'ml',
        purchase_cost: 300,
        current_stock: 500,
        reorder_level: 50,
      });
    expect(ingRes.status).toBe(201);
    const ingredientId = ingRes.body.ingredient.id as string;

    const recProdRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: categoryId,
        name: 'Audit Rollback Sundae',
        base_price: 350,
        stock_units: 10,
        is_active: true,
      });
    expect(recProdRes.status).toBe(201);
    const recipeProdId = recProdRes.body.product.id as string;

    const recRes = await request(app)
      .post('/api/recipes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Audit Rollback Recipe',
        productId: recipeProdId,
        servingsYield: 1,
        ingredients: [{ ingredientId, quantity: 50, unit: 'ml' }],
      });
    expect(recRes.status).toBe(201);

    const totalExpected = Number(flavourProduct.base_price) * 2 + 350 * 2;
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-AUD1-RBK',
        items: [
          { productId: flavourProdId, flavourId, quantity: 2 },
          { productId: recipeProdId, quantity: 2 },
        ],
        paymentMethod: 'CASH',
        amountTendered: totalExpected,
      });
    expect(saleRes.status, JSON.stringify(saleRes.body)).toBe(201);
    const saleId = saleRes.body.sale.id as string;

    // Simulate failure at the end of the refund transaction (after sale, payment, product, flavour, and ingredient updates)
    const auditSpy = vi
      .spyOn(auditUtils, 'recordAudit')
      .mockRejectedValueOnce(new Error('Simulated mid-transaction audit failure'));

    const failedRefund = await request(app)
      .post(`/api/sales/${saleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Should roll back' });
    expect(failedRefund.status).toBe(500);
    auditSpy.mockRestore();

    const saleRow = await db.query<{ status: string }>('SELECT status FROM sales WHERE id = $1', [saleId]);
    expect(saleRow.rows[0].status).toBe('COMPLETED');

    const payRows = await db.query<{ status: string }>('SELECT status FROM payments WHERE sale_id = $1', [saleId]);
    expect(payRows.rows.every((r) => r.status === 'PAID')).toBe(true);

    const flavourProdRow = await db.query<{ stock_units: number }>('SELECT stock_units FROM products WHERE id = $1', [
      flavourProdId,
    ]);
    expect(flavourProdRow.rows[0].stock_units).toBe(18);

    const flavourRow = await db.query<{ stock_units: number }>('SELECT stock_units FROM flavours WHERE id = $1', [
      flavourId,
    ]);
    expect(flavourRow.rows[0].stock_units).toBe(18);

    const recipeProdRow = await db.query<{ stock_units: number }>('SELECT stock_units FROM products WHERE id = $1', [
      recipeProdId,
    ]);
    expect(recipeProdRow.rows[0].stock_units).toBe(8);

    const ingRow = await db.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [
      ingredientId,
    ]);
    expect(Number(ingRow.rows[0].current_stock)).toBe(400);

    const refMovs = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM product_stock_movements
       WHERE reference_type = 'sale' AND reference_id = $1 AND movement_type = 'REFUND'`,
      [saleId]
    );
    expect(refMovs.rows[0].cnt).toBe(0);

    const ingReversals = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM ingredient_stock_movements
       WHERE sale_id = $1 AND movement_type = 'SALE_REVERSAL'`,
      [saleId]
    );
    expect(ingReversals.rows[0].cnt).toBe(0);

    const refAudits = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs
       WHERE entity_id = $1 AND action = 'SALE_REFUNDED'`,
      [saleId]
    );
    expect(refAudits.rows[0].cnt).toBe(0);
  });
});
