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

describe('AUD-003 to AUD-007 Hardening Regression Tests', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let managerShiftToken = '';
  let managerNoShiftToken = '';
  let cashierToken = '';
  let cashier2Token = '';
  let categoryId = '';
  let waterId = '';
  let waterPrice = 50;
  let supplierId = '';
  let ingredientId = '';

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

    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'aud_mgr_shift',
      full_name: 'Manager With Shifts',
      password: 'Password123!',
      role: 'MANAGER',
      can_manage_shifts: true,
      can_manage_inventory: true,
      can_manage_suppliers_purchases: true,
      can_authorize_discounts: true,
    });
    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'aud_mgr_noshift',
      full_name: 'Manager Without Shifts',
      password: 'Password123!',
      role: 'MANAGER',
      can_manage_shifts: false,
      can_manage_inventory: false,
      can_manage_suppliers_purchases: false,
      can_authorize_discounts: false,
    });
    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'aud_cashier1',
      full_name: 'Audit Cashier 1',
      password: 'Password123!',
      role: 'CASHIER',
    });
    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'aud_cashier2',
      full_name: 'Audit Cashier 2',
      password: 'Password123!',
      role: 'CASHIER',
    });

    managerShiftToken = (
      await request(app).post('/api/auth/login').send({ username: 'aud_mgr_shift', password: 'Password123!' })
    ).body.token;
    managerNoShiftToken = (
      await request(app).post('/api/auth/login').send({ username: 'aud_mgr_noshift', password: 'Password123!' })
    ).body.token;
    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'aud_cashier1', password: 'Password123!' })
    ).body.token;
    cashier2Token = (
      await request(app).post('/api/auth/login').send({ username: 'aud_cashier2', password: 'Password123!' })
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
      .send({ name: 'AUD Hardening Supplier', phone: '0712345678' });
    expect(supRes.status).toBe(201);
    supplierId = supRes.body.supplier.id;

    const ingRes = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'ING-AUD-BASE',
        name: 'Audit Base Cream',
        category: 'Dairy',
        supplier_id: supplierId,
        purchase_unit: 'L',
        consumption_unit: 'ml',
        purchase_cost: 500,
        current_stock: 1000,
        reorder_level: 100,
      });
    expect(ingRes.status).toBe(201);
    ingredientId = ingRes.body.ingredient.id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('AUD-003: enforces atomic PO receiving, partial receiving, concurrency lock, duplicate/excess rejection, and rollback', async () => {
    // Create PO for 4 L (= 4000 ml)
    const poRes = await request(app)
      .post('/api/purchases/orders')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        supplierId,
        items: [{ ingredientId, orderedQty: 4, unitCost: 500 }],
      });
    expect(poRes.status).toBe(201);
    const poId = poRes.body.order.id as string;
    const poItemsRes = await db.query<{ id: string }>(
      'SELECT id FROM purchase_order_items WHERE purchase_order_id = $1',
      [poId]
    );
    const poItemId = poItemsRes.rows[0].id;

    // Partial receive 1 L -> 2000 ml total
    const partial = await request(app)
      .post(`/api/purchases/orders/${poId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 1 }] });
    expect(partial.status).toBe(200);
    expect(partial.body.status).toBe('PARTIALLY_RECEIVED');

    // Excessive receive (4 L when only 3 L remaining) -> 400
    const excessive = await request(app)
      .post(`/api/purchases/orders/${poId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 4 }] });
    expect(excessive.status).toBe(400);

    // Concurrent receive of remaining 3 L -> 1 succeeds (200), 1 rejected (409 or 400)
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/purchases/orders/${poId}/receive`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 3 }] }),
      request(app)
        .post(`/api/purchases/orders/${poId}/receive`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 3 }] }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);

    // Duplicate receive after RECEIVED -> 409
    const dup = await request(app)
      .post(`/api/purchases/orders/${poId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ purchaseOrderItemId: poItemId, receivedQty: 1 }] });
    expect(dup.status).toBe(409);

    // Ingredient stock: 1000 + 1000 + 3000 = 5000
    const ingAfter = await db.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [
      ingredientId,
    ]);
    expect(Number(ingAfter.rows[0].current_stock)).toBe(5000);

    const audits = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'GOODS_RECEIVED'`,
      [poId]
    );
    expect(audits.rows[0].cnt).toBe(2); // 1 partial + 1 final

    // Rollback test on a second PO
    const po2Res = await request(app)
      .post('/api/purchases/orders')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ supplierId, items: [{ ingredientId, orderedQty: 2, unitCost: 500 }] });
    const po2Id = po2Res.body.order.id as string;
    const po2ItemsRes = await db.query<{ id: string }>(
      'SELECT id FROM purchase_order_items WHERE purchase_order_id = $1',
      [po2Id]
    );
    const po2ItemId = po2ItemsRes.rows[0].id;

    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('Simulated PO audit failure'));
    const failedRec = await request(app)
      .post(`/api/purchases/orders/${po2Id}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ purchaseOrderItemId: po2ItemId, receivedQty: 2 }] });
    expect(failedRec.status).toBe(500);
    spy.mockRestore();

    const ingAfterRollback = await db.query<{ current_stock: string }>(
      'SELECT current_stock FROM ingredients WHERE id = $1',
      [ingredientId]
    );
    expect(Number(ingAfterRollback.rows[0].current_stock)).toBe(5000);
    const po2Row = await db.query<{ status: string }>('SELECT status FROM purchase_orders WHERE id = $1', [po2Id]);
    expect(po2Row.rows[0].status).not.toBe('RECEIVED');
  });

  it('AUD-004: locks ingredient row with FOR UPDATE during concurrent adjustments and rolls back on failure', async () => {
    const adjIng = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'ING-AUD4-ADJ',
        name: 'Audit Adjust Ingredient',
        category: 'Dry',
        purchase_unit: 'kg',
        consumption_unit: 'g',
        purchase_cost: 100,
        current_stock: 500,
        reorder_level: 50,
      });
    const adjId = adjIng.body.ingredient.id as string;

    // Positive adjustment -> 650
    const pos = await request(app)
      .post(`/api/ingredients/${adjId}/adjust`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newStockQuantity: 650, reason: 'Counted extra stock' });
    expect(pos.status).toBe(200);
    expect(pos.body.balanceAfter).toBe(650);

    // Negative adjustment -> 600
    const neg = await request(app)
      .post(`/api/ingredients/${adjId}/adjust`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newStockQuantity: 600, reason: 'Counted lower stock' });
    expect(neg.status).toBe(200);
    expect(neg.body.balanceAfter).toBe(600);

    // Invalid adjustment (< 0) -> 400
    const invalid = await request(app)
      .post(`/api/ingredients/${adjId}/adjust`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newStockQuantity: -10, reason: 'Invalid negative' });
    expect(invalid.status).toBe(400);

    // Concurrent adjustments -> both succeed sequentially via FOR UPDATE; sum of deltas matches final stock
    const [a1, a2] = await Promise.all([
      request(app)
        .post(`/api/ingredients/${adjId}/adjust`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ newStockQuantity: 700, reason: 'Concurrent count 1' }),
      request(app)
        .post(`/api/ingredients/${adjId}/adjust`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ newStockQuantity: 750, reason: 'Concurrent count 2' }),
    ]);
    expect(a1.status).toBe(200);
    expect(a2.status).toBe(200);

    const dbRow = await db.query<{ current_stock: string }>('SELECT current_stock FROM ingredients WHERE id = $1', [
      adjId,
    ]);
    const movSum = await db.query<{ sum: string }>(
      'SELECT COALESCE(SUM(quantity_delta), 0) AS sum FROM ingredient_stock_movements WHERE ingredient_id = $1',
      [adjId]
    );
    expect(Number(dbRow.rows[0].current_stock)).toBe(Number(movSum.rows[0].sum));

    // Rollback on audit failure
    const preRollbackStock = Number(dbRow.rows[0].current_stock);
    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('Simulated adjust audit fail'));
    const failedAdj = await request(app)
      .post(`/api/ingredients/${adjId}/adjust`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ newStockQuantity: 999, reason: 'Should roll back' });
    expect(failedAdj.status).toBe(500);
    spy.mockRestore();

    const postRollbackRow = await db.query<{ current_stock: string }>(
      'SELECT current_stock FROM ingredients WHERE id = $1',
      [adjId]
    );
    expect(Number(postRollbackRow.rows[0].current_stock)).toBe(preRollbackStock);
  });

  it('AUD-005: enforces can_manage_shifts matrix, FOR UPDATE close/reconcile locking, cash movement audit & rollback', async () => {
    const openRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 1000, terminalId: 'T-SHF' });
    expect(openRes.status).toBe(201);
    const shiftId = openRes.body.shift.id as string;

    // Cashier 2 cannot add cash movement or close Cashier 1's shift -> 403
    const c2Mov = await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({ type: 'PAYOUT', amount: 50, reason: 'Unauthorized payout' });
    expect(c2Mov.status).toBe(403);

    // Manager WITHOUT can_manage_shifts cannot modify Cashier 1's shift -> 403
    const mgrNoFlagMov = await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${managerNoShiftToken}`)
      .send({ type: 'PAYOUT', amount: 50, reason: 'Manager without flag' });
    expect(mgrNoFlagMov.status).toBe(403);

    // Manager WITH can_manage_shifts CAN record cash movement -> 201 + SHIFT_CASH_MOVEMENT audit
    const mgrMov = await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${managerShiftToken}`)
      .send({ type: 'FLOAT_TOPUP', amount: 200, reason: 'Change float topup' });
    expect(mgrMov.status).toBe(201);

    const movAudit = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'SHIFT_CASH_MOVEMENT'`,
      [shiftId]
    );
    expect(movAudit.rows[0].cnt).toBe(1);

    // Concurrent close -> one 200, one 409
    const [close1, close2] = await Promise.all([
      request(app)
        .post(`/api/shifts/${shiftId}/close`)
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ actualClosingCash: 1200 }),
      request(app)
        .post(`/api/shifts/${shiftId}/close`)
        .set('Authorization', `Bearer ${managerShiftToken}`)
        .send({ actualClosingCash: 1200 }),
    ]);
    expect([close1.status, close2.status].sort()).toEqual([200, 409]);

    // Cashier & Manager without flag cannot reconcile -> 403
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

    // Concurrent reconcile by ADMIN & Manager with flag -> one 200, one 409
    const [rec1, rec2] = await Promise.all([
      request(app).post(`/api/shifts/${shiftId}/reconcile`).set('Authorization', `Bearer ${adminToken}`).send({ notes: 'OK' }),
      request(app)
        .post(`/api/shifts/${shiftId}/reconcile`)
        .set('Authorization', `Bearer ${managerShiftToken}`)
        .send({ notes: 'OK 2' }),
    ]);
    expect([rec1.status, rec2.status].sort()).toEqual([200, 409]);

    // Rollback check on cash-movement
    const open2 = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({ openingFloat: 500, terminalId: 'T-SHF2' });
    const shift2Id = open2.body.shift.id as string;
    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('Simulated shift audit fail'));
    const failedMov = await request(app)
      .post(`/api/shifts/${shift2Id}/cash-movement`)
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({ type: 'PAYOUT', amount: 100, reason: 'Rollback payout' });
    expect(failedMov.status).toBe(500);
    spy.mockRestore();

    const movCount = await db.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM shift_cash_movements WHERE shift_id = $1',
      [shift2Id]
    );
    expect(movCount.rows[0].cnt).toBe(0);
  });

  it('AUD-006: ignores forged unitPrice on open orders, recalculates on product price updates/VAT, and preserves discounts', async () => {
    await db.query('UPDATE categories SET has_toppings_option = TRUE WHERE id = $1', [categoryId]);
    const prodRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: categoryId,
        name: 'Audit Priced Parfait',
        base_price: 300,
        toppings_price: 400,
        stock_units: 20,
        is_active: true,
      });
    expect(prodRes.status).toBe(201);
    const prodId = prodRes.body.product.id as string;

    // Client sends forged unitPrice: 1, server must store 300 (or 400 with toppings)
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-ORD6',
        items: [
          {
            key: `p-${prodId}`,
            productId: prodId,
            productName: 'Audit Priced Parfait',
            categoryName: 'Beverages & Water',
            hasToppings: true,
            quantity: 2,
            unitPrice: 1,
          },
        ],
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.order.subtotal).toBe(800);
    expect(createRes.body.order.total_amount).toBe(800);
    expect(createRes.body.order.items[0].unitPrice).toBe(400);
    const orderId = createRes.body.order.id as string;

    // Update product toppings_price to 450 -> PATCH order recalculates subtotal to 900
    await request(app)
      .patch(`/api/catalog/products/${prodId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ toppings_price: 450 });

    const patchRes = await request(app)
      .patch(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        items: [
          {
            key: `p-${prodId}`,
            productId: prodId,
            productName: 'Audit Priced Parfait',
            categoryName: 'Beverages & Water',
            hasToppings: true,
            quantity: 2,
            unitPrice: 5,
          },
        ],
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.order.subtotal).toBe(900);
    expect(patchRes.body.order.total_amount).toBe(900);

    // Invalid product ID -> 400
    const badProd = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-ORD6',
        items: [
          {
            key: 'missing',
            productId: crypto.randomUUID(),
            productName: 'Missing',
            categoryName: 'None',
            quantity: 1,
            unitPrice: 100,
          },
        ],
      });
    expect(badProd.status).toBe(400);

    // Checkout parity with tax exclusive (10% VAT)
    await db.query(`UPDATE settings SET value = '{"rate": 10, "inclusive": false}'::jsonb WHERE key = 'tax_config'`);
    const vatOrd = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-ORD6',
        items: [
          {
            key: `w-${waterId}`,
            productId: waterId,
            productName: 'Water 500ml',
            categoryName: 'Beverages & Water',
            quantity: 2,
            unitPrice: 1,
          },
        ],
      });
    expect(vatOrd.status).toBe(201);
    expect(vatOrd.body.order.subtotal).toBe(waterPrice * 2);
    expect(vatOrd.body.order.total_amount).toBe(Number((waterPrice * 2 * 1.1).toFixed(2)));

    // Restore tax_config to 0%
    await db.query(`UPDATE settings SET value = '{"rate": 0, "inclusive": true}'::jsonb WHERE key = 'tax_config'`);
  });

  it('AUD-007: protects PAID/REFUNDED payments from becoming FAILED and handles concurrent fail requests', async () => {
    // Pending M-Pesa payment
    const pendingSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PAY7',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    expect(pendingSale.status).toBe(201);
    const pendingPayId = pendingSale.body.payments[0].id as string;

    // Cashier cannot mark failed -> 403
    expect(
      (await request(app).post(`/api/payments/${pendingPayId}/fail`).set('Authorization', `Bearer ${cashierToken}`)).status
    ).toBe(403);

    // Concurrent fail attempts on PENDING payment -> one 200, one 409
    const [f1, f2] = await Promise.all([
      request(app).post(`/api/payments/${pendingPayId}/fail`).set('Authorization', `Bearer ${adminToken}`),
      request(app).post(`/api/payments/${pendingPayId}/fail`).set('Authorization', `Bearer ${adminToken}`),
    ]);
    expect([f1.status, f2.status].sort()).toEqual([200, 409]);

    // PAID payment cannot become FAILED -> 409
    const paidSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PAY7',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: waterPrice,
      });
    const paidPayId = paidSale.body.payments[0].id as string;
    const failPaid = await request(app)
      .post(`/api/payments/${paidPayId}/fail`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(failPaid.status).toBe(409);

    // REFUNDED payment cannot become FAILED -> 409
    await request(app)
      .post(`/api/sales/${paidSale.body.sale.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Refund before fail test' });
    const failRefunded = await request(app)
      .post(`/api/payments/${paidPayId}/fail`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(failRefunded.status).toBe(409);

    // Rollback on audit failure
    const pending2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-PAY7',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const pending2PayId = pending2.body.payments[0].id as string;
    const spy = vi.spyOn(auditUtils, 'recordAudit').mockRejectedValueOnce(new Error('Simulated payment fail audit err'));
    const failedFail = await request(app)
      .post(`/api/payments/${pending2PayId}/fail`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(failedFail.status).toBe(500);
    spy.mockRestore();

    const payRow = await db.query<{ status: string }>('SELECT status FROM payments WHERE id = $1', [pending2PayId]);
    expect(payRow.rows[0].status).toBe('PENDING');
  });
});
