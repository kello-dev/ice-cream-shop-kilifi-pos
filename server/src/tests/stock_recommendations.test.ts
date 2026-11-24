import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../app.js';
import { setDb } from '../db/pool.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';

describe('Priority 3: Stock Replenishment Recommendations & Flavour Analytics', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';

  let vanillaId = '';
  let chocolateId = '';
  let mangoId = '';
  let lemonId = '';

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

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const products = catRes.body.products as any[];
    vanillaId = products.find((p) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose').id;
    chocolateId = products.find((p) => p.name === 'Chocolate' && p.category_name === 'Daily Happiness Dose').id;
    mangoId = products.find((p) => p.name === 'Mango').id;
    lemonId = products.find((p) => p.name === 'Lemon').id;

    // Configure clear stock & packet conversion levels:
    // Vanilla: low stock (5 <= threshold 10), 23 scoops/packet -> needs restock
    await request(app)
      .patch(`/api/catalog/products/${vanillaId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 5, low_stock_threshold: 10, scoops_per_packet: 23 });

    // Chocolate: low stock (5 <= threshold 10), 10 scoops/packet -> different packet conversion
    await request(app)
      .patch(`/api/catalog/products/${chocolateId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 5, low_stock_threshold: 10, scoops_per_packet: 10 });

    // Mango: high sufficient stock (500, threshold 10) -> should NOT be recommended for restock
    await request(app)
      .patch(`/api/catalog/products/${mangoId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 500, low_stock_threshold: 10, scoops_per_packet: 20 });

    // Lemon: sufficient stock (50, threshold 10), 0 sold -> low-selling flavour, NOT needing restock
    await request(app)
      .patch(`/api/catalog/products/${lemonId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 50, low_stock_threshold: 10, scoops_per_packet: 20 });
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('calculates preliminary recommendations (<5 orders), best/low-selling flavours, sufficient stock exclusions & packet conversion rates', async () => {
    // 2 completed sales (< 5 -> preliminary)
    await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        terminalId: 'T-REC',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 3 }],
        paymentMethod: 'CASH',
        amountTendered: 450,
      });

    await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        terminalId: 'T-REC',
        items: [{ productId: chocolateId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: 150,
      });

    const repPrelim = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repPrelim.status).toBe(200);
    expect(repPrelim.body.recommendationsPreliminary).toBe(true);

    // Best-selling flavour should start with Vanilla (3 sold)
    expect(repPrelim.body.bestSellingFlavours[0].flavour_name).toBe('Vanilla');
    expect(Number(repPrelim.body.bestSellingFlavours[0].quantity_sold)).toBe(3);

    // Low-selling flavours include in-stock 0-sold flavours and exclude best-selling Vanilla
    const lowNames = repPrelim.body.leastSellingFlavours.map((f: any) => f.flavour_name);
    expect(lowNames.length).toBe(5);
    expect(lowNames).not.toContain('Vanilla');
    expect(Number(repPrelim.body.leastSellingFlavours[0].quantity_sold)).toBe(0);

    const recsPrelim = repPrelim.body.stockRecommendations as any[];
    const mangoRec = recsPrelim.find((r) => r.product_id === mangoId);
    const lemonRec = recsPrelim.find((r) => r.product_id === lemonId);
    expect(mangoRec).toBeUndefined();
    expect(lemonRec).toBeUndefined();

    // Vanilla: started at 5, sold 3 -> current_stock = 2, threshold 10 -> target7DayStock = max(20, ceil(3*7)=21) = 21 -> deficit = 19 -> ceil(19/23) = 1 packet
    const vanillaRec = recsPrelim.find((r) => r.product_id === vanillaId);
    expect(vanillaRec).toBeDefined();
    expect(vanillaRec.current_stock).toBe(2);
    expect(vanillaRec.suggested_scoops).toBe(19);
    expect(vanillaRec.suggested_packets).toBe(1);

    // Chocolate: started at 5, sold 1 -> current_stock = 4, threshold 10 -> target7DayStock = max(20, 7) = 20 -> deficit = 16 -> ceil(16/10) = 2 packets
    const chocRec = recsPrelim.find((r) => r.product_id === chocolateId);
    expect(chocRec).toBeDefined();
    expect(chocRec.current_stock).toBe(4);
    expect(chocRec.suggested_scoops).toBe(16);
    expect(chocRec.suggested_packets).toBe(2);

    // Add 3 more completed orders (total = 5) -> recommendationsPreliminary becomes false
    for (let i = 0; i < 3; i++) {
      await request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          terminalId: 'T-REC',
          items: [{ productId: mangoId, hasToppings: false, quantity: 1 }],
          paymentMethod: 'CASH',
          amountTendered: 200,
        });
    }

    const repFull = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repFull.status).toBe(200);
    expect(repFull.body.recommendationsPreliminary).toBe(false);
  });
});
