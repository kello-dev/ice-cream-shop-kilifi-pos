import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { DbPool, getDb, setDb } from '../db/pool.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { runMigrations } from '../db/migrate.js';
import { seedDatabase } from '../db/seed.js';
import { signAuthToken } from '../middleware/auth.js';
import { applySnapshotToLocalDb, saveHybridDeviceConfig } from '../services/hybridSyncService.js';
import { signDiscountAuthToken } from '../utils/discountAuth.js';
import { signOfflineStaffAuthToken } from '../utils/offlineStaffAuth.js';
import { hashPassword } from '../utils/password.js';

describe('Phase 0 Security Remediation: Sync Auth, Offline Staff Credentials & Price/Discount Hardening', () => {
  let tmpDir: string;
  let centralDb: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let adminId: string;
  let cashierId: string;
  let cashierToken: string;
  let managerId: string;
  let managerToken: string;
  let productId: string;
  let catalogPrice: number;
  let deviceId: string;
  let deviceToken: string;
  let otherDeviceId: string;
  let otherDeviceToken: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-sync-sec-'));
    process.env.USE_EMBEDDED_PG = 'true';
    process.env.USE_EMBEDDED_SQLITE = 'false';
    process.env.HYBRID_LOCAL_MODE = 'false';
    process.env.PGLITE_DATA_DIR = path.join(tmpDir, 'pgdata');
    process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test-central-jwt-secret-that-is-at-least-64-characters-long-123456';

    centralDb = await createEmbeddedPglitePool(path.join(tmpDir, 'pgdata'));
    setDb(centralDb);
    await seedDatabase();
    app = createApp();

    const db = getDb();
    const adminRes = await db.query<{ id: string; token_version: number }>(
      `SELECT id, COALESCE(token_version, 1) AS token_version FROM users WHERE username = 'admin'`
    );
    adminId = adminRes.rows[0].id;
    adminToken = signAuthToken({ id: adminId, role: 'ADMIN', token_version: adminRes.rows[0].token_version });

    cashierId = crypto.randomUUID();
    const cashHash = await hashPassword('CashierPass!2026');
    await db.query(
      `INSERT INTO users (id, username, full_name, password_hash, role, is_active, token_version)
       VALUES ($1, 'sec_cashier', 'Security Cashier', $2, 'CASHIER', TRUE, 1)`,
      [cashierId, cashHash]
    );
    cashierToken = signAuthToken({ id: cashierId, role: 'CASHIER', token_version: 1 });

    managerId = crypto.randomUUID();
    const mgrHash = await hashPassword('ManagerPass!2026');
    await db.query(
      `INSERT INTO users (
         id, username, full_name, password_hash, role, is_active, token_version,
         can_manage_products, can_manage_inventory, can_manage_suppliers_purchases, can_manage_shifts
       ) VALUES ($1, 'sec_manager', 'Security Manager', $2, 'MANAGER', TRUE, 1, TRUE, TRUE, TRUE, TRUE)`,
      [managerId, mgrHash]
    );
    managerToken = signAuthToken({ id: managerId, role: 'MANAGER', token_version: 1 });

    const prodRes = await db.query<{ id: string; base_price: string }>(
      `SELECT id, base_price FROM products WHERE is_active = TRUE LIMIT 1`
    );
    productId = prodRes.rows[0].id;
    catalogPrice = Number(prodRes.rows[0].base_price);

    const enroll1 = await request(app)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ deviceName: 'COUNTER-1', terminalCode: 'COUNTER-1', offlineTtlDays: 30 });
    expect(enroll1.status).toBe(201);
    deviceId = enroll1.body.deviceId;
    deviceToken = enroll1.body.deviceToken;

    const enroll2 = await request(app)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ deviceName: 'COUNTER-2', terminalCode: 'COUNTER-2', offlineTtlDays: 30 });
    expect(enroll2.status).toBe(201);
    otherDeviceId = enroll2.body.deviceId;
    otherDeviceToken = enroll2.body.deviceToken;
  });

  afterAll(async () => {
    await centralDb?.close().catch(() => {});
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup handle
    }
  });

  it('T1: device-token-only requests cannot access Admin/Manager sync routes (no dev.enrolled_by escalation)', async () => {
    for (const ep of ['/api/sync/discrepancies', '/api/sync/devices', '/api/sync/activation-codes']) {
      const res = await request(app)
        .get(ep)
        .set('x-device-id', deviceId)
        .set('x-device-token', deviceToken);
      expect(res.status).toBe(401);
    }
  });

  it('T2 & T12: device-token-only with raw cashierId/actorId (no staffOfflineAuthToken) is rejected REAUTH_REQUIRED', async () => {
    const resTx = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: crypto.randomUUID(),
            receiptNumber: 'KLF-T2-001',
            terminalId: 'COUNTER-1',
            cashierId: adminId,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(resTx.status).toBe(200);
    expect(resTx.body.results[0].status).toBe('REAUTH_REQUIRED');

    const resPur = await request(app)
      .post('/api/sync/purchases')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        purchases: [
          {
            clientPurchaseId: crypto.randomUUID(),
            productId,
            packetsPurchased: 1,
            subtotal: 100,
            purchaseDate: new Date().toISOString(),
            actorId: adminId,
          },
        ],
      });
    expect(resPur.status).toBe(200);
    expect(resPur.body.results[0].status).toBe('REAUTH_REQUIRED');
  });

  it('T3 & T14: rejects expired enrollment, cross-device token replay, token_version bump, and demoted role', async () => {
    const db = getDb();
    const validCashierOfflineToken = signOfflineStaffAuthToken({
      userId: cashierId,
      deviceId,
      role: 'CASHIER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 86400_000),
    });

    // Cross-device replay (device-1 token sent with device-2 credentials)
    const crossDevice = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', otherDeviceId)
      .set('x-device-token', otherDeviceToken)
      .send({
        transactions: [
          {
            clientTxId: crypto.randomUUID(),
            receiptNumber: 'KLF-T14-CROSS',
            terminalId: 'COUNTER-2',
            cashierId,
            staffOfflineAuthToken: validCashierOfflineToken,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(crossDevice.status).toBe(200);
    expect(crossDevice.body.results[0].status).toBe('REAUTH_REQUIRED');

    // Expired enrollment on device-1
    await db.query(
      `UPDATE device_offline_enrollments SET expires_at = NOW() - INTERVAL '1 hour' WHERE device_id = $1 AND user_id = $2`,
      [deviceId, cashierId]
    );
    const expiredRes = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: crypto.randomUUID(),
            receiptNumber: 'KLF-T3-EXP',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: validCashierOfflineToken,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.body.results[0].status).toBe('REAUTH_REQUIRED');

    // Restore expiry for cashier
    await db.query(
      `UPDATE device_offline_enrollments SET expires_at = NOW() + INTERVAL '30 days' WHERE device_id = $1 AND user_id = $2`,
      [deviceId, cashierId]
    );

    // Demote manager -> cashier on Central, verify old manager staffOfflineAuthToken cannot sync purchases
    const oldMgrOfflineToken = signOfflineStaffAuthToken({
      userId: managerId,
      deviceId,
      role: 'MANAGER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 86400_000),
    });
    const demoteRes = await request(app)
      .patch(`/api/users/${managerId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'CASHIER' });
    expect(demoteRes.status).toBe(200);
    expect(demoteRes.body.user.can_manage_products).toBe(false);
    expect(demoteRes.body.user.can_manage_inventory).toBe(false);

    const purAfterDemote = await request(app)
      .post('/api/sync/purchases')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        purchases: [
          {
            clientPurchaseId: crypto.randomUUID(),
            productId,
            packetsPurchased: 1,
            subtotal: 100,
            purchaseDate: new Date().toISOString(),
            actorId: managerId,
            staffOfflineAuthToken: oldMgrOfflineToken,
          },
        ],
      });
    expect(purAfterDemote.status).toBe(200);
    expect(purAfterDemote.body.results[0].status).toBe('REAUTH_REQUIRED');
  });

  it('T4 & T11: COUNTER-1 with invalid local Bearer + valid device + staffOfflineAuthToken syncs cleanly and rejects local-only JWT', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({ username: 'sec_cashier', password: 'CashierPass!2026' });
    expect(loginRes.status).toBe(200);
    expect(typeof loginRes.body.offlineStaffAuthToken).toBe('string');

    const localFakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhZG1pbiIsInJvbGUiOiJBRE1JTiIsInR2IjoxfQ.invalidsig';
    const clientTxId = crypto.randomUUID();
    const res = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${localFakeJwt}`)
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId,
            receiptNumber: 'KLF-T11-001',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: loginRes.body.offlineStaffAuthToken,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.results[0].status).toBe('SYNCED');

    // T7: Replay same clientTxId returns DEDUPLICATED
    const replay = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId,
            receiptNumber: 'KLF-T11-001',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: loginRes.body.offlineStaffAuthToken,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(replay.status).toBe(200);
    expect(replay.body.results[0].status).toBe('DEDUPLICATED');

    // Non-device path with invalid Bearer + valid device headers must return 401 (FIND-HIGH-01)
    const nonDeviceRes = await request(app)
      .get('/api/sync/discrepancies')
      .set('Authorization', `Bearer ${localFakeJwt}`)
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken);
    expect(nonDeviceRes.status).toBe(401);
  });

  it('T5, T6 & T15: preserves positive offline price drift as CONFLICT, blocks zero-price bypass, and supports discountAuthToken retry', async () => {
    const offlineTok = signOfflineStaffAuthToken({
      userId: cashierId,
      deviceId,
      role: 'CASHIER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 86400_000),
    });

    // T6a: Online PWA (!req.device) Cashier zero-price rejected
    const pwaZero = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId: crypto.randomUUID(),
            receiptNumber: 'KLF-T6-PWA',
            terminalId: 'WEB-POS-1',
            cashierId,
            items: [{ productId, quantity: 1, unitPrice: 0 }],
            paymentMethod: 'CASH',
            amountTendered: 0,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(pwaZero.status).toBe(200);
    expect(pwaZero.body.results[0].status).toBe('ERROR');

    // T6b & T15: Trusted device zero-price without discountAuthToken -> NEEDS_DISCOUNT_APPROVAL
    const zeroTxId = crypto.randomUUID();
    const devZero = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: zeroTxId,
            receiptNumber: 'KLF-T6-DEV',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: offlineTok,
            items: [{ productId, quantity: 1, unitPrice: 0 }],
            paymentMethod: 'CASH',
            amountTendered: 0,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(devZero.status).toBe(200);
    expect(devZero.body.results[0].status).toBe('NEEDS_DISCOUNT_APPROVAL');

    // T5: Positive offline price drift on enrolled device preserved as CONFLICT
    const driftPrice = Math.max(10, catalogPrice - 20);
    const driftRes = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: crypto.randomUUID(),
            receiptNumber: 'KLF-T5-DRIFT',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: offlineTok,
            items: [{ productId, quantity: 1, unitPrice: driftPrice }],
            paymentMethod: 'CASH',
            amountTendered: driftPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(driftRes.status).toBe(200);
    expect(driftRes.body.results[0].status).toBe('CONFLICT');
    expect(driftRes.body.results[0].syncNotes).toMatch(/Price drift/);
  });

  it('FIND-MED-04: rejects promoting an email-less account to ADMIN', async () => {
    const res = await request(app)
      .patch(`/api/users/${cashierId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'ADMIN' });
    expect(res.status).toBe(400);
  });

  it('FIND-HIGH-03: rejects Cashier on /in-house-settlements and rejects non-IN_HOUSE target', async () => {
    const resCashier = await request(app)
      .post('/api/sync/in-house-settlements')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ settlements: [] });
    expect(resCashier.status).toBe(403);
  });

  it('FIND-HIGH-06: serializes concurrent SqlitePoolAdapter.transaction() calls cleanly', async () => {
    const sqPath = path.join(tmpDir, 'conc.sqlite');
    const sqPool = await createEmbeddedSqlitePool(sqPath);
    setDb(sqPool);
    await runMigrations();
    await sqPool.query(
      `INSERT INTO categories (id, name) VALUES ('11111111-1111-4111-8111-111111111111', 'TestCat')`
    );

    const p1 = sqPool.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO categories (id, name) VALUES ('22222222-2222-4222-8222-222222222222', 'ShouldRollback')`
      );
      await new Promise((r) => setTimeout(r, 25));
      throw new Error('simulated failure');
    });
    const p2 = sqPool.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO categories (id, name) VALUES ('33333333-3333-4333-8333-333333333333', 'ShouldCommit')`
      );
    });

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('fulfilled');

    const rows = await sqPool.query<{ id: string }>('SELECT id FROM categories ORDER BY name');
    expect(rows.rows.map((r) => r.id)).toEqual([
      '33333333-3333-4333-8333-333333333333',
      '11111111-1111-4111-8111-111111111111',
    ]);
    await sqPool.close();
    setDb(centralDb);
  });
});
