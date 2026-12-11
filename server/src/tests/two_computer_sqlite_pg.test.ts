import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { DbExecutor, DbPool, getDb, QueryResult, setDb } from '../db/pool.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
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

class PgliteCentralAdapter implements DbPool {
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

describe('Two Separate SQLite Computers + Central PostgreSQL Hybrid Sync', () => {
  let tmpDir: string;
  let pgPool: Pool | null = null;
  let centralDb: DbPool;
  let compADb: DbPool;
  let compBDb: DbPool;
  let centralApp: ReturnType<typeof createApp>;
  let compAApp: ReturnType<typeof createApp>;
  let compBApp: ReturnType<typeof createApp>;

  let adminToken = '';
  let mgrToken = '';
  let productId = '';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-two-sqlite-'));

    if (PG_URL) {
      pgPool = new Pool({ connectionString: PG_URL });
      centralDb = new PgPoolAdapter(pgPool);
    } else {
      centralDb = new PgliteCentralAdapter(new PGlite());
    }

    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);
    await seedDatabase();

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
        username: 'sq_mgr',
        full_name: 'SQLite Pilot Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_manage_inventory: true,
        can_manage_suppliers_purchases: true,
        can_manage_shifts: true,
        can_manage_products: true,
      });
    const mgrLogin = await request(centralApp)
      .post('/api/auth/login')
      .send({ username: 'sq_mgr', password: 'Password123!' });
    expect(mgrLogin.status).toBe(200);
    mgrToken = mgrLogin.body.token;

    const catRes = await centralDb.query<{ id: string }>(
      'SELECT id FROM categories WHERE requires_flavour = FALSE LIMIT 1'
    );
    const prodRes = await request(centralApp)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: catRes.rows[0].id,
        name: 'SQLite Sync Cone',
        base_price: 250,
        stock_units: 10,
        low_stock_threshold: 2,
        is_active: true,
      });
    expect(prodRes.status).toBe(201);
    productId = prodRes.body.product.id;

    // Two independent local SQLite files
    compADb = await createEmbeddedSqlitePool(path.join(tmpDir, 'computer-a.sqlite'));
    compBDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'computer-b.sqlite'));

    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(compADb);
    await seedDatabase(compADb);
    compAApp = createApp();

    setDb(compBDb);
    await seedDatabase(compBDb);
    compBApp = createApp();
  }, 60_000);

  afterAll(async () => {
    process.env.HYBRID_LOCAL_MODE = 'false';
    await compADb?.close();
    await compBDb?.close();
    await centralDb?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('syncs two offline SQLite computers against central PostgreSQL with 7+7 oversell discrepancy, all entity types, retries, and revocation', async () => {
    const centralFetch = makeSupertestFetch(centralApp, centralDb);
    const origFetch = globalThis.fetch;
    let devBId = '';

    try {
      process.env.HYBRID_LOCAL_MODE = 'true';
      globalThis.fetch = centralFetch;

      setDb(compADb);
      const enrollA = await request(compAApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://pg-central.local',
        deviceName: 'SQLite Counter A',
        terminalCode: 'SQ-A',
        username: 'admin',
        password: env.seedAdminPassword,
      });
      expect(enrollA.status).toBe(201);

      setDb(compBDb);
      const enrollB = await request(compBApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://pg-central.local',
        deviceName: 'SQLite Counter B',
        terminalCode: 'SQ-B',
        username: 'admin',
        password: env.seedAdminPassword,
      });
      expect(enrollB.status).toBe(201);
      devBId = enrollB.body.deviceId;

      // Staff member logs in online once on each terminal to cache Central-signed staffOfflineAuthToken
      setDb(compADb);
      const mgrOnlineA = await request(compAApp)
        .post('/api/auth/login')
        .send({ username: 'sq_mgr', password: 'Password123!' });
      expect(mgrOnlineA.status).toBe(200);

      setDb(compBDb);
      const mgrOnlineB = await request(compBApp)
        .post('/api/auth/login')
        .send({ username: 'sq_mgr', password: 'Password123!' });
      expect(mgrOnlineB.status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Computer A offline: shift + sale (7 units) + in-house + settlement + expenditure + close shift
    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(compADb);
    const loginA = await request(compAApp)
      .post('/api/hybrid/offline-login')
      .send({ username: 'sq_mgr', password: 'Password123!' });
    expect(loginA.status).toBe(200);
    const tokenA = loginA.body.token;

    const shiftA = await request(compAApp)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ terminalId: 'SQ-A', openingFloat: 1000 });
    expect(shiftA.status).toBe(201);

    const saleA = await request(compAApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'SQ-A',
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
        terminalId: 'SQ-A',
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Staff SQLite',
        inHouseStatus: 'UNPAID',
      });
    expect(ihSaleA.status).toBe(201);
    const payId = ihSaleA.body.payments?.[0]?.id;
    if (payId) {
      const settleA = await request(compAApp)
        .post(`/api/payments/${payId}/settle-in-house`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ clientSettlementId: uuidv4(), amount: 250, settledMethod: 'CASH' });
      expect(settleA.status).toBe(200);
    }

    const expA = await request(compAApp)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        clientExpenseId: uuidv4(),
        purchasedByName: 'SQLite Pilot Manager',
        description: 'SQLite Cups',
        category: 'Supplies',
        quantity: 1,
        unitOfMeasure: 'pack',
        unitCost: 200,
      });
    expect(expA.status).toBe(201);

    const closeA = await request(compAApp)
      .post(`/api/shifts/${shiftA.body.shift.id}/close`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ actualClosingCash: 3000 });
    expect(closeA.status).toBe(200);

    // Computer B offline: sale (7 units -> oversell) + purchase
    setDb(compBDb);
    const loginB = await request(compBApp)
      .post('/api/hybrid/offline-login')
      .send({ username: 'sq_mgr', password: 'Password123!' });
    expect(loginB.status).toBe(200);
    const tokenB = loginB.body.token;

    const saleB = await request(compBApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'SQ-B',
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

    // Interrupted sync on A -> recover & sync A and B against central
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

    // Verify Central records, discrepancies, and reports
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
      .send({ resolutionNotes: 'Verified on SQLite->PostgreSQL sync' });
    expect(resolveRes.status).toBe(200);

    const repRes = await request(centralApp)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(repRes.status).toBe(200);

    // Revoke B on central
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
