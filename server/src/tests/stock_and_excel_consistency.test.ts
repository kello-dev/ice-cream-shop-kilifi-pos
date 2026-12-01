import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Automatic Stock Deduction, Authoritative Balance, Concurrency & Report Consistency', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashier1Token = '';
  let cashier2Token = '';
  let vanillaId = '';
  let water500Id = '';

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
      .send({ username: 'stk_c1', full_name: 'Cashier One', password: 'Password123!', role: 'CASHIER' });
    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'stk_c2', full_name: 'Cashier Two', password: 'Password123!', role: 'CASHIER' });

    cashier1Token = (
      await request(app).post('/api/auth/login').send({ username: 'stk_c1', password: 'Password123!' })
    ).body.token;
    cashier2Token = (
      await request(app).post('/api/auth/login').send({ username: 'stk_c2', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    vanillaId = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    ).id;
    water500Id = catRes.body.products.find((p: any) => p.name === 'Water 500ml').id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('deducts 23 -> 21 scoops for ice cream and 29 -> 28 bottles for water consistently across catalog and stock reports', async () => {
    // Set exact starting stocks: 23 scoops Vanilla, 29 bottles Water 500ml
    await request(app)
      .patch(`/api/catalog/products/${vanillaId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 23 });
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 29 });

    // Sell 2 scoops Vanilla + 1 bottle Water 500ml
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-STK',
        items: [
          { productId: vanillaId, quantity: 2 },
          { productId: water500Id, quantity: 1 },
        ],
        paymentMethod: 'CASH',
      });
    expect(saleRes.status).toBe(201);

    // Verify catalog remaining stock
    const catAfter = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const vanillaAfter = catAfter.body.products.find((p: any) => p.id === vanillaId);
    const waterAfter = catAfter.body.products.find((p: any) => p.id === water500Id);
    expect(vanillaAfter.stock_units).toBe(21);
    expect(vanillaAfter.consumption_unit).toBe('Scoop');
    expect(waterAfter.stock_units).toBe(28);
    expect(waterAfter.consumption_unit).toBe('Bottle');

    // Verify authoritative stock balance report
    const stkRes = await request(app)
      .get('/api/reports/stock-balance')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(stkRes.status).toBe(200);

    const vRow = stkRes.body.stockBalance.find((r: any) => r.product_id === vanillaId);
    expect(vRow).toMatchObject({
      unit: 'Scoop',
      opening_stock: 23,
      purchased_qty: 0,
      sold_qty: 2,
      adjustments: 0,
      closing_stock: 21,
    });

    const wRow = stkRes.body.stockBalance.find((r: any) => r.product_id === water500Id);
    expect(wRow).toMatchObject({
      unit: 'Bottle',
      opening_stock: 29,
      purchased_qty: 0,
      sold_qty: 1,
      adjustments: 0,
      closing_stock: 28,
    });

    // Refund the sale -> restores 21 -> 23 scoops and 28 -> 29 bottles
    const refundRes = await request(app)
      .post(`/api/sales/${saleRes.body.sale.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Customer changed mind' });
    expect(refundRes.status).toBe(200);

    const catAfterRefund = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterRefund.body.products.find((p: any) => p.id === vanillaId).stock_units).toBe(23);
    expect(catAfterRefund.body.products.find((p: any) => p.id === water500Id).stock_units).toBe(29);

    const stkAfterRefund = await request(app)
      .get('/api/reports/stock-balance')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(stkAfterRefund.body.stockBalance.find((r: any) => r.product_id === vanillaId)).toMatchObject({
      opening_stock: 23,
      sold_qty: 0,
      closing_stock: 23,
    });
    expect(stkAfterRefund.body.stockBalance.find((r: any) => r.product_id === water500Id)).toMatchObject({
      opening_stock: 29,
      sold_qty: 0,
      closing_stock: 29,
    });
  });

  it('prevents overselling, handles simultaneous cashiers safely, and prevents duplicate deductions on replay/offline sync', async () => {
    // Set Water 500ml to exactly 2 bottles
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 2 });

    // Oversell attempt (3 > 2) rejected
    const overRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-STK',
        items: [{ productId: water500Id, quantity: 3 }],
        paymentMethod: 'CASH',
      });
    expect(overRes.status).toBe(400);

    // Two cashiers simultaneously try to buy 2 bottles each
    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          clientTxId: crypto.randomUUID(),
          terminalId: 'T-STK-1',
          items: [{ productId: water500Id, quantity: 2 }],
          paymentMethod: 'CASH',
        }),
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashier2Token}`)
        .send({
          clientTxId: crypto.randomUUID(),
          terminalId: 'T-STK-2',
          items: [{ productId: water500Id, quantity: 2 }],
          paymentMethod: 'CASH',
        }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 400]);

    // Stock must be 0, never negative
    const catZero = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catZero.body.products.find((p: any) => p.id === water500Id).stock_units).toBe(0);

    // Offline sync idempotency & replay protection
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 10 });

    const offlineTxId = crypto.randomUUID();
    const syncPayload = {
      transactions: [
        {
          clientTxId: offlineTxId,
          receiptNumber: 'KLF-OFF-1001',
          terminalId: 'T-OFF',
          items: [{ productId: water500Id, quantity: 3, unitPrice: 50 }],
          paymentMethod: 'CASH',
          soldAt: new Date().toISOString(),
        },
      ],
    };

    const sync1 = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send(syncPayload);
    expect(sync1.status).toBe(200);
    expect(sync1.body.results[0].status).toBe('SYNCED');

    // Replay same offline transaction ID -> must NOT deduct again
    const sync2 = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send(syncPayload);
    expect(sync2.status).toBe(200);
    expect(sync2.body.results[0].status).toBe('DEDUPLICATED');

    const catAfterReplay = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterReplay.body.products.find((p: any) => p.id === water500Id).stock_units).toBe(7);
  });
});
