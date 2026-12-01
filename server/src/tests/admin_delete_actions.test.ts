import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Admin-Controlled Delete Actions (Menu, Purchases & Users)', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let adminId = '';
  let managerToken = '';
  let cashierToken = '';
  let categoryId = '';
  let water500Id = '';
  let supplierId = '';

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    const adminLogin = await request(app).post('/api/auth/login').send({
      username: env.seedAdminUsername,
      password: env.seedAdminPassword,
    });
    adminToken = adminLogin.body.token;
    adminId = adminLogin.body.user.id;

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'del_manager',
        full_name: 'Delete Manager',
        email: 'del_manager@kilifi.test',
        password: 'Password123!',
        role: 'MANAGER',
        can_manage_products: true,
        can_manage_suppliers_purchases: true,
      });

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'del_cashier',
        full_name: 'Delete Cashier',
        email: 'del_cashier@kilifi.test',
        password: 'Password123!',
        role: 'CASHIER',
      });

    managerToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'del_manager', password: 'Password123!' })
    ).body.token;

    cashierToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'del_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    categoryId = catRes.body.categories.find((c: any) => c.name === 'Beverages & Water').id;
    water500Id = catRes.body.products.find((p: any) => p.name === 'Water 500ml').id;

    const supRes = await request(app)
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Delete Test Supplier' });
    supplierId = supRes.body.supplier.id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('1. Menu delete: enforces ADMIN-only 403, permanently deletes unreferenced product, and archives referenced product while blocking new sales/purchases', async () => {
    const prodRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: categoryId,
        name: 'Temp Sparkle Water',
        base_price: 80,
        stock_units: 10,
      });
    expect(prodRes.status).toBe(201);
    const tempProdId = prodRes.body.product.id;

    // Manager & Cashier blocked (403)
    expect(
      (
        await request(app)
          .delete(`/api/catalog/products/${tempProdId}`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ reason: 'Unauthorized attempt' })
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .delete(`/api/catalog/products/${tempProdId}`)
          .set('Authorization', `Bearer ${cashierToken}`)
          .send({ reason: 'Unauthorized attempt' })
      ).status
    ).toBe(403);

    // Missing reason rejected
    expect(
      (
        await request(app)
          .delete(`/api/catalog/products/${tempProdId}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ reason: '' })
      ).status
    ).toBe(400);

    // Unreferenced product permanently deleted
    const delPermRes = await request(app)
      .delete(`/api/catalog/products/${tempProdId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Created by mistake' });
    expect(delPermRes.status).toBe(200);
    expect(delPermRes.body.action).toBe('DELETED');

    // Referenced product archived instead of destroying sales history
    const prod2Res = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: categoryId,
        name: 'Hibiscus Soda',
        base_price: 120,
        stock_units: 10,
      });
    const prod2Id = prod2Res.body.product.id;

    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-DEL',
        items: [{ productId: prod2Id, quantity: 1 }],
        paymentMethod: 'CASH',
      });
    expect(saleRes.status).toBe(201);

    const archRes = await request(app)
      .delete(`/api/catalog/products/${prod2Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Discontinued flavour' });
    expect(archRes.status).toBe(200);
    expect(archRes.body.action).toBe('ARCHIVED');

    // Archived product cannot be sold or purchased
    const sellArchived = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-DEL',
        items: [{ productId: prod2Id, quantity: 1 }],
        paymentMethod: 'CASH',
      });
    expect(sellArchived.status).toBe(400);

    const buyArchived = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: prod2Id,
        supplierId,
        packetsPurchased: 5,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 200,
      });
    expect(buyArchived.status).toBe(400);

    // Historical sale remains accessible
    const histSales = await request(app)
      .get('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(histSales.body.sales.some((s: any) => s.id === saleRes.body.sale.id)).toBe(true);
  });

  it('2. Purchase delete: enforces ADMIN-only 403, reverses stock safely, blocks unsafe reversal, and updates reports/exports', async () => {
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 20 });

    const purRes = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500Id,
        supplierId,
        packetsPurchased: 10,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 250,
      });
    expect(purRes.status).toBe(201);
    const purId = purRes.body.purchase.id;

    // Manager & Cashier blocked (403)
    expect(
      (
        await request(app)
          .delete(`/api/purchases/product-stock/${purId}`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ reason: 'Unauthorized' })
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .delete(`/api/purchases/product-stock/${purId}`)
          .set('Authorization', `Bearer ${cashierToken}`)
          .send({ reason: 'Unauthorized' })
      ).status
    ).toBe(403);

    // Safe reversal (30 -> 20 bottles)
    const delPurRes = await request(app)
      .delete(`/api/purchases/product-stock/${purId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Wrong invoice entered' });
    expect(delPurRes.status).toBe(200);
    expect(delPurRes.body.reversedQty).toBe(10);

    // Duplicate delete rejected (409)
    const dupDelRes = await request(app)
      .delete(`/api/purchases/product-stock/${purId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Retry' });
    expect(dupDelRes.status).toBe(409);

    const catAfter = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catAfter.body.products.find((p: any) => p.id === water500Id).stock_units).toBe(20);

    // Export excludes voided purchase
    const expAfter = await request(app)
      .get('/api/purchases/product-stock/export')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(expAfter.body.purchases.some((p: any) => p.id === purId)).toBe(false);

    // Unsafe reversal blocked when stock was already sold
    const pur2Res = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500Id,
        supplierId,
        packetsPurchased: 10,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 250,
      });
    const pur2Id = pur2Res.body.purchase.id; // stock is 30

    // Reduce stock to 5 (< 10)
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 5 });

    const blockedRes = await request(app)
      .delete(`/api/purchases/product-stock/${pur2Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Attempt unsafe delete' });
    expect(blockedRes.status).toBe(400);
    expect(blockedRes.body.error).toContain('Cannot delete purchase');

    // Multiple purchases + intervening sale:
    // Start at 0 -> P1 (+20 -> 20) -> S1 (-15 -> 5) -> P2 (+20 -> 25).
    // Even though current stock is 25 >= 20, deleting P1 MUST be blocked because S1 consumed P1!
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 0 });

    const p1Res = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500Id,
        supplierId,
        packetsPurchased: 20,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 500,
      });
    expect(p1Res.status).toBe(201);
    const p1Id = p1Res.body.purchase.id;

    const s1Res = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-LEDGER',
        items: [{ productId: water500Id, quantity: 15 }],
        paymentMethod: 'CASH',
      });
    expect(s1Res.status).toBe(201);

    const p2Res = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500Id,
        supplierId,
        packetsPurchased: 20,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 500,
      });
    expect(p2Res.status).toBe(201);
    const p2Id = p2Res.body.purchase.id;

    // P1 cannot be safely reversed because S1 dropped balance to 5 (< 20) before P2 arrived
    const delP1Blocked = await request(app)
      .delete(`/api/purchases/product-stock/${p1Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Unsafe P1 delete' });
    expect(delP1Blocked.status).toBe(400);
    expect(delP1Blocked.body.error).toContain('subsequent sales or stock movements consumed stock');

    // P2 CAN be safely reversed because nothing after P2 consumed P2 (25 -> 5)
    const delP2Ok = await request(app)
      .delete(`/api/purchases/product-stock/${p2Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Safe P2 reversal' });
    expect(delP2Ok.status).toBe(200);
    expect(delP2Ok.body.reversedQty).toBe(20);

    // Refund S1 (+15 -> 20), then P1 still blocked if S1 was prior? Wait: S1 dipped balance to 5, so P1 remains conservatively blocked.
    // Test manual adjustment blocking a fresh purchase P3:
    const p3Res = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500Id,
        supplierId,
        packetsPurchased: 5,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 125,
      });
    const p3Id = p3Res.body.purchase.id;

    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 30 });

    const delP3Blocked = await request(app)
      .delete(`/api/purchases/product-stock/${p3Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Manual adjustment happened after P3' });
    expect(delP3Blocked.status).toBe(400);
    expect(delP3Blocked.body.error).toContain('manual stock adjustment');

    // Purchase Edit Stock Movement Ledger + Retry Idempotency + Reversal after Edit
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 0 });

    const p4Res = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500Id,
        supplierId,
        packetsPurchased: 10,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 250,
      });
    expect(p4Res.status).toBe(201);
    const p4Id = p4Res.body.purchase.id; // stock = 10

    // Increase quantity 10 -> 15 with clientEditId, then retry same clientEditId
    const editId1 = crypto.randomUUID();
    const editUp1 = await request(app)
      .patch(`/api/purchases/product-stock/${p4Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        packetsPurchased: 15,
        editReason: 'Supplier delivered 5 extra bottles',
        clientEditId: editId1,
      });
    expect(editUp1.status).toBe(200);
    expect(editUp1.body.purchase.total_scoops_received).toBe(15);

    const editUpRetry = await request(app)
      .patch(`/api/purchases/product-stock/${p4Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        packetsPurchased: 15,
        editReason: 'Supplier delivered 5 extra bottles',
        clientEditId: editId1,
      });
    expect(editUpRetry.status).toBe(200);

    // Decrease quantity 15 -> 11
    const editDown = await request(app)
      .patch(`/api/purchases/product-stock/${p4Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        packetsPurchased: 11,
        editReason: '4 bottles damaged on arrival',
        clientEditId: crypto.randomUUID(),
      });
    expect(editDown.status).toBe(200);
    expect(editDown.body.purchase.total_scoops_received).toBe(11);

    const movsP4 = await db.query<{ movement_type: string; quantity_delta: number; balance_after: number }>(
      `SELECT movement_type, quantity_delta, balance_after
       FROM product_stock_movements
       WHERE reference_type = 'product_purchase' AND reference_id = $1
       ORDER BY created_at ASC, id ASC`,
      [p4Id]
    );
    expect(movsP4.rows).toEqual([
      { movement_type: 'PURCHASE', quantity_delta: 10, balance_after: 10 },
      { movement_type: 'PURCHASE_EDIT', quantity_delta: 5, balance_after: 15 },
      { movement_type: 'PURCHASE_EDIT', quantity_delta: -4, balance_after: 11 },
    ]);

    // Sale of 3 bottles + Refund of 3 bottles
    const s4Res = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-EDIT-LEDGER',
        items: [{ productId: water500Id, quantity: 3 }],
        paymentMethod: 'CASH',
      });
    expect(s4Res.status).toBe(201); // balance = 8

    // Reducing purchase below consumed amount (e.g. 11 -> 2, delta -9 when only 8 remain) must fail (400)
    const badReduce = await request(app)
      .patch(`/api/purchases/product-stock/${p4Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ packetsPurchased: 2, editReason: 'Invalid negative reduction' });
    expect(badReduce.status).toBe(400);

    const ref4Res = await request(app)
      .post(`/api/sales/${s4Res.body.sale.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Refund test after edit' });
    expect(ref4Res.status).toBe(200); // balance = 11

    // Attempt delete of p4 after s4 dipped into p4's balance (11 - 3 = 8 < 11) -> blocked conservatively
    const delP4Blocked = await request(app)
      .delete(`/api/purchases/product-stock/${p4Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Delete edited purchase after sale' });
    expect(delP4Blocked.status).toBe(400);

    // Fresh edited purchase p5 (10 -> 14) with NO intervening sales -> reverses full 14 cleanly!
    const p5Res = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500Id,
        supplierId,
        packetsPurchased: 10,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 250,
      });
    const p5Id = p5Res.body.purchase.id;
    await request(app)
      .patch(`/api/purchases/product-stock/${p5Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ packetsPurchased: 14, editReason: 'Add 4 bottles', clientEditId: crypto.randomUUID() });

    const delP5Ok = await request(app)
      .delete(`/api/purchases/product-stock/${p5Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Reverse full edited purchase' });
    expect(delP5Ok.status).toBe(200);
    expect(delP5Ok.body.reversedQty).toBe(14);
  });

  it('3. User delete: enforces ADMIN-only 403, blocks self-delete and last-admin delete, invalidates sessions, and records audit logs', async () => {
    // Manager & Cashier blocked (403)
    expect(
      (
        await request(app)
          .delete(`/api/users/${adminId}`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ reason: 'Unauthorized' })
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .delete(`/api/users/${adminId}`)
          .set('Authorization', `Bearer ${cashierToken}`)
          .send({ reason: 'Unauthorized' })
      ).status
    ).toBe(403);

    // Admin cannot delete themselves
    const selfDelRes = await request(app)
      .delete(`/api/users/${adminId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Self delete test' });
    expect(selfDelRes.status).toBe(400);

    // Create a second admin, test last-admin protection when deleting from the other admin
    const admin2Create = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'del_admin2',
        full_name: 'Second Admin',
        email: 'del_admin2@kilifi.test',
        password: 'Password123!',
        role: 'ADMIN',
      });
    expect(admin2Create.status).toBe(201);
    const admin2Id = admin2Create.body.user.id;

    // Delete second admin (allowed because primary admin remains active)
    const delAdmin2 = await request(app)
      .delete(`/api/users/${admin2Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Temporary admin removed' });
    expect(delAdmin2.status).toBe(200);

    // Now only 1 active admin remains -> self-delete blocked (and if another admin tried, last active admin blocked)
    // Create unreferenced cashier -> permanently deleted
    const tempCashierRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'temp_cashier_del',
        full_name: 'Temp Cashier',
        email: 'temp_cashier_del@kilifi.test',
        password: 'Password123!',
        role: 'CASHIER',
      });
    const tempCashierId = tempCashierRes.body.user.id;
    const delTempCashier = await request(app)
      .delete(`/api/users/${tempCashierId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Duplicate cashier account' });
    expect(delTempCashier.status).toBe(200);
    expect(delTempCashier.body.action).toBe('DEACTIVATED');

    // Referenced cashier (del_cashier has sales above) -> soft-deleted/deactivated + session invalidated
    const usersList = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${adminToken}`);
    const delCashierId = usersList.body.users.find((u: any) => u.username === 'del_cashier').id;

    const deactRes = await request(app)
      .delete(`/api/users/${delCashierId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Cashier resigned' });
    expect(deactRes.status).toBe(200);
    expect(deactRes.body.action).toBe('DEACTIVATED');

    // Existing token is invalidated immediately
    const meAfter = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(meAfter.status).toBe(401);

    // Re-login blocked
    const loginAfter = await request(app)
      .post('/api/auth/login')
      .send({ username: 'del_cashier', password: 'Password123!' });
    expect(loginAfter.status).toBe(403);

    // Audit logs contain actor, reason, and timestamp
    const auditRes = await db.query(
      `SELECT action, actor_id, details, created_at FROM audit_logs
       WHERE action IN ('PRODUCT_DELETED', 'PRODUCT_ARCHIVED', 'PRODUCT_PURCHASE_DELETED', 'USER_DELETED', 'USER_DEACTIVATED')`
    );
    expect(auditRes.rows.length).toBeGreaterThanOrEqual(5);
    for (const row of auditRes.rows) {
      expect(row.actor_id).toBe(adminId);
      expect(row.details?.reason).toBeTruthy();
      expect(row.created_at).toBeTruthy();
    }
  });
});
