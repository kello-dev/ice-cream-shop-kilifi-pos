import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Menu Image Editing & Bottled Water Products', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    const loginRes = await request(app).post('/api/auth/login').send({
      username: env.seedAdminUsername,
      password: env.seedAdminPassword,
    });
    adminToken = loginRes.body.token;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('replaces product image, preserves image when editing other fields, and rejects invalid image payloads', async () => {
    const catBefore = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const target = catBefore.body.products.find((p: any) => p.name === 'Vanilla');
    const other = catBefore.body.products.find((p: any) => p.name === 'Chocolate');
    expect(target).toBeTruthy();
    expect(other).toBeTruthy();
    const otherOrigImg = other.image_url;

    // Reject invalid non-image data URI
    const badRes = await request(app)
      .patch(`/api/catalog/products/${target.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ image_url: 'data:text/plain;base64,SGVsbG8=' });
    expect(badRes.status).toBe(400);

    // Replace image with valid PNG base64 -> catalog returns versioned image URL serving the exact PNG bytes
    const replacementDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const expectedPngBytes = Buffer.from(replacementDataUrl.split(',')[1], 'base64');
    const okRes = await request(app)
      .patch(`/api/catalog/products/${target.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ image_url: replacementDataUrl });
    expect(okRes.status).toBe(200);
    expect(okRes.body.product.image_url).toMatch(
      new RegExp(`^/api/public/products/${target.id}/image\\?v=[a-f0-9]+$`)
    );

    const imgRes = await request(app).get(okRes.body.product.image_url);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers['content-type']).toContain('image/png');
    expect(Buffer.compare(imgRes.body, expectedPngBytes)).toBe(0);

    // Edit another product without passing image_url -> original image preserved
    const metaOnly = await request(app)
      .patch(`/api/catalog/products/${other.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ base_price: Number(other.base_price) });
    expect(metaOnly.status).toBe(200);
    expect(metaOnly.body.product.image_url).toBe(otherOrigImg);

    const catAfter = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const reloadedTarget = catAfter.body.products.find((p: any) => p.id === target.id);
    expect(reloadedTarget.image_url).toBe(okRes.body.product.image_url);
  });

  it('provides non-flavoured Water 500ml (KSh 50) and Water 1.5L (KSh 100) with bottle-based stock and sales', async () => {
    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);

    const water500 = catRes.body.products.find((p: any) => p.name === 'Water 500ml');
    const water1500 = catRes.body.products.find((p: any) => p.name === 'Water 1.5L');

    expect(water500).toBeTruthy();
    expect(water500.base_price).toBe(50);
    expect(water500.description).toBe('500 ml');
    expect(water500.flavour_id).toBeNull();
    expect(water500.requires_flavour).toBe(false);
    expect(water500.purchase_unit).toBe('Bottle');
    expect(water500.consumption_unit).toBe('Bottle');
    expect(water500.scoops_per_packet).toBe(1);

    expect(water1500).toBeTruthy();
    expect(water1500.base_price).toBe(100);
    expect(water1500.description).toBe('1.5 litres');
    expect(water1500.flavour_id).toBeNull();
    expect(water1500.requires_flavour).toBe(false);
    expect(water1500.purchase_unit).toBe('Bottle');
    expect(water1500.consumption_unit).toBe('Bottle');
    expect(water1500.scoops_per_packet).toBe(1);

    // Confirm no fake 500ml / 1.5L flavours exist
    const fakeFlavours = catRes.body.flavours.filter((f: any) =>
      /500ml|1\.5L|water/i.test(f.name)
    );
    expect(fakeFlavours).toHaveLength(0);

    const vanillaBefore = catRes.body.flavours.find((f: any) => f.name === 'Vanilla').stock_units;
    const initial500 = water500.stock_units;
    const initial1500 = water1500.stock_units;

    // Purchase 10 bottles of Water 500ml (1:1 bottle stock, no scoop conversion)
    const purRes = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500.id,
        packetsPurchased: 10,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 250,
      });
    expect(purRes.status).toBe(201);
    expect(purRes.body.purchase.total_scoops_received).toBe(10);

    // Sell 3x Water 500ml (150) + 2x Water 1.5L (200) = KSh 350
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        items: [
          { productId: water500.id, quantity: 3 },
          { productId: water1500.id, quantity: 2 },
        ],
        paymentMethod: 'CASH',
        amountTendered: 500,
      });
    expect(saleRes.status).toBe(201);
    expect(Number(saleRes.body.sale.total_amount)).toBe(350);
    expect(saleRes.body.items).toHaveLength(2);
    expect(saleRes.body.items[0].flavour_id).toBeNull();
    expect(saleRes.body.items[1].flavour_id).toBeNull();

    const afterCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(afterCat.body.products.find((p: any) => p.id === water500.id).stock_units).toBe(
      initial500 + 10 - 3
    );
    expect(afterCat.body.products.find((p: any) => p.id === water1500.id).stock_units).toBe(
      initial1500 - 2
    );
    // Ice cream flavour stock untouched
    expect(afterCat.body.flavours.find((f: any) => f.name === 'Vanilla').stock_units).toBe(
      vanillaBefore
    );

    // Reports reflect water sales
    const repRes = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repRes.status).toBe(200);
    expect(Number(repRes.body.summary.gross_revenue)).toBeGreaterThanOrEqual(350);
  });
});
