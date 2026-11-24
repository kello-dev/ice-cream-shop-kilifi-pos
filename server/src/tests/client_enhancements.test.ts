import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../app.js';
import { setDb } from '../db/pool.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';

describe('Client-Requested Enhancements: Stock Status, In-House, Open Orders, Packet Purchases & Reports', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;

  let adminToken = '';
  let cashier1Token = '';
  let cashier2Token = '';
  let vanillaId = '';
  let strawberryId = '';
  let bananaSplitId = '';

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
      .send({ username: 'c_enh_1', full_name: 'Cashier One', password: 'Password123!', role: 'CASHIER' });

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'c_enh_2', full_name: 'Cashier Two', password: 'Password123!', role: 'CASHIER' });

    cashier1Token = (
      await request(app).post('/api/auth/login').send({ username: 'c_enh_1', password: 'Password123!' })
    ).body.token;
    cashier2Token = (
      await request(app).post('/api/auth/login').send({ username: 'c_enh_2', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    vanillaId = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    ).id;
    strawberryId = catRes.body.products.find(
      (p: any) => p.name === 'Strawberry' && p.category_name === 'Daily Happiness Dose'
    ).id;
    bananaSplitId = catRes.body.products.find((p: any) => p.name === 'Banana Split').id;
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('enforces OUT OF STOCK guard and updates in_stock automatically', async () => {
    await request(app)
      .patch(`/api/catalog/products/${strawberryId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 0 });

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${cashier1Token}`);
    const straw = catRes.body.products.find((p: any) => p.id === strawberryId);
    expect(straw.in_stock).toBe(false);

    const oosSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: strawberryId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: 150,
      });
    expect(oosSale.status).toBe(400);
    expect(oosSale.body.error).toMatch(/OUT OF STOCK/i);
  });

  it('records packet-to-scoop purchases, calculates cost per scoop, and preserves historical conversion snapshots', async () => {
    // 7 packets x 23 scoops/packet = 161 scoops @ KSh 3,220 (KSh 20/scoop)
    const purRes = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: vanillaId,
        packetsPurchased: 7,
        scoopsPerPacket: 23,
        totalCost: 3220,
      });
    expect(purRes.status).toBe(201);
    expect(purRes.body.purchase.total_scoops_received).toBe(161);
    expect(purRes.body.purchase.cost_per_scoop).toBe(20);

    // Changing Vanilla's scoops_per_packet later must NOT alter historical purchase snapshot
    await request(app)
      .patch(`/api/catalog/products/${vanillaId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ scoops_per_packet: 30 });

    const histRes = await request(app)
      .get('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`);
    const saved = histRes.body.purchases.find((p: any) => p.id === purRes.body.purchase.id);
    expect(saved.scoops_per_packet_snapshot).toBe(23);
    expect(saved.total_scoops_received).toBe(161);
  });

  it('supports IN-HOUSE payment method without inflating cash/M-Pesa collections and settles without duplicating revenue', async () => {
    // Missing person name -> 400
    const badIh = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        paymentMethod: 'IN_HOUSE',
      });
    expect(badIh.status).toBe(400);

    const ihRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }], // KSh 500
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Owner Family',
      });
    expect(ihRes.status).toBe(201);
    expect(ihRes.body.payments[0].method).toBe('IN_HOUSE');
    expect(ihRes.body.payments[0].in_house_person).toBe('Owner Family');

    // Cashier report separates actual money collected (0) from in-house consumption (500)
    const rep1 = await request(app)
      .get('/api/reports/cashier')
      .set('Authorization', `Bearer ${cashier1Token}`);
    expect(rep1.status).toBe(200);
    expect(rep1.body.summary.actual_cash_collected).toBe(0);
    expect(rep1.body.summary.actual_mpesa_collected).toBe(0);
    expect(rep1.body.summary.in_house_consumption_value).toBe(500);
    expect(rep1.body.summary.in_house_outstanding_value).toBe(500);

    // Admin settles in-house record -> outstanding becomes 0, no duplicate sale
    const settleRes = await request(app)
      .post(`/api/payments/${ihRes.body.payments[0].id}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'CASH' });
    expect(settleRes.status).toBe(200);

    const rep2 = await request(app)
      .get('/api/reports/cashier')
      .set('Authorization', `Bearer ${cashier1Token}`);
    expect(rep2.body.summary.in_house_outstanding_value).toBe(0);
    expect(rep2.body.summary.completed_orders).toBe(1);
  });

  it('supports >3 simultaneous open/held orders, ownership protection, resume, checkout & duplicate prevention', async () => {
    const orderIds: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          customerLabel: `Customer ${i}`,
          terminalId: 'T-1',
          status: 'HELD',
          items: [
            {
              key: `${vanillaId}_none_plain`,
              productId: vanillaId,
              productName: 'Vanilla',
              categoryName: 'Daily Happiness Dose',
              hasToppings: false,
              quantity: 1,
              unitPrice: 150,
            },
          ],
        });
      expect(res.status).toBe(201);
      orderIds.push(res.body.order.id);
    }

    const listRes = await request(app).get('/api/orders').set('Authorization', `Bearer ${cashier1Token}`);
    expect(listRes.body.orders.length).toBeGreaterThanOrEqual(4);

    // Cashier 2 cannot overwrite Cashier 1's held order
    const crossEdit = await request(app)
      .patch(`/api/orders/${orderIds[0]}`)
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({ customerLabel: 'Hijacked' });
    expect(crossEdit.status).toBe(403);

    // Complete payment on order 1
    const payOrd = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-1',
        openOrderId: orderIds[0],
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: 200,
      });
    expect(payOrd.status).toBe(201);

    // Attempting to pay the same resumed order again is blocked (409)
    const dupOrd = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-1',
        openOrderId: orderIds[0],
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: 200,
      });
    expect(dupOrd.status).toBe(409);

    // Cancel order 2 requires Admin/Manager
    const cashierCancel = await request(app)
      .post(`/api/orders/${orderIds[1]}/cancel`)
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({ reason: 'Customer left' });
    expect(cashierCancel.status).toBe(403);

    const adminCancel = await request(app)
      .post(`/api/orders/${orderIds[1]}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Customer left' });
    expect(adminCancel.status).toBe(200);
  });

  it('Priority 2: handles 6 simultaneous open orders, independence, ownership, optimistic locking & concurrent checkout without duplicate payments', async () => {
    const createdOrders: any[] = [];
    for (let i = 1; i <= 6; i++) {
      const qty = i;
      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          customerLabel: `Table ${i}`,
          terminalId: 'T-MULTI',
          status: i % 2 === 0 ? 'OPEN' : 'HELD',
          items: [
            {
              key: `${vanillaId}_none_plain`,
              productId: vanillaId,
              productName: 'Vanilla',
              categoryName: 'Daily Happiness Dose',
              hasToppings: false,
              quantity: qty,
              unitPrice: 150,
            },
          ],
        });
      expect(res.status).toBe(201);
      createdOrders.push(res.body.order);
    }

    // All 6 orders have unique references and independent totals
    const refs = new Set(createdOrders.map((o) => o.order_reference));
    expect(refs.size).toBe(6);
    expect(createdOrders.map((o) => o.total_amount)).toEqual([150, 300, 450, 600, 750, 900]);

    // Cashier 2 cannot see Cashier 1's open orders or patch them
    const c2List = await request(app).get('/api/orders').set('Authorization', `Bearer ${cashier2Token}`);
    expect(c2List.status).toBe(200);
    expect(c2List.body.orders.length).toBe(0);

    const c2Patch = await request(app)
      .patch(`/api/orders/${createdOrders[0].id}`)
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({ customerLabel: 'Unauthorized' });
    expect(c2Patch.status).toBe(403);

    // Optimistic concurrency control on PATCH (stale expectedVersion -> 409)
    const okPatch = await request(app)
      .patch(`/api/orders/${createdOrders[2].id}`)
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({ customerLabel: 'Table 3 Updated', expectedVersion: createdOrders[2].version });
    expect(okPatch.status).toBe(200);
    expect(okPatch.body.order.version).toBe(createdOrders[2].version + 1);

    const stalePatch = await request(app)
      .patch(`/api/orders/${createdOrders[2].id}`)
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({ customerLabel: 'Stale', expectedVersion: createdOrders[2].version });
    expect(stalePatch.status).toBe(409);

    // Resume and complete two different orders independently
    const payOrder4 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-MULTI',
        openOrderId: createdOrders[3].id,
        items: [{ productId: vanillaId, hasToppings: false, quantity: 4 }],
        paymentMethod: 'CASH',
        amountTendered: 600,
      });
    expect(payOrder4.status).toBe(201);
    expect(Number(payOrder4.body.sale.total_amount)).toBe(600);

    // Concurrent checkout on the same open order -> only 1 succeeds (201), other is rejected (409), no duplicate payment
    const [raceA, raceB] = await Promise.all([
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          terminalId: 'T-MULTI',
          openOrderId: createdOrders[4].id,
          items: [{ productId: vanillaId, hasToppings: false, quantity: 5 }],
          paymentMethod: 'CASH',
          amountTendered: 750,
        }),
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          terminalId: 'T-MULTI',
          openOrderId: createdOrders[4].id,
          items: [{ productId: vanillaId, hasToppings: false, quantity: 5 }],
          paymentMethod: 'CASH',
          amountTendered: 750,
        }),
    ]);

    const statuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const paymentsForOrder5 = await db.query(
      `SELECT COUNT(*)::int AS cnt
       FROM payments
       WHERE sale_id = (SELECT completed_sale_id FROM open_orders WHERE id = $1)`,
      [createdOrders[4].id]
    );
    expect(paymentsForOrder5.rows[0].cnt).toBe(1);
  });
});
