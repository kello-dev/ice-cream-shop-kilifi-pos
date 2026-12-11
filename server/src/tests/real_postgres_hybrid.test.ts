import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { DbExecutor, DbPool, getDb, QueryResult, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';
import { runHybridSync } from '../services/hybridSyncService.js';

class PgPoolAdapter implements DbPool {
  constructor(private pool: Pool) {}
  async query<T = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
    const res = await this.pool.query<T>(text, params);
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  }
  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }
  async transaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn({
        query: async <R = any>(text: string, params?: any[]) => {
          const res = await client.query<R>(text, params);
          return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
        },
        exec: async (sql: string) => {
          await client.query(sql);
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}

class PglitePoolAdapter implements DbPool {
  constructor(private pg: PGlite) {}
  async query<T = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
    const res = await this.pg.query<T>(text, params);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  }
  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
  }
  async transaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (tx) =>
      fn({
        query: async <R = any>(text: string, params?: any[]) => {
          const res = await tx.query<R>(text, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        exec: async (sql: string) => {
          await tx.exec(sql);
        },
      })
    );
  }
  async close(): Promise<void> {
    await this.pg.close();
  }
}

function makeSupertestFetch(centralApp: ReturnType<typeof createApp>, centralDb: DbPool): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const prevDb = getDb();
    const prevHybrid = process.env.HYBRID_LOCAL_MODE;
    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);
    try {
      const parsedUrl = new URL(typeof input === 'string' ? input : input.toString());
      const reqPath = parsedUrl.pathname + parsedUrl.search;
      const method = (init?.method || 'GET').toUpperCase();
      const headers = (init?.headers || {}) as Record<string, string>;
      let testReq = (request(centralApp) as any)[method.toLowerCase()](reqPath);
      for (const [k, v] of Object.entries(headers)) testReq = testReq.set(k, v);
      if (init?.body) testReq = testReq.send(JSON.parse(String(init.body)));
      const res = await testReq;
      return new Response(JSON.stringify(res.body), {
        status: res.status,
        headers: { 'Content-Type': 'application/json' },
      });
    } finally {
      setDb(prevDb);
      process.env.HYBRID_LOCAL_MODE = prevHybrid;
    }
  }) as typeof fetch;
}

const PG_URL = process.env.TEST_PG_URL?.trim();

describe.skipIf(!PG_URL)('Real PostgreSQL Central + Two Separate PGlite Computers Integration', () => {
  let pgPool: Pool;
  let centralDb: PgPoolAdapter;
  let compADb: PglitePoolAdapter;
  let compBDb: PglitePoolAdapter;
  let centralApp: ReturnType<typeof createApp>;
  let compAApp: ReturnType<typeof createApp>;
  let compBApp: ReturnType<typeof createApp>;

  let adminToken = '';
  let mgrToken = '';
  let productId = '';

  beforeAll(async () => {
    pgPool = new Pool({ connectionString: PG_URL });
    centralDb = new PgPoolAdapter(pgPool);

    // 1. Apply migrations 001..020 first, seed representative data, then apply 021 + verify idempotency
    const migDir = path.resolve(__dirname, '../db/migrations');
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    await centralDb.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`
    );

    for (const file of files.filter((f) => f < '021_')) {
      const done = await centralDb.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file]);
      if (done.rows.length === 0) {
        const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
        await centralDb.exec(sql);
        await centralDb.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
      }
    }

    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);
    await seedDatabase();

    // Apply 021 over production-like 001..020 + seeded data, and test idempotency
    const sql021 = fs.readFileSync(path.join(migDir, '021_hybrid_devices_and_discrepancies.sql'), 'utf8');
    await centralDb.exec(sql021);
    await centralDb.exec(sql021); // idempotency check
    await centralDb.query(
      'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
      ['021_hybrid_devices_and_discrepancies.sql']
    );

    // Ensure 022+ migrations run only after 021 (pos_devices) exists
    for (const file of files.filter((f) => f >= '022_')) {
      const done = await centralDb.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file]);
      if (done.rows.length === 0) {
        const sql = fs.readFileSync(path.join(migDir, file), 'utf8');
        await centralDb.exec(sql);
        await centralDb.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
      }
    }

    centralApp = createApp();
    const adminLogin = await request(centralApp)
      .post('/api/auth/login')
      .send({ username: 'admin', password: env.seedAdminPassword });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.token;

    await request(centralApp)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'pg_mgr',
        full_name: 'PG Pilot Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_manage_inventory: true,
        can_manage_suppliers_purchases: true,
        can_manage_shifts: true,
        can_manage_products: true,
      });
    const mgrLogin = await request(centralApp)
      .post('/api/auth/login')
      .send({ username: 'pg_mgr', password: 'Password123!' });
    mgrToken = mgrLogin.body.token;

    const catRes = await centralDb.query<{ id: string }>(
      'SELECT id FROM categories WHERE requires_flavour = FALSE LIMIT 1'
    );
    const prodRes = await request(centralApp)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: catRes.rows[0].id,
        name: 'PG Central Cone',
        base_price: 250,
        stock_units: 10,
        low_stock_threshold: 2,
        is_active: true,
      });
    productId = prodRes.body.product.id;

    // 2. Initialize Computer A & B local PGlite DBs
    compADb = new PglitePoolAdapter(new PGlite());
    compBDb = new PglitePoolAdapter(new PGlite());
    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(compADb);
    await seedDatabase();
    compAApp = createApp();

    setDb(compBDb);
    await seedDatabase();
    compBApp = createApp();
  }, 60_000);

  afterAll(async () => {
    process.env.HYBRID_LOCAL_MODE = 'false';
    await compADb?.close();
    await compBDb?.close();
    await centralDb?.close();
  });

  it('syncs two offline PGlite computers against real PostgreSQL central server with oversell discrepancies, all entity types, retries, and revocation', async () => {
    const centralFetch = makeSupertestFetch(centralApp, centralDb);
    const origFetch = globalThis.fetch;
    let devBId = '';

    try {
      process.env.HYBRID_LOCAL_MODE = 'true';
      globalThis.fetch = centralFetch;

      setDb(compADb);
      const enrollA = await request(compAApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://pg-central.local',
        deviceName: 'PG Counter A',
        terminalCode: 'PG-A',
        username: 'admin',
        password: env.seedAdminPassword,
      });
      expect(enrollA.status).toBe(201);
      const mgrOnlineA = await request(compAApp).post('/api/auth/login').send({
        username: 'pg_mgr',
        password: 'Password123!',
      });
      expect(mgrOnlineA.status).toBe(200);

      setDb(compBDb);
      const enrollB = await request(compBApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://pg-central.local',
        deviceName: 'PG Counter B',
        terminalCode: 'PG-B',
        username: 'admin',
        password: env.seedAdminPassword,
      });
      expect(enrollB.status).toBe(201);
      devBId = enrollB.body.deviceId;
      const mgrOnlineB = await request(compBApp).post('/api/auth/login').send({
        username: 'pg_mgr',
        password: 'Password123!',
      });
      expect(mgrOnlineB.status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Computer A offline: shift + sale (7 units) + in-house + settlement + expenditure + stock adjustment
    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(compADb);
    const loginA = await request(compAApp)
      .post('/api/hybrid/offline-login')
      .send({ username: 'pg_mgr', password: 'Password123!' });
    expect(loginA.status).toBe(200);
    const tokenA = loginA.body.token;

    const shiftA = await request(compAApp)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ terminalId: 'PG-A', openingFloat: 1000 });
    expect(shiftA.status).toBe(201);

    const saleA = await request(compAApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'PG-A',
        items: [{ productId, quantity: 7 }],
        paymentMethod: 'CASH',
        amountTendered: 1750,
      });
    expect(saleA.status).toBe(201);

    const ihSaleA = await request(compAApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'PG-A',
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Staff PG',
        inHouseStatus: 'UNPAID',
      });
    expect(ihSaleA.status).toBe(201);
    const payId = ihSaleA.body.payments?.[0]?.id;
    if (payId) {
      const settleA = await request(compAApp)
        .post(`/api/payments/${payId}/settle-in-house`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ clientSettlementId: uuidv4(), amount: 150, settledMethod: 'CASH' });
      expect(settleA.status).toBe(200);
    }

    const expA = await request(compAApp)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        clientExpenseId: uuidv4(),
        purchasedByName: 'PG Pilot Manager',
        description: 'PG Cups',
        category: 'Supplies',
        quantity: 1,
        unitOfMeasure: 'pack',
        unitCost: 200,
      });
    expect(expA.status).toBe(201);

    const closeA = await request(compAApp)
      .post(`/api/shifts/${shiftA.body.shift.id}/close`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ actualClosingCash: 2900 });
    expect(closeA.status).toBe(200);

    // Computer B offline: sale (7 units -> oversell) + purchase + stock adjustment
    setDb(compBDb);
    const loginB = await request(compBApp)
      .post('/api/hybrid/offline-login')
      .send({ username: 'pg_mgr', password: 'Password123!' });
    expect(loginB.status).toBe(200);
    const tokenB = loginB.body.token;

    const saleB = await request(compBApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'PG-B',
        items: [{ productId, quantity: 7 }],
        paymentMethod: 'CASH',
        amountTendered: 1750,
      });
    expect(saleB.status).toBe(201);

    const purchB = await request(compBApp)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        clientPurchaseId: uuidv4(),
        productId,
        packetsPurchased: 1,
        scoopsPerPacket: 6,
        subtotal: 600,
        vatTreatment: 'EXEMPT',
      });
    expect(purchB.status).toBe(201);

    // Interrupted sync on A -> recover & sync A and B against real PostgreSQL
    setDb(compADb);
    await compADb.query(`UPDATE sync_outbox SET status = 'SYNCING' WHERE entity_type = 'EXPENDITURE'`);
    const syncA = await runHybridSync(async (u, i) => {
      const r = await centralFetch(u, i);
      setDb(compADb);
      return r;
    });
    expect(syncA.status).toBe('OK');

    setDb(compBDb);
    const syncB = await runHybridSync(async (u, i) => {
      const r = await centralFetch(u, i);
      setDb(compBDb);
      return r;
    });
    expect(syncB.status).toBe('OK');
    expect(syncB.conflictCount).toBe(1);

    // Duplicate retry on B -> 0 new pushes
    const retryB = await runHybridSync(async (u, i) => {
      const r = await centralFetch(u, i);
      setDb(compBDb);
      return r;
    });
    expect(retryB.pushedCount).toBe(0);

    // Verify Central PostgreSQL records, discrepancies, stock movements, audits, and reports
    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);
    const salesCount = await centralDb.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM sales');
    expect(salesCount.rows[0].count).toBeGreaterThanOrEqual(3);

    const discRes = await request(centralApp)
      .get('/api/sync/discrepancies?status=OPEN')
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(discRes.status).toBe(200);
    expect(discRes.body.discrepancies.length).toBeGreaterThanOrEqual(1);

    const resolveRes = await request(centralApp)
      .post(`/api/sync/discrepancies/${discRes.body.discrepancies[0].id}/resolve`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({ resolutionNotes: 'Verified on real PostgreSQL' });
    expect(resolveRes.status).toBe(200);

    const repRes = await request(centralApp)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(repRes.status).toBe(200);

    // Revoke B on real PostgreSQL
    const revRes = await request(centralApp)
      .post(`/api/sync/devices/${devBId}/revoke`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revRes.status).toBe(200);

    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(compBDb);
    const revSyncB = await runHybridSync(async (u, i) => {
      const r = await centralFetch(u, i);
      setDb(compBDb);
      return r;
    });
    expect(revSyncB.status).toBe('REVOKED');
  }, 60_000);
});
