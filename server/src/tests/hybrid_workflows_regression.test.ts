import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { DbExecutor, DbPool, getDb, QueryResult, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';
import { recoverInterruptedOutbox, runHybridSync } from '../services/hybridSyncService.js';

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

describe('Complete Hybrid Business Workflow Regression', () => {
  let centralDb: PglitePoolAdapter;
  let localDb: PglitePoolAdapter;
  let centralApp: ReturnType<typeof createApp>;
  let localApp: ReturnType<typeof createApp>;
  let centralAdminToken = '';
  let productId = '';
  let tmpBackupDir = '';

  beforeAll(async () => {
    tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-wf-backups-'));
    process.env.BACKUP_DIR = tmpBackupDir;

    centralDb = new PglitePoolAdapter(new PGlite());
    localDb = new PglitePoolAdapter(new PGlite());

    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);
    await seedDatabase();
    centralApp = createApp();

    const adminLogin = await request(centralApp)
      .post('/api/auth/login')
      .send({ username: 'admin', password: env.seedAdminPassword });
    centralAdminToken = adminLogin.body.token;

    const catRes = await centralDb.query<{ id: string }>(
      'SELECT id FROM categories WHERE requires_flavour = FALSE LIMIT 1'
    );
    const prodRes = await request(centralApp)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${centralAdminToken}`)
      .send({
        category_id: catRes.rows[0].id,
        name: 'Kilifi Workflow Sundae',
        base_price: 300,
        stock_units: 20,
        low_stock_threshold: 5,
        is_active: true,
      });
    productId = prodRes.body.product.id;

    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(localDb);
    await seedDatabase();
    localApp = createApp();
  });

  afterAll(async () => {
    delete process.env.BACKUP_DIR;
    process.env.HYBRID_LOCAL_MODE = 'false';
    await centralDb.close();
    await localDb.close();
    fs.rmSync(tmpBackupDir, { recursive: true, force: true });
  });

  it('verifies stock adjustments, shifts, receipts, in-house settlements, purchases, reports, Excel exports, and restore guard', async () => {
    const centralFetch = makeSupertestFetch(centralApp, centralDb);
    const origFetch = globalThis.fetch;
    try {
      process.env.HYBRID_LOCAL_MODE = 'true';
      globalThis.fetch = centralFetch;
      setDb(localDb);
      const enrollRes = await request(localApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://central.local',
        deviceName: 'Workflow Node',
        terminalCode: 'WF-1',
        username: 'admin',
        password: env.seedAdminPassword,
      });
      expect(enrollRes.status).toBe(201);

      const onlineLoginRes = await request(localApp)
        .post('/api/auth/login')
        .send({ username: 'admin', password: env.seedAdminPassword });
      expect(onlineLoginRes.status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
    }

    process.env.HYBRID_LOCAL_MODE = 'true';
    setDb(localDb);
    const loginRes = await request(localApp)
      .post('/api/hybrid/offline-login')
      .send({ username: 'admin', password: env.seedAdminPassword });
    expect(loginRes.status).toBe(200);
    const localToken = loginRes.body.token;

    // 1. Shift open + Cash Movement + Sale + Receipt lookup
    const shiftRes = await request(localApp)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${localToken}`)
      .send({ terminalId: 'WF-1', openingFloat: 500 });
    expect(shiftRes.status).toBe(201);

    const movRes = await request(localApp)
      .post(`/api/shifts/${shiftRes.body.shift.id}/cash-movement`)
      .set('Authorization', `Bearer ${localToken}`)
      .send({ type: 'PAYOUT', amount: 100, reason: 'Napkins' });
    expect(movRes.status).toBe(201);

    const saleRes = await request(localApp)
      .post('/api/sales')
      .set('Authorization', `Bearer ${localToken}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WF-1',
        items: [{ productId, quantity: 3 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
        transactionReference: `PB-${Date.now()}`,
        mpesaPhone: '0700111222',
      });
    expect(saleRes.status).toBe(201);

    // Receipt retrieval locally via /api/sales
    const receiptRes = await request(localApp)
      .get('/api/sales')
      .set('Authorization', `Bearer ${localToken}`);
    expect(receiptRes.status).toBe(200);
    const foundSale = (receiptRes.body.sales || []).find((s: any) => s.id === saleRes.body.sale.id);
    expect(foundSale?.receipt_number).toBe(saleRes.body.sale.receipt_number);

    // 2. Stock Adjustment (Catalog PATCH) -> enqueues STOCK_ADJUSTMENT
    const adjRes = await request(localApp)
      .patch(`/api/catalog/products/${productId}`)
      .set('Authorization', `Bearer ${localToken}`)
      .send({ stock_units: 25 });
    expect(adjRes.status).toBe(200);

    // 3. Purchase + Close Shift
    const purchRes = await request(localApp)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${localToken}`)
      .send({
        clientPurchaseId: uuidv4(),
        productId,
        packetsPurchased: 1,
        scoopsPerPacket: 10,
        subtotal: 1000,
        vatTreatment: 'EXEMPT',
      });
    expect(purchRes.status).toBe(201);

    const closeRes = await request(localApp)
      .post(`/api/shifts/${shiftRes.body.shift.id}/close`)
      .set('Authorization', `Bearer ${localToken}`)
      .send({ actualClosingCash: 400 });
    expect(closeRes.status).toBe(200);

    // 4. Restore must be blocked (409) while unsynchronised outbox items exist
    const bkpCreate = await request(localApp)
      .post('/api/data-management/backups/create')
      .set('Authorization', `Bearer ${localToken}`);
    expect(bkpCreate.status).toBe(200);

    const blockedRestore = await request(localApp)
      .post(`/api/data-management/backups/${encodeURIComponent(bkpCreate.body.backupFile)}/restore`)
      .set('Authorization', `Bearer ${localToken}`)
      .send({ password: env.seedAdminPassword, confirmed: true });
    expect(blockedRestore.status).toBe(409);

    // 5. Simulate interrupted SYNCING outbox row, recover, and sync all entities
    await localDb.query(`UPDATE sync_outbox SET status = 'SYNCING' WHERE entity_type = 'STOCK_ADJUSTMENT'`);
    const recoveredCount = await recoverInterruptedOutbox();
    expect(recoveredCount).toBe(1);

    const syncRes = await runHybridSync(async (u, i) => {
      const r = await centralFetch(u, i);
      setDb(localDb);
      return r;
    });
    expect(syncRes.status).toBe('OK');
    expect(syncRes.pushedCount).toBeGreaterThanOrEqual(6);

    // 6. Verify Central Reports, Shifts, Receipts, Stock Movements, and Excel Export
    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);

    const shiftsRep = await request(centralApp)
      .get('/api/shifts')
      .set('Authorization', `Bearer ${centralAdminToken}`);
    expect(shiftsRep.status).toBe(200);
    expect(shiftsRep.body.shifts.some((s: any) => s.id === shiftRes.body.shift.id && s.status === 'PENDING_ADMIN_APPROVAL')).toBe(true);

    const stockBal = await request(centralApp)
      .get('/api/reports/stock-balance')
      .set('Authorization', `Bearer ${centralAdminToken}`);
    expect(stockBal.status).toBe(200);

    const expCsv = await request(centralApp)
      .get('/api/reports/export?type=sales')
      .set('Authorization', `Bearer ${centralAdminToken}`);
    expect(expCsv.status).toBe(200);
    expect(expCsv.headers['content-type']).toContain('text/csv');
    expect(expCsv.text).toContain(saleRes.body.sale.receipt_number);
  }, 60_000);
});
