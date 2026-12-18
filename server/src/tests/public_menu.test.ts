import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { DbPool, getDb, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Public Website Menu API (/api/public/menu)', () => {
  let tmpDir: string;
  let db: DbPool;
  let app: ReturnType<typeof createApp>;
  let inactiveProductId: string;
  let inactiveFlavourId: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-public-menu-'));
    process.env.USE_EMBEDDED_PG = 'true';
    process.env.USE_EMBEDDED_SQLITE = 'false';
    process.env.HYBRID_LOCAL_MODE = 'false';
    process.env.PGLITE_DATA_DIR = path.join(tmpDir, 'pgdata');
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test-public-menu-jwt-secret-that-is-at-least-64-characters-long-123';

    db = await createEmbeddedPglitePool(path.join(tmpDir, 'pgdata'));
    setDb(db);
    await seedDatabase();
    app = createApp();

    const catRes = await getDb().query<{ id: string }>('SELECT id FROM categories LIMIT 1');
    const catId = catRes.rows[0].id;

    inactiveProductId = crypto.randomUUID();
    await getDb().query(
      `INSERT INTO products (id, category_id, name, base_price, last_purchase_cost, stock_units, low_stock_threshold, is_active)
       VALUES ($1, $2, 'Archived Secret Scoop', 250, 99, 42, 5, FALSE)`,
      [inactiveProductId, catId]
    );

    inactiveFlavourId = crypto.randomUUID();
    await getDb().query(
      `INSERT INTO flavours (id, name, stock_units, is_active)
       VALUES ($1, 'Discontinued Flavour', 10, FALSE)`,
      [inactiveFlavourId]
    );
  }, 120_000);

  afterAll(async () => {
    await db?.end?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns active categories, active flavours, and active products without auth while excluding inactive items and internal fields', async () => {
    const res = await request(app).get('/api/public/menu');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('public');

    expect(Array.isArray(res.body.categories)).toBe(true);
    expect(Array.isArray(res.body.flavours)).toBe(true);
    expect(Array.isArray(res.body.products)).toBe(true);
    expect(res.body.products.length).toBeGreaterThan(0);

    // Inactive product and inactive flavour must not be returned
    expect(res.body.products.some((p: any) => p.id === inactiveProductId)).toBe(false);
    expect(res.body.flavours.some((f: any) => f.id === inactiveFlavourId)).toBe(false);

    // Strictly allowlisted product fields — zero wholesale cost, exact stock, or operational fields
    const forbiddenProductKeys = [
      'last_purchase_cost',
      'purchase_cost',
      'recipe_cost_per_serving',
      'stock_units',
      'low_stock_threshold',
      'purchase_unit',
      'consumption_unit',
      'scoops_per_packet',
      'is_active',
    ];
    for (const p of res.body.products) {
      for (const k of forbiddenProductKeys) {
        expect(p[k]).toBeUndefined();
      }
      expect(typeof p.id).toBe('string');
      expect(typeof p.name).toBe('string');
      expect(typeof p.base_price).toBe('number');
      expect(typeof p.in_stock).toBe('boolean');
    }

    // No operational POS data leaked at top level
    expect(res.body.users).toBeUndefined();
    expect(res.body.sales).toBeUndefined();
    expect(res.body.suppliers).toBeUndefined();
    expect(res.body.ingredients).toBeUndefined();
    expect(res.body.settings).toBeUndefined();
  });

  it('keeps operational POS endpoints (/api/catalog, /api/users, /api/sync/snapshot) protected from unauthenticated access', async () => {
    const catRes = await request(app).get('/api/catalog');
    expect(catRes.status).toBe(401);

    const usrRes = await request(app).get('/api/users');
    expect(usrRes.status).toBe(401);

    const snapRes = await request(app).get('/api/sync/snapshot');
    expect(snapRes.status).toBe(401);
  });

  it('rejects mutations on /api/public/menu', async () => {
    const postRes = await request(app).post('/api/public/menu').send({ name: 'Hack' });
    expect(postRes.status).toBe(404);
  });

  it('sanitizes unsafe or malformed image_url values (javascript: and malicious SVG) to null while preserving valid data URI images', async () => {
    const catRes = await getDb().query<{ id: string }>('SELECT id FROM categories LIMIT 1');
    const catId = catRes.rows[0].id;

    const jsUrlId = crypto.randomUUID();
    const evilSvgId = crypto.randomUUID();
    const validPngId = crypto.randomUUID();

    const evilSvgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8').toString('base64');
    const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    await getDb().query(
      `INSERT INTO products (id, category_id, name, image_url, base_price, stock_units, is_active)
       VALUES
         ($1, $4, 'Unsafe JS Image Product', 'javascript:alert(1)', 150, 10, TRUE),
         ($2, $4, 'Unsafe SVG Script Product', $5, 160, 10, TRUE),
         ($3, $4, 'Valid PNG Data URI Product', $6, 170, 10, TRUE)`,
      [
        jsUrlId,
        evilSvgId,
        validPngId,
        catId,
        `data:image/svg+xml;base64,${evilSvgB64}`,
        validPng,
      ]
    );

    const res = await request(app).get('/api/public/menu');
    expect(res.status).toBe(200);

    const jsProd = res.body.products.find((p: any) => p.id === jsUrlId);
    const svgProd = res.body.products.find((p: any) => p.id === evilSvgId);
    const pngProd = res.body.products.find((p: any) => p.id === validPngId);

    expect(jsProd).toBeDefined();
    expect(jsProd.image_url).toBeNull();

    expect(svgProd).toBeDefined();
    expect(svgProd.image_url).toBeNull();

    expect(pngProd).toBeDefined();
    expect(pngProd.image_url).toMatch(
      new RegExp(`^/api/public/products/${validPngId}/image\\?v=[a-f0-9]{12}$`)
    );
    expect(JSON.stringify(res.body)).not.toContain('data:image/');

    // Fetch the versioned binary image endpoint
    const imgRes = await request(app).get(pngProd.image_url);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers['content-type']).toMatch(/^image\/png/);
    expect(imgRes.headers['x-content-type-options']).toBe('nosniff');
    expect(imgRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(imgRes.headers['etag']).toBeDefined();
    expect(Buffer.isBuffer(imgRes.body)).toBe(true);
    expect(imgRes.body.equals(Buffer.from(validPng.split(',')[1], 'base64'))).toBe(true);

    // Unversioned or mismatched version query uses short cache TTL instead of immutable
    const unversionedRes = await request(app).get(`/api/public/products/${validPngId}/image`);
    expect(unversionedRes.status).toBe(200);
    expect(unversionedRes.headers['cache-control']).toBe('public, max-age=300');

    const mismatchedRes = await request(app).get(`/api/public/products/${validPngId}/image?v=stalehash000`);
    expect(mismatchedRes.status).toBe(200);
    expect(mismatchedRes.headers['cache-control']).toBe('public, max-age=300');

    // Invalid UUID, unknown product ID, and product with no valid embedded image return 404
    const badIdRes = await request(app).get('/api/public/products/not-a-uuid/image');
    expect(badIdRes.status).toBe(404);

    const missingIdRes = await request(app).get(`/api/public/products/${crypto.randomUUID()}/image`);
    expect(missingIdRes.status).toBe(404);

    const noImgRes = await request(app).get(`/api/public/products/${jsUrlId}/image`);
    expect(noImgRes.status).toBe(404);
  });

  it('enforces 120 req/60s rate limit and returns HTTP 429 on the 121st request from the same IP', async () => {
    const clientIp = '198.51.100.42';
    for (let i = 1; i <= 120; i++) {
      const res = await request(app).get('/api/public/menu').set('X-Forwarded-For', clientIp);
      expect(res.status).toBe(200);
    }
    const blockedRes = await request(app).get('/api/public/menu').set('X-Forwarded-For', clientIp);
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.headers['retry-after']).toBeDefined();
  });
});
