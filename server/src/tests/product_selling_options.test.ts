import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { DbPool, setDb } from '../db/pool.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { runMigrations } from '../db/migrate.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';
import { runHybridSync, saveHybridDeviceConfig } from '../services/hybridSyncService.js';
import { signOfflineStaffAuthToken } from '../utils/offlineStaffAuth.js';

describe('Dynamic Product Selling Options (Plain & With Toppings)', () => {
  let tmpDir: string;
  let centralDb: DbPool;
  let localDb: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let adminId: string;
  let nonToppingsCatId: string;
  let milkshakeId: string;
  let deviceId: string;
  let deviceToken: string;

  beforeAll(async () => {
    env.jwtSecret = 'test_jwt_secret_for_product_options_32chars';
    env.hybridMode = false;

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilifi-prod-opts-'));
    centralDb = await createEmbeddedPglitePool(path.join(tmpDir, 'central-pg'));
    setDb(centralDb);
    await runMigrations(centralDb);
    await seedDatabase(centralDb);

    app = createApp();

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: env.seedAdminUsername, password: env.seedAdminPassword });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.token;
    adminId = adminLogin.body.user.id;

    // Pick a category where has_toppings_option is FALSE (e.g. Milkshakes) to prove no category hardcoding
    const catRes = await centralDb.query<{ id: string }>(
      `SELECT id FROM categories WHERE has_toppings_option = FALSE LIMIT 1`
    );
    nonToppingsCatId = catRes.rows[0].id;

    const msRes = await centralDb.query<{ id: string }>(
      `SELECT id FROM products WHERE name ILIKE '%Milkshake%' LIMIT 1`
    );
    milkshakeId = msRes.rows[0].id;
    await centralDb.query(`UPDATE products SET stock_units = 200 WHERE id = $1`, [milkshakeId]);

    deviceId = uuidv4();
    deviceToken = 'prod_opts_device_token_1234567890';
    const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
    await centralDb.query(
      `INSERT INTO pos_devices (id, device_name, terminal_code, device_token_hash, enrolled_by, is_active)
       VALUES ($1, 'COUNTER-1', 'COUNTER-1', $2, $3, TRUE)`,
      [deviceId, tokenHash, adminId]
    );
    await centralDb.query(
      `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at)
       VALUES ($1, $2, 'test_verifier', $3)`,
      [deviceId, adminId, new Date(Date.now() + 86_400_000).toISOString()]
    );

    localDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'local.sqlite'));
    await runMigrations(localDb);
    setDb(localDb);
    await saveHybridDeviceConfig({
      deviceId,
      deviceName: 'COUNTER-1',
      terminalCode: 'COUNTER-1',
      deviceToken,
      remoteServerUrl: 'https://central.kilifi.test',
      enrolledAt: new Date().toISOString(),
      lastSyncedAt: null,
      lastError: null,
      revoked: false,
    });
    setDb(centralDb);
  }, 120_000);

  afterAll(async () => {
    if (centralDb) await centralDb.close();
    if (localDb) await localDb.close();
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock
    }
  });

  it('supports Plain+Toppings, Plain-only, Toppings-only, complete prices, receipts, and reports without category hardcoding', async () => {
    // Validation: rejecting both disabled or missing toppings price when enabled
    const badBothOff = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: nonToppingsCatId,
        name: 'Invalid Both Off',
        base_price: 100,
        plain_enabled: false,
        toppings_enabled: false,
      });
    expect(badBothOff.status).toBe(400);

    const badNoPrice = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: nonToppingsCatId,
        name: 'Invalid No Toppings Price',
        base_price: 100,
        plain_enabled: true,
        toppings_enabled: true,
        toppings_price: null,
      });
    expect(badNoPrice.status).toBe(400);

    // 1. Both Plain (150) & With Toppings (250) under a category with has_toppings_option=FALSE
    const bothRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: nonToppingsCatId,
        name: 'Vanilla Swirl Test',
        base_price: 150,
        toppings_price: 250,
        plain_enabled: true,
        toppings_enabled: true,
        stock_units: 100,
      });
    expect(bothRes.status).toBe(201);
    expect(bothRes.body.product.plain_enabled).toBe(true);
    expect(bothRes.body.product.toppings_enabled).toBe(true);
    const bothId = bothRes.body.product.id;

    // 2. Plain only
    const plainOnlyRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: nonToppingsCatId,
        name: 'Plain Only Test',
        base_price: 180,
        plain_enabled: true,
        toppings_enabled: false,
        stock_units: 100,
      });
    expect(plainOnlyRes.status).toBe(201);
    const plainOnlyId = plainOnlyRes.body.product.id;

    // 3. With Toppings only
    const toppingsOnlyRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: nonToppingsCatId,
        name: 'Toppings Only Test',
        base_price: 0,
        toppings_price: 320,
        plain_enabled: false,
        toppings_enabled: true,
        stock_units: 100,
      });
    expect(toppingsOnlyRes.status).toBe(201);
    expect(toppingsOnlyRes.body.product.plain_enabled).toBe(false);
    expect(toppingsOnlyRes.body.product.toppings_enabled).toBe(true);
    const toppingsOnlyId = toppingsOnlyRes.body.product.id;

    // Sell Plain (150), With Toppings (250 — complete price, NOT 400), Plain-only (180), Toppings-only (320), and existing Milkshake
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WEB-POS-1',
        items: [
          { productId: bothId, hasToppings: false, quantity: 1 },
          { productId: bothId, hasToppings: true, quantity: 1 },
          { productId: plainOnlyId, hasToppings: false, quantity: 1 },
          { productId: toppingsOnlyId, hasToppings: false, quantity: 1 }, // auto-resolves to With Toppings (320)
          { productId: milkshakeId, hasToppings: false, quantity: 1 },
        ],
        payments: [{ method: 'CASH', amount: 150 + 250 + 180 + 320 + 450 }],
      });
    expect(saleRes.status).toBe(201);
    expect(Number(saleRes.body.sale.total_amount)).toBe(150 + 250 + 180 + 320 + 450);

    const items = saleRes.body.items;
    const bothPlainItem = items.find((i: any) => i.product_id === bothId && !i.has_toppings);
    const bothTopItem = items.find((i: any) => i.product_id === bothId && i.has_toppings);
    const topOnlyItem = items.find((i: any) => i.product_id === toppingsOnlyId);
    expect(Number(bothPlainItem.unit_price)).toBe(150);
    expect(Number(bothTopItem.unit_price)).toBe(250);
    expect(topOnlyItem.has_toppings).toBe(true);
    expect(Number(topOnlyItem.unit_price)).toBe(320);

    // Reports preserve Plain vs With Toppings breakdown
    const repRes = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repRes.status).toBe(200);
    const variants = repRes.body.plainVsToppings.map((v: any) => v.variant);
    expect(variants).toContain('Plain');
    expect(variants).toContain('With Toppings');
  });

  it('syncs product options to SQLite, supports offline sale with With Toppings complete price, and syncs back cleanly', async () => {
    setDb(centralDb);
    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const vanillaTest = catRes.body.products.find((p: any) => p.name === 'Vanilla Swirl Test');
    expect(vanillaTest).toBeDefined();
    expect(vanillaTest.plain_enabled).toBe(true);
    expect(vanillaTest.toppings_enabled).toBe(true);

    const centralFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const parsed = new URL(urlStr);
      const reqHeaders: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          reqHeaders[k] = v;
        });
      }
      const method = (init?.method || 'GET').toUpperCase();
      setDb(centralDb);
      try {
        let reqBuilder = (request(app) as any)[method.toLowerCase()](`${parsed.pathname}${parsed.search}`);
        for (const [k, v] of Object.entries(reqHeaders)) {
          reqBuilder = reqBuilder.set(k, v);
        }
        if (init?.body) {
          reqBuilder = reqBuilder.send(typeof init.body === 'string' ? JSON.parse(init.body) : init.body);
        }
        const res = await reqBuilder;
        return new Response(JSON.stringify(res.body), {
          status: res.status,
          headers: { 'content-type': 'application/json' },
        });
      } finally {
        setDb(localDb);
      }
    }) as typeof fetch;

    setDb(localDb);
    const pullRes = await runHybridSync(centralFetch, adminToken);
    expect(pullRes.status).toBe('OK');

    const localProd = await localDb.query<{ plain_enabled: number; toppings_enabled: number; toppings_price: number }>(
      `SELECT plain_enabled, toppings_enabled, toppings_price FROM products WHERE id = $1`,
      [vanillaTest.id]
    );
    expect(Boolean(localProd.rows[0].plain_enabled)).toBe(true);
    expect(Boolean(localProd.rows[0].toppings_enabled)).toBe(true);
    expect(Number(localProd.rows[0].toppings_price)).toBe(250);

    // Offline sale on SQLite selecting With Toppings (250)
    const prevHybridLocal = process.env.HYBRID_LOCAL_MODE;
    process.env.HYBRID_LOCAL_MODE = 'true';
    const localApp = createApp();
    let offlineClientTxId = '';
    try {
      const offSale = await request(localApp)
        .post('/api/sales')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          clientTxId: uuidv4(),
          terminalId: 'COUNTER-1',
          items: [{ productId: vanillaTest.id, hasToppings: true, quantity: 1 }],
          payments: [{ method: 'CASH', amount: 250 }],
        });
      expect(offSale.status).toBe(201);
      expect(Number(offSale.body.sale.total_amount)).toBe(250);
      expect(Boolean(offSale.body.items[0].has_toppings)).toBe(true);
      offlineClientTxId = offSale.body.sale.client_tx_id;
    } finally {
      process.env.HYBRID_LOCAL_MODE = prevHybridLocal;
    }

    const staffToken = signOfflineStaffAuthToken({
      userId: adminId,
      deviceId,
      role: 'ADMIN',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const ob = await localDb.query<{ payload_json: string }>(
      `SELECT payload_json FROM sync_outbox WHERE client_tx_id = $1`,
      [offlineClientTxId]
    );
    const rawPayload =
      typeof ob.rows[0].payload_json === 'string'
        ? JSON.parse(ob.rows[0].payload_json)
        : ob.rows[0].payload_json;
    const payload = { ...rawPayload, staffOfflineAuthToken: staffToken };
    await localDb.query(`UPDATE sync_outbox SET payload_json = $2 WHERE client_tx_id = $1`, [
      offlineClientTxId,
      JSON.stringify(payload),
    ]);

    const pushRes = await runHybridSync(centralFetch, adminToken);
    expect(pushRes.pushedCount).toBeGreaterThanOrEqual(1);

    setDb(centralDb);
    const centralOffSale = await centralDb.query(
      `SELECT s.total_amount, si.has_toppings, si.unit_price
       FROM sales s JOIN sale_items si ON si.sale_id = s.id
       WHERE s.client_tx_id = $1`,
      [offlineClientTxId]
    );
    expect(Number(centralOffSale.rows[0].total_amount)).toBe(250);
    expect(centralOffSale.rows[0].has_toppings).toBe(true);
    expect(Number(centralOffSale.rows[0].unit_price)).toBe(250);
  });
});
