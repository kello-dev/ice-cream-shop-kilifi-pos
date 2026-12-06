import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { DbExecutor, DbPool, QueryResult, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';
import { recoverInterruptedOutbox } from '../services/hybridSyncService.js';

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

describe('Hybrid Windows Desktop POS & Multi-Computer Sync', () => {
  let pg: PGlite;
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;

  let adminToken = '';
  let managerToken = '';
  let cashierToken = '';
  let productId = '';
  let tmpBackupDir = '';

  beforeAll(async () => {
    tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-hybrid-backups-'));
    process.env.BACKUP_DIR = tmpBackupDir;
    process.env.HYBRID_LOCAL_MODE = 'false';

    pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase();
    app = createApp();

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: env.seedAdminPassword });
    adminToken = adminLogin.body.token;

    const mgrCreate = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'hybrid_mgr',
        full_name: 'Hybrid Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_manage_inventory: true,
      });
    expect(mgrCreate.status).toBe(201);
    const mgrLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'hybrid_mgr', password: 'Password123!' });
    expect(mgrLogin.status).toBe(200);
    managerToken = mgrLogin.body.token;

    const cashCreate = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'hybrid_cashier',
        full_name: 'Hybrid Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });
    expect(cashCreate.status).toBe(201);
    const cashLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'hybrid_cashier', password: 'Password123!' });
    expect(cashLogin.status).toBe(200);
    cashierToken = cashLogin.body.token;

    const catRes = await db.query<{ id: string }>(
      'SELECT id FROM categories WHERE requires_flavour = FALSE LIMIT 1'
    );
    const prodRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: catRes.rows[0].id,
        name: 'Kilifi Hybrid Cone',
        base_price: 200,
        stock_units: 10,
        low_stock_threshold: 2,
        is_active: true,
      });
    expect(prodRes.status).toBe(201);
    productId = prodRes.body.product.id;
  });

  afterAll(async () => {
    delete process.env.BACKUP_DIR;
    delete process.env.HYBRID_LOCAL_MODE;
    await db.close();
    fs.rmSync(tmpBackupDir, { recursive: true, force: true });
  });

  it('enrolls two computers, preserves both offline oversells, creates structured stock discrepancy, deduplicates retries, and allows Manager resolution', async () => {
    const devAId = uuidv4();
    const devBId = uuidv4();

    const enrollA = await request(app)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        deviceId: devAId,
        deviceName: 'Counter Computer A',
        terminalCode: 'COUNTER-A',
        appVersion: '1.0.0',
      });
    expect(enrollA.status).toBe(201);
    expect(enrollA.body.deviceToken).toBeTruthy();

    const enrollB = await request(app)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        deviceId: devBId,
        deviceName: 'Counter Computer B',
        terminalCode: 'COUNTER-B',
        appVersion: '1.0.0',
      });
    expect(enrollB.status).toBe(201);
    expect(enrollB.body.deviceToken).toBeTruthy();

    // Snapshot pull works with device credentials
    const snapRes = await request(app)
      .get('/api/sync/snapshot')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('x-device-id', devAId)
      .set('x-device-token', enrollA.body.deviceToken);
    expect(snapRes.status).toBe(200);
    expect(Array.isArray(snapRes.body.products)).toBe(true);
    expect(Array.isArray(snapRes.body.enrolledUsers)).toBe(true);

    // Computer A offline sale of 7 (10 -> 3)
    const txA = uuidv4();
    const syncA = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('x-device-id', devAId)
      .set('x-device-token', enrollA.body.deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txA,
            receiptNumber: `KLF-A-${Date.now()}`,
            terminalId: 'COUNTER-A',
            createdOffline: true,
            items: [{ productId, quantity: 7 }],
            paymentMethod: 'CASH',
            amountTendered: 1400,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(syncA.status).toBe(200);
    expect(syncA.body.results[0]).toMatchObject({ status: 'SYNCED' });

    // Computer B offline sale of 7 (3 available -> shortage 4, stock clamps to 0, sale preserved)
    const txB = uuidv4();
    const syncB = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('x-device-id', devBId)
      .set('x-device-token', enrollB.body.deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txB,
            receiptNumber: `KLF-B-${Date.now()}`,
            terminalId: 'COUNTER-B',
            createdOffline: true,
            items: [{ productId, quantity: 7 }],
            paymentMethod: 'CASH',
            amountTendered: 1400,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(syncB.status).toBe(200);
    expect(syncB.body.results[0].status).toBe('CONFLICT');

    // Duplicate retry of txB must be deduplicated with zero duplicate sale or discrepancy
    const retryB = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('x-device-id', devBId)
      .set('x-device-token', enrollB.body.deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txB,
            receiptNumber: `KLF-B-${Date.now()}`,
            terminalId: 'COUNTER-B',
            createdOffline: true,
            items: [{ productId, quantity: 7 }],
            paymentMethod: 'CASH',
            amountTendered: 1400,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(retryB.status).toBe(200);
    expect(retryB.body.results[0].status).toBe('DEDUPLICATED');

    const stockRes = await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [
      productId,
    ]);
    expect(Number(stockRes.rows[0].stock_units)).toBe(0);

    const salesRes = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM sales WHERE client_tx_id = ANY($1::uuid[])',
      [[txA, txB]]
    );
    expect(salesRes.rows[0].count).toBe(2);

    const discList = await request(app)
      .get('/api/sync/discrepancies?status=OPEN')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(discList.status).toBe(200);
    expect(discList.body.discrepancies.length).toBe(1);
    const disc = discList.body.discrepancies[0];
    expect(Number(disc.expected_available)).toBe(3);
    expect(Number(disc.sold_quantity)).toBe(7);
    expect(Number(disc.shortage_amount)).toBe(4);

    // Manager resolves discrepancy; historical sales remain intact
    const resolveRes = await request(app)
      .post(`/api/sync/discrepancies/${disc.id}/resolve`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ resolutionNotes: 'Restocked from freezer reserve' });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.discrepancy.status).toBe('ACKNOWLEDGED');

    const salesAfterResolve = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM sales WHERE client_tx_id = ANY($1::uuid[])',
      [[txA, txB]]
    );
    expect(salesAfterResolve.rows[0].count).toBe(2);

    // Revoke Computer B -> subsequent sync must return 403 DEVICE_REVOKED
    const revokeRes = await request(app)
      .post(`/api/sync/devices/${devBId}/revoke`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revokeRes.status).toBe(200);

    const revokedSync = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('x-device-id', devBId)
      .set('x-device-token', enrollB.body.deviceToken)
      .send({ transactions: [] });
    expect(revokedSync.status).toBe(403);
    expect(revokedSync.body.code).toBe('DEVICE_REVOKED');
  });

  it('rejects CARD and PAYBILL_STK and allows local offline oversell + crash recovery in HYBRID_LOCAL_MODE', async () => {
    process.env.HYBRID_LOCAL_MODE = 'true';
    try {
      const cardRes = await request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          clientTxId: uuidv4(),
          items: [{ productId, quantity: 1 }],
          paymentMethod: 'CARD',
          amountPaid: 200,
        });
      expect(cardRes.status).toBe(400);

      const stkRes = await request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          clientTxId: uuidv4(),
          items: [{ productId, quantity: 1 }],
          paymentMethod: 'PAYBILL_STK',
          amountPaid: 200,
        });
      expect(stkRes.status).toBe(400);

      // Local offline sale when stock is 0 succeeds and queues in sync_outbox
      const offlineTx = uuidv4();
      const localSale = await request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          clientTxId: offlineTx,
          terminalId: 'COUNTER-A',
          items: [{ productId, quantity: 2 }],
          paymentMethod: 'IN_HOUSE',
          inHousePerson: 'Staff Member',
          inHouseStatus: 'UNPAID',
        });
      expect({ status: localSale.status, body: localSale.body }).toMatchObject({ status: 201 });

      const outboxRow = await db.query<{ status: string }>(
        'SELECT status FROM sync_outbox WHERE client_tx_id = $1',
        [offlineTx]
      );
      expect(outboxRow.rows[0]?.status).toBe('PENDING');

      // Simulate interrupted SYNCING row recovery
      await db.query("UPDATE sync_outbox SET status = 'SYNCING' WHERE client_tx_id = $1", [offlineTx]);
      await recoverInterruptedOutbox();
      const recovered = await db.query<{ status: string }>(
        'SELECT status FROM sync_outbox WHERE client_tx_id = $1',
        [offlineTx]
      );
      expect(recovered.rows[0]?.status).toBe('PENDING');
    } finally {
      process.env.HYBRID_LOCAL_MODE = 'false';
    }
  });

  it('creates, verifies, and restores verified backups with pre-restore safety snapshot', async () => {
    const createRes = await request(app)
      .post('/api/data-management/backups/create')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(createRes.status).toBe(200);
    expect(createRes.body.backupFile).toBeTruthy();

    const listRes = await request(app)
      .get('/api/data-management/backups')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.backups).toContain(createRes.body.backupFile);

    const verifyRes = await request(app)
      .post(`/api/data-management/backups/${encodeURIComponent(createRes.body.backupFile)}/verify`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.valid).toBe(true);

    const restoreRes = await request(app)
      .post(`/api/data-management/backups/${encodeURIComponent(createRes.body.backupFile)}/restore`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ password: env.seedAdminPassword, confirmed: true });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.preRestoreBackup).toBeTruthy();
  });
});
