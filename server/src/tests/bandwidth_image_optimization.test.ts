import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { runMigrations } from '../db/migrate.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { DbPool, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { applySnapshotToLocalDb, resolveProductImagesForSnapshot } from '../services/hybridSyncService.js';
import { computeImageVersionHash } from '../utils/imageValidation.js';

// Valid 1x1 PNG padded with harmless trailing bytes to simulate a real product image (~64 KB)
const VALID_PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);
const LARGE_PNG_BYTES = Buffer.concat([VALID_PNG_HEADER, Buffer.alloc(48 * 1024, 0x41)]);
const LARGE_PNG_DATA_URI = `data:image/png;base64,${LARGE_PNG_BYTES.toString('base64')}`;
const LARGE_PNG_HASH = computeImageVersionHash(LARGE_PNG_DATA_URI);

describe('Bandwidth & Offline Image Optimization', () => {
  let pgDb: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let categoryId = '';
  let testProductId = '';
  const tempDirs: string[] = [];

  beforeAll(async () => {
    const pgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-bw-pg-'));
    tempDirs.push(pgTmp);
    process.env.USE_EMBEDDED_PG = 'true';
    process.env.USE_EMBEDDED_SQLITE = 'false';
    process.env.HYBRID_LOCAL_MODE = 'false';
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test-bandwidth-jwt-secret-that-is-at-least-64-characters-long-12345';

    pgDb = await createEmbeddedPglitePool(path.join(pgTmp, 'pgdata'));
    setDb(pgDb);
    await seedDatabase();
    app = createApp();

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: process.env.SEED_ADMIN_PASSWORD || 'KilifiAdmin@2026!' });
    expect(loginRes.status).toBe(200);
    adminToken = loginRes.body.token;

    const catRes = await pgDb.query<{ id: string }>('SELECT id FROM categories LIMIT 1');
    categoryId = catRes.rows[0].id;

    const prodRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: categoryId,
        name: 'Bandwidth Test Sundae',
        image_url: LARGE_PNG_DATA_URI,
        base_price: 350,
        stock_units: 25,
        is_active: true,
      });
    expect(prodRes.status).toBe(201);
    testProductId = prodRes.body.product.id;
  });

  afterAll(async () => {
    await pgDb.close();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('GET /api/catalog returns versioned image URLs instead of base64 and supports 304 Not Modified', async () => {
    const res1 = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res1.status).toBe(200);
    expect(res1.headers.etag).toBeTruthy();

    const product = res1.body.products.find((p: any) => p.id === testProductId);
    expect(product).toBeTruthy();
    expect(product.image_url).toBe(`/api/public/products/${testProductId}/image?v=${LARGE_PNG_HASH}`);
    expect(JSON.stringify(res1.body).length).toBeLessThan(LARGE_PNG_DATA_URI.length);

    const res304 = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('If-None-Match', res1.headers.etag);
    expect(res304.status).toBe(304);
    expect(res304.text).toBe('');

    // Updating product price changes the ETag
    const patchPrice = await request(app)
      .patch(`/api/catalog/products/${testProductId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ base_price: 375 });
    expect(patchPrice.status).toBe(200);

    const res2 = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('If-None-Match', res1.headers.etag);
    expect(res2.status).toBe(200);
    expect(res2.headers.etag).not.toBe(res1.headers.etag);
  });

  it('PATCH /api/catalog/products/:id preserves stored data URI when versioned URL is sent', async () => {
    const patchRes = await request(app)
      .patch(`/api/catalog/products/${testProductId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Bandwidth Test Sundae Updated',
        image_url: `/api/public/products/${testProductId}/image?v=${LARGE_PNG_HASH}`,
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.product.image_url).toBe(`/api/public/products/${testProductId}/image?v=${LARGE_PNG_HASH}`);

    const dbRow = await pgDb.query<{ image_url: string }>('SELECT image_url FROM products WHERE id = $1', [testProductId]);
    expect(dbRow.rows[0].image_url).toBe(LARGE_PNG_DATA_URI);

    const imgRes = await request(app).get(`/api/public/products/${testProductId}/image?v=${LARGE_PNG_HASH}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers['x-content-type-options']).toBe('nosniff');
    expect(imgRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(Buffer.compare(imgRes.body, LARGE_PNG_BYTES)).toBe(0);
  });

  it('GET /api/sync/snapshot supports imageMode=url, catalogHash conditional sync, and legacy compatibility', async () => {
    // Legacy client (no imageMode=url) still receives raw data URI
    const legacyRes = await request(app)
      .get('/api/sync/snapshot')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(legacyRes.status).toBe(200);
    const legacyProd = legacyRes.body.products.find((p: any) => p.id === testProductId);
    expect(legacyProd.image_url).toBe(LARGE_PNG_DATA_URI);

    // Updated client (imageMode=url) receives versioned URL and catalogHash
    const optRes1 = await request(app)
      .get('/api/sync/snapshot?imageMode=url')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(optRes1.status).toBe(200);
    expect(optRes1.body.catalogUnchanged).toBe(false);
    expect(typeof optRes1.body.catalogHash).toBe('string');
    const optProd = optRes1.body.products.find((p: any) => p.id === testProductId);
    expect(optProd.image_url).toBe(`/api/public/products/${testProductId}/image?v=${LARGE_PNG_HASH}`);
    expect(JSON.stringify(optRes1.body).length).toBeLessThan(JSON.stringify(legacyRes.body).length);

    // Subsequent sync with matching catalogHash skips catalog arrays
    const optRes2 = await request(app)
      .get(`/api/sync/snapshot?imageMode=url&catalogHash=${optRes1.body.catalogHash}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(optRes2.status).toBe(200);
    expect(optRes2.body.catalogUnchanged).toBe(true);
    expect(optRes2.body.products).toEqual([]);
    expect(optRes2.body.categories).toEqual([]);
    expect(optRes2.body.flavours).toEqual([]);
  });

  it('Desktop SQLite sync downloads product images only when hash changes and preserves offline availability', async () => {
    // Capture snapshot from PGlite before switching active DB to isolated SQLite
    const snapRes = await request(app)
      .get('/api/sync/snapshot?imageMode=url')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(snapRes.status).toBe(200);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-img-opt-'));
    tempDirs.push(tmpDir);
    const sqliteDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'desktop.sqlite'));
    setDb(sqliteDb);
    await runMigrations(sqliteDb);

    try {

    let imageFetchCalls = 0;
    const mockFetch = async (_url: string) => {
      imageFetchCalls += 1;
      return new Response(LARGE_PNG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    };

    // 1. Initial sync fetches the image once and stores data URI locally in SQLite
    const snap1 = structuredClone(snapRes.body);
    const res1 = await resolveProductImagesForSnapshot(snap1, 'https://central.example', mockFetch);
    expect(res1.fetchedCount).toBe(1);
    expect(imageFetchCalls).toBe(1);
    await applySnapshotToLocalDb(snap1);

    const stored1 = await sqliteDb.query<{ image_url: string }>('SELECT image_url FROM products WHERE id = $1', [
      testProductId,
    ]);
    expect(stored1.rows[0].image_url).toBe(LARGE_PNG_DATA_URI);

    // 2. Second sync with same version hash reuses local SQLite data URI without downloading
    const snap2 = structuredClone(snapRes.body);
    const res2 = await resolveProductImagesForSnapshot(snap2, 'https://central.example', mockFetch);
    expect(res2.fetchedCount).toBe(0);
    expect(res2.reusedCount).toBe(1);
    expect(imageFetchCalls).toBe(1);
    await applySnapshotToLocalDb(snap2);

    // 3. Unchanged catalog snapshot preserves offline SQLite data URI
    await applySnapshotToLocalDb({
      catalogUnchanged: true,
      categories: [],
      flavours: [],
      products: [],
      suppliers: [],
      settings: [],
    });
    const storedAfterUnchanged = await sqliteDb.query<{ image_url: string }>(
      'SELECT image_url FROM products WHERE id = $1',
      [testProductId]
    );
    expect(storedAfterUnchanged.rows[0].image_url).toBe(LARGE_PNG_DATA_URI);

    // 4. If image fetch fails on a later sync, existing offline data URI is preserved
    const snap4 = structuredClone(snapRes.body);
    const targetProd = snap4.products.find((p: any) => p.id === testProductId);
    targetProd.image_url = `/api/public/products/${testProductId}/image?v=deadbeef1234`;
    const failingFetch = async () => {
      throw new Error('offline');
    };
    await resolveProductImagesForSnapshot(snap4, 'https://central.example', failingFetch);
    await applySnapshotToLocalDb(snap4);
    const storedAfterFail = await sqliteDb.query<{ image_url: string }>(
      'SELECT image_url FROM products WHERE id = $1',
      [testProductId]
    );
    expect(storedAfterFail.rows[0].image_url).toBe(LARGE_PNG_DATA_URI);

    // 5. Changing a product image updates the cached desktop image
    const NEW_PNG_BYTES = Buffer.concat([VALID_PNG_HEADER, Buffer.alloc(16 * 1024, 0x42)]);
    const NEW_PNG_DATA_URI = `data:image/png;base64,${NEW_PNG_BYTES.toString('base64')}`;
    const NEW_PNG_HASH = computeImageVersionHash(NEW_PNG_DATA_URI);
    const snap5 = structuredClone(snapRes.body);
    const updatedProd = snap5.products.find((p: any) => p.id === testProductId);
    updatedProd.image_url = `/api/public/products/${testProductId}/image?v=${NEW_PNG_HASH}`;
    const updatedFetch = async (_url: string) => {
      imageFetchCalls += 1;
      return new Response(NEW_PNG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    };
    const res5 = await resolveProductImagesForSnapshot(snap5, 'https://central.example', updatedFetch);
    expect(res5.fetchedCount).toBe(1);
    expect(imageFetchCalls).toBe(2);
    await applySnapshotToLocalDb(snap5);
    const storedAfterUpdate = await sqliteDb.query<{ image_url: string }>(
      'SELECT image_url FROM products WHERE id = $1',
      [testProductId]
    );
    expect(storedAfterUpdate.rows[0].image_url).toBe(NEW_PNG_DATA_URI);
    } finally {
      await sqliteDb.close();
      setDb(pgDb);
    }
  });
});
