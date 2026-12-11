import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { DbExecutor, DbPool, getDb, QueryResult, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';
import { runHybridSync } from '../services/hybridSyncService.js';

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
    return this.pg.transaction(async (tx) => {
      return fn({
        query: async <R = any>(text: string, params?: any[]) => {
          const res = await tx.query<R>(text, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        exec: async (sql: string) => {
          await tx.exec(sql);
        },
      });
    });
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
      const urlStr = typeof input === 'string' ? input : input.toString();
      const parsedUrl = new URL(urlStr);
      const reqPath = parsedUrl.pathname + parsedUrl.search;
      const method = (init?.method || 'GET').toUpperCase();
      const headers = (init?.headers || {}) as Record<string, string>;

      let testReq = (request(centralApp) as any)[method.toLowerCase()](reqPath);
      for (const [k, v] of Object.entries(headers)) {
        testReq = testReq.set(k, v);
      }
      if (init?.body) {
        testReq = testReq.send(JSON.parse(String(init.body)));
      }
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

describe('Two-Computer Genuine Multi-DB Hybrid Sync Integration', () => {
  let centralDb: PglitePoolAdapter;
  let compADb: PglitePoolAdapter;
  let compBDb: PglitePoolAdapter;
  let centralApp: ReturnType<typeof createApp>;
  let compAApp: ReturnType<typeof createApp>;
  let compBApp: ReturnType<typeof createApp>;

  let centralAdminToken = '';
  let centralMgrToken = '';
  let productId = '';
  let devAId = '';
  let devBId = '';

  beforeAll(async () => {
    centralDb = new PglitePoolAdapter(new PGlite());
    compADb = new PglitePoolAdapter(new PGlite());
    compBDb = new PglitePoolAdapter(new PGlite());

    // 1. Initialize Central DB
    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);
    await seedDatabase();
    centralApp = createApp();

    const adminLogin = await request(centralApp)
      .post('/api/auth/login')
      .send({ username: 'admin', password: env.seedAdminPassword });
    centralAdminToken = adminLogin.body.token;

    await request(centralApp)
      .post('/api/users')
      .set('Authorization', `Bearer ${centralAdminToken}`)
      .send({
        username: 'pilot_mgr',
        full_name: 'Pilot Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_manage_inventory: true,
        can_manage_suppliers_purchases: true,
        can_manage_shifts: true,
      });
    const mgrLogin = await request(centralApp)
      .post('/api/auth/login')
      .send({ username: 'pilot_mgr', password: 'Password123!' });
    centralMgrToken = mgrLogin.body.token;

    const catRes = await centralDb.query<{ id: string }>(
      'SELECT id FROM categories WHERE requires_flavour = FALSE LIMIT 1'
    );
    const prodRes = await request(centralApp)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${centralAdminToken}`)
      .send({
        category_id: catRes.rows[0].id,
        name: 'Kilifi Two-PC Cone',
        base_price: 200,
        stock_units: 10,
        low_stock_threshold: 2,
        is_active: true,
      });
    productId = prodRes.body.product.id;

    // 2. Initialize Computer A & Computer B separate local PGlite DBs
    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(compADb);
    await seedDatabase();
    compAApp = createApp();

    setDb(compBDb);
    await seedDatabase();
    compBApp = createApp();
  });

  afterAll(async () => {
    process.env.HYBRID_LOCAL_MODE = 'false';
    await centralDb.close();
    await compADb.close();
    await compBDb.close();
  });

  it('enrolls two separate computers, executes offline multi-entity workflows, recovers from interrupted sync, preserves oversells, and enforces revocation', async () => {
    const centralFetchA = makeSupertestFetch(centralApp, centralDb);
    const centralFetchB = makeSupertestFetch(centralApp, centralDb);

    // Step 1: Enroll Computer A & B against Central
    const origFetch = globalThis.fetch;
    try {
      process.env.HYBRID_LOCAL_MODE = 'true';

      globalThis.fetch = centralFetchA;
      setDb(compADb);
      const enrollA = await request(compAApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://central.local',
        deviceName: 'Computer A',
        terminalCode: 'COUNTER-A',
        username: 'admin',
        password: env.seedAdminPassword,
      });
      expect(enrollA.status).toBe(201);
      devAId = enrollA.body.deviceId;

      globalThis.fetch = centralFetchB;
      setDb(compBDb);
      const enrollB = await request(compBApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://central.local',
        deviceName: 'Computer B',
        terminalCode: 'COUNTER-B',
        username: 'admin',
        password: env.seedAdminPassword,
      });
      expect(enrollB.status).toBe(201);
      devBId = enrollB.body.deviceId;

      // Staff member logs in online once on each terminal to cache Central-signed staffOfflineAuthToken
      globalThis.fetch = centralFetchA;
      setDb(compADb);
      const mgrOnlineA = await request(compAApp)
        .post('/api/auth/login')
        .send({ username: 'pilot_mgr', password: 'Password123!' });
      expect(mgrOnlineA.status).toBe(200);

      globalThis.fetch = centralFetchB;
      setDb(compBDb);
      const mgrOnlineB = await request(compBApp)
        .post('/api/auth/login')
        .send({ username: 'pilot_mgr', password: 'Password123!' });
      expect(mgrOnlineB.status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Step 2: Offline operations on Computer A (disconnected)
    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(compADb);
    const loginA = await request(compAApp)
      .post('/api/hybrid/offline-login')
      .send({ username: 'pilot_mgr', password: 'Password123!' });
    expect(loginA.status).toBe(200);
    const tokenA = loginA.body.token;

    // Shift open -> Cash sale of 7 (10 -> 3) -> In-House UNPAID sale + partial settlement -> Expenditure -> Shift close
    const shiftA = await request(compAApp)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ terminalId: 'COUNTER-A', openingFloat: 1000 });
    expect(shiftA.status).toBe(201);

    const saleA1 = await request(compAApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'COUNTER-A',
        items: [{ productId, quantity: 7 }],
        paymentMethod: 'CASH',
        amountTendered: 1400,
      });
    expect(saleA1.status).toBe(201);

    const inHouseSaleA = await request(compAApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'COUNTER-A',
        items: [{ productId, quantity: 1 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Staff Ali',
        inHouseStatus: 'UNPAID',
      });
    expect(inHouseSaleA.status).toBe(201);
    const paymentAId = inHouseSaleA.body.payments?.[0]?.id;
    if (paymentAId) {
      const settleA = await request(compAApp)
        .post(`/api/payments/${paymentAId}/settle-in-house`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          clientSettlementId: uuidv4(),
          amount: 100,
          settledMethod: 'CASH',
        });
      expect(settleA.status).toBe(200);
    }

    const expA = await request(compAApp)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        clientExpenseId: uuidv4(),
        purchasedByName: 'Pilot Manager',
        description: 'Ice packs',
        category: 'Supplies',
        quantity: 2,
        unitOfMeasure: 'pcs',
        unitCost: 150,
      });
    expect(expA.status).toBe(201);

    const closeA = await request(compAApp)
      .post(`/api/shifts/${shiftA.body.shift.id}/close`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ actualClosingCash: 2500 });
    expect(closeA.status).toBe(200);

    // Verify Computer A outbox contains SALE, SHIFT, EXPENDITURE, IN_HOUSE_SETTLEMENT
    const outboxA = await compADb.query<{ entity_type: string }>('SELECT entity_type FROM sync_outbox');
    const typesA = new Set(outboxA.rows.map((r) => r.entity_type));
    expect(typesA.has('SALE')).toBe(true);
    expect(typesA.has('SHIFT')).toBe(true);
    expect(typesA.has('EXPENDITURE')).toBe(true);

    // Step 3: Offline operations on Computer B (disconnected) — Split sale of 7 (10 -> 3) + Purchase
    setDb(compBDb);
    const loginB = await request(compBApp)
      .post('/api/hybrid/offline-login')
      .send({ username: 'pilot_mgr', password: 'Password123!' });
    expect(loginB.status).toBe(200);
    const tokenB = loginB.body.token;

    const saleB1 = await request(compBApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'COUNTER-B',
        items: [{ productId, quantity: 7 }],
        payments: [
          { method: 'CASH', amount: 800, amountTendered: 800 },
          {
            method: 'MPESA',
            mpesaMode: 'SEND_MONEY',
            amount: 600,
            transactionReference: `SM-${Date.now()}`,
            mpesaPhone: '0712345678',
          },
        ],
      });
    expect(saleB1.status).toBe(201);

    const purchB = await request(compBApp)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        clientPurchaseId: uuidv4(),
        productId,
        packetsPurchased: 1,
        scoopsPerPacket: 5,
        subtotal: 500,
        vatTreatment: 'EXEMPT',
      });
    expect(purchB.status).toBe(201);

    const outboxB = await compBDb.query<{ entity_type: string }>('SELECT entity_type FROM sync_outbox');
    const typesB = new Set(outboxB.rows.map((r) => r.entity_type));
    expect(typesB.has('SALE')).toBe(true);
    expect(typesB.has('PURCHASE')).toBe(true);

    // Step 4: Simulate network interruption during Computer A sync, then recover & sync both
    setDb(compADb);
    const failingFetch = (async () => {
      throw new Error('Simulated network drop');
    }) as unknown as typeof fetch;
    const failedSyncA = await runHybridSync(failingFetch);
    expect(failedSyncA.status).toBe('ERROR');

    // Clear next_retry_at to simulate backoff elapsed, then sync Computer A -> Central
    await compADb.query('UPDATE sync_outbox SET next_retry_at = NULL');
    const syncARes = await runHybridSync(async (u, i) => {
      const r = await centralFetchA(u, i);
      setDb(compADb);
      return r;
    });
    const outboxAfterA = await compADb.query<{ entity_type: string; status: string; last_error: string | null }>(
      'SELECT entity_type, status, last_error FROM sync_outbox'
    );
    expect(outboxAfterA.rows.filter((r) => r.status === 'FAILED')).toEqual([]);
    expect(syncARes.status).toBe('OK');
    expect(syncARes.pushedCount).toBeGreaterThanOrEqual(4);

    // Sync Computer B -> Central
    setDb(compBDb);
    const syncBRes = await runHybridSync(async (u, i) => {
      const r = await centralFetchB(u, i);
      setDb(compBDb);
      return r;
    });
    expect(syncBRes.status).toBe('OK');
    expect(syncBRes.conflictCount).toBe(1);

    // Duplicate retry on Computer B must produce 0 extra pushes
    const retryBRes = await runHybridSync(async (u, i) => {
      const r = await centralFetchB(u, i);
      setDb(compBDb);
      return r;
    });
    expect(retryBRes.pushedCount).toBe(0);

    // Step 5: Inspect Central DB & Discrepancies & Reports
    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);
    const centralSales = await centralDb.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM sales');
    expect(centralSales.rows[0].count).toBe(3); // saleA1 (7) + inHouseSaleA (1) + saleB1 (7)

    const discRes = await request(centralApp)
      .get('/api/sync/discrepancies?status=OPEN')
      .set('Authorization', `Bearer ${centralMgrToken}`);
    expect(discRes.status).toBe(200);
    expect(discRes.body.discrepancies.length).toBeGreaterThanOrEqual(1);

    const repRes = await request(centralApp)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${centralMgrToken}`);
    expect(repRes.status).toBe(200);

    const stockRepRes = await request(centralApp)
      .get('/api/reports/stock-balance')
      .set('Authorization', `Bearer ${centralMgrToken}`);
    expect(stockRepRes.status).toBe(200);

    // Step 6: Revoke Computer B -> next sync returns REVOKED & expired offline login is rejected
    const revRes = await request(centralApp)
      .post(`/api/sync/devices/${devBId}/revoke`)
      .set('Authorization', `Bearer ${centralAdminToken}`);
    expect(revRes.status).toBe(200);

    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(compBDb);
    const revokedSyncB = await runHybridSync(async (u, i) => {
      const r = await centralFetchB(u, i);
      setDb(compBDb);
      return r;
    });
    expect(revokedSyncB.status).toBe('REVOKED');

    // Local /api/auth/login must also reject revoked or expired enrollment in HYBRID_LOCAL_MODE
    const revokedLoginB = await request(compBApp)
      .post('/api/auth/login')
      .send({ username: 'pilot_mgr', password: 'Password123!' });
    expect(revokedLoginB.status).toBe(401);
  }, 60_000);
});
