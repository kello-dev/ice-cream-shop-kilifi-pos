import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../app.js';
import { setDb } from '../db/pool.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';

describe('Stock Purchase Recording & Regression Suite', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashierToken = '';
  let vanillaId = '';
  let chocolateId = '';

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
      .send({ username: 'pur_cashier', full_name: 'Cashier Pur', password: 'Password123!', role: 'CASHIER' });

    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'pur_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    vanillaId = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    ).id;
    chocolateId = catRes.body.products.find(
      (p: any) => p.name === 'Chocolate' && p.category_name === 'Daily Happiness Dose'
    ).id;
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('records a stock purchase, converts 7 packets x 23 scoops to 161 scoops, and updates inventory atomically', async () => {
    const beforeRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      vanillaId,
    ]);
    const beforeStock = Number(beforeRes.rows[0].stock_units);

    const res = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: vanillaId,
        packetsPurchased: 7,
        scoopsPerPacket: 23,
        totalCost: 3220,
        notes: 'Morning delivery',
        clientPurchaseId: crypto.randomUUID(),
      });

    expect(res.status).toBe(201);
    expect(res.body.purchase.total_scoops_received).toBe(161);
    expect(res.body.purchase.cost_per_scoop).toBe(20);

    const afterRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      vanillaId,
    ]);
    expect(Number(afterRes.rows[0].stock_units)).toBe(beforeStock + 161);
  });

  it('rejects invalid purchase payloads without modifying stock', async () => {
    const beforeRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      chocolateId,
    ]);
    const beforeStock = Number(beforeRes.rows[0].stock_units);

    const badPackets = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ productId: chocolateId, packetsPurchased: 0, scoopsPerPacket: 23, totalCost: 500 });
    expect(badPackets.status).toBe(400);

    const badCost = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ productId: chocolateId, packetsPurchased: 2, scoopsPerPacket: 23, totalCost: -10 });
    expect(badCost.status).toBe(400);

    const missingProd = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ productId: crypto.randomUUID(), packetsPurchased: 2, scoopsPerPacket: 23, totalCost: 100 });
    expect(missingProd.status).toBe(404);

    const afterRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      chocolateId,
    ]);
    expect(Number(afterRes.rows[0].stock_units)).toBe(beforeStock);
  });

  it('rejects unauthenticated and unauthorized (CASHIER) stock purchase requests', async () => {
    const unauth = await request(app)
      .post('/api/purchases/product-stock')
      .send({ productId: vanillaId, packetsPurchased: 1, scoopsPerPacket: 20, totalCost: 200 });
    expect(unauth.status).toBe(401);

    const forbidden = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ productId: vanillaId, packetsPurchased: 1, scoopsPerPacket: 20, totalCost: 200 });
    expect(forbidden.status).toBe(403);
  });

  it('prevents duplicate stock purchase submissions using clientPurchaseId', async () => {
    const clientPurchaseId = crypto.randomUUID();
    const beforeRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      chocolateId,
    ]);
    const beforeStock = Number(beforeRes.rows[0].stock_units);

    const first = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: chocolateId,
        packetsPurchased: 2,
        scoopsPerPacket: 20,
        totalCost: 800,
        clientPurchaseId,
      });
    expect(first.status).toBe(201);

    const dup = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: chocolateId,
        packetsPurchased: 2,
        scoopsPerPacket: 20,
        totalCost: 800,
        clientPurchaseId,
      });
    expect(dup.status).toBe(409);

    const afterRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      chocolateId,
    ]);
    expect(Number(afterRes.rows[0].stock_units)).toBe(beforeStock + 40);
  });

  it('rolls back inventory and purchase record if a database constraint fails inside the transaction', async () => {
    const beforeRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      chocolateId,
    ]);
    const beforeStock = Number(beforeRes.rows[0].stock_units);
    const countBefore = await db.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM product_purchases');

    // Non-existent supplierId triggers FK violation inside the transaction
    const failRes = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: chocolateId,
        supplierId: crypto.randomUUID(),
        packetsPurchased: 5,
        scoopsPerPacket: 20,
        totalCost: 1500,
      });
    expect(failRes.status).toBe(500);
    expect(failRes.body.error).toMatch(/Database error/i);

    const afterRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      chocolateId,
    ]);
    const countAfter = await db.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM product_purchases');
    expect(Number(afterRes.rows[0].stock_units)).toBe(beforeStock);
    expect(Number(countAfter.rows[0].cnt)).toBe(Number(countBefore.rows[0].cnt));
  });
});
