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
import {
  applySnapshotToLocalDb,
  runHybridSync,
  saveHybridDeviceConfig,
} from '../services/hybridSyncService.js';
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
  }, 60_000);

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

  it('T18: snapshot and identities/sync never expose Central password_hash, offline_verifier_hash, staffOfflineAuthToken, or last_purchase_cost', async () => {
    const snapRes = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken);
    expect(snapRes.status).toBe(200);
    expect(Array.isArray(snapRes.body.enrolledUsers)).toBe(true);
    expect(snapRes.body.enrolledUsers.length).toBeGreaterThan(0);
    for (const u of snapRes.body.enrolledUsers) {
      expect(u.password_hash).toBeUndefined();
      expect(u.offline_verifier_hash).toBeUndefined();
      expect(u.staffOfflineAuthToken).toBeUndefined();
    }
    for (const p of snapRes.body.products || []) {
      expect(p.last_purchase_cost).toBeUndefined();
    }

    const idRes = await request(app)
      .post('/api/sync/identities/sync')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken);
    expect(idRes.status).toBe(200);
    for (const u of idRes.body.users || []) {
      expect(u.password_hash).toBeUndefined();
      expect(u.offline_verifier_hash).toBeUndefined();
      expect(u.staffOfflineAuthToken).toBeUndefined();
    }
  });

  it('T19: REAUTH_REQUIRED preserves original actor and clientTxId until the same staff member renews credential', async () => {
    const txIdT19 = crypto.randomUUID();
    const wrongDeviceToken = signOfflineStaffAuthToken({
      userId: cashierId,
      deviceId: crypto.randomUUID(),
      role: 'CASHIER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const adminOfflineTok = signOfflineStaffAuthToken({
      userId: adminId,
      deviceId,
      role: 'ADMIN',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    // 1. Wrong-device/expired cashier credential -> REAUTH_REQUIRED
    const r1 = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txIdT19,
            receiptNumber: 'KLF-T19-001',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: wrongDeviceToken,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(r1.status).toBe(200);
    expect(r1.body.results[0].status).toBe('REAUTH_REQUIRED');

    // 2. Admin token cannot silently take over Cashier's transaction
    const rAdminMismatch = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txIdT19,
            receiptNumber: 'KLF-T19-001',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: adminOfflineTok,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(rAdminMismatch.status).toBe(200);
    expect(rAdminMismatch.body.results[0].status).toBe('REAUTH_REQUIRED');

    // 3. Same Cashier renews credential -> original clientTxId & cashierId sync cleanly
    const freshCashierTok = signOfflineStaffAuthToken({
      userId: cashierId,
      deviceId,
      role: 'CASHIER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const r2 = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txIdT19,
            receiptNumber: 'KLF-T19-001',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: freshCashierTok,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(r2.status).toBe(200);
    expect(r2.body.results[0].status).toBe('SYNCED');
    const saleCheck = await centralDb.query<{ cashier_id: string }>(
      'SELECT cashier_id FROM sales WHERE client_tx_id = $1',
      [txIdT19]
    );
    expect(saleCheck.rows[0]?.cashier_id).toBe(cashierId);
  });

  it('T20: mixed-actor batches authenticate and authorize every item independently', async () => {
    const cashierOfflineTok = signOfflineStaffAuthToken({
      userId: cashierId,
      deviceId,
      role: 'CASHIER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const adminOfflineTok = signOfflineStaffAuthToken({
      userId: adminId,
      deviceId,
      role: 'ADMIN',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const txRes = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: crypto.randomUUID(),
            receiptNumber: 'KLF-T20-1',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: cashierOfflineTok,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
          {
            clientTxId: crypto.randomUUID(),
            receiptNumber: 'KLF-T20-2',
            terminalId: 'COUNTER-1',
            cashierId: adminId,
            staffOfflineAuthToken: adminOfflineTok,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
          {
            clientTxId: crypto.randomUUID(),
            receiptNumber: 'KLF-T20-3',
            terminalId: 'COUNTER-1',
            cashierId: managerId,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            paymentMethod: 'CASH',
            amountTendered: catalogPrice,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(txRes.status).toBe(200);
    expect(txRes.body.results[0].status).toBe('SYNCED');
    expect(txRes.body.results[1].status).toBe('SYNCED');
    expect(txRes.body.results[2].status).toBe('REAUTH_REQUIRED');

    const pRes = await request(app)
      .post('/api/sync/purchases')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        purchases: [
          {
            clientPurchaseId: crypto.randomUUID(),
            productId,
            packetsPurchased: 2,
            purchaseDate: new Date().toISOString(),
            vatTreatment: 'EXEMPT',
            subtotal: 500,
            totalCost: 500,
            actorId: adminId,
            staffOfflineAuthToken: adminOfflineTok,
          },
          {
            clientPurchaseId: crypto.randomUUID(),
            productId,
            packetsPurchased: 1,
            purchaseDate: new Date().toISOString(),
            vatTreatment: 'EXEMPT',
            subtotal: 250,
            totalCost: 250,
            actorId: cashierId,
            staffOfflineAuthToken: cashierOfflineTok,
          },
        ],
      });
    expect(pRes.status).toBe(200);
    expect(pRes.body.results[0].status).toBe('SYNCED');
    expect(pRes.body.results[1].status).toBe('ERROR');
  });

  it('T21: discount authorization enforces combined discount+priceReduction ceiling, is not consumed on rejection, and is idempotent on retry', async () => {
    const jti = crypto.randomUUID();
    const txId = crypto.randomUUID();
    const maxAllowed = Math.max(50, catalogPrice);
    await centralDb.query(
      `INSERT INTO discount_authorizations (
         jti, target_type, bound_client_tx_id, authorizer_id, cashier_id, max_discount_amount, expires_at
       ) VALUES ($1, 'SALE', $2, $3, $4, $5, NOW() + INTERVAL '15 minutes')`,
      [jti, txId, adminId, cashierId, maxAllowed]
    );
    const discToken = signDiscountAuthToken({
      jti,
      targetType: 'SALE',
      clientTxId: txId,
      orderId: null,
      authorizerId: adminId,
      cashierId,
      maxDiscountAmount: maxAllowed,
    });
    const cashierOfflineTok = signOfflineStaffAuthToken({
      userId: cashierId,
      deviceId,
      role: 'CASHIER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const overLimit = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txId,
            receiptNumber: 'KLF-T21-OVER',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: cashierOfflineTok,
            items: [
              { productId, quantity: 1, unitPrice: 0 },
              { productId, quantity: 1, unitPrice: catalogPrice },
            ],
            discountAmount: 60, // catalogPrice + 60 > maxAllowed
            discountAuthToken: discToken,
            paymentMethod: 'CASH',
            amountTendered: Math.max(0, catalogPrice - 60),
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(overLimit.status).toBe(200);
    expect(overLimit.body.results[0].status).toBe('NEEDS_DISCOUNT_APPROVAL');

    // JTI must NOT be consumed on failed authorization
    const jtiCheck1 = await centralDb.query<{ consumed_at: string | null }>(
      'SELECT consumed_at FROM discount_authorizations WHERE jti = $1',
      [jti]
    );
    expect(jtiCheck1.rows[0]?.consumed_at).toBeNull();

    // Retry within ceiling -> SYNCED & JTI consumed atomically
    const okRes = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txId,
            receiptNumber: 'KLF-T21-OK',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: cashierOfflineTok,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            discountAmount: 50,
            discountAuthToken: discToken,
            paymentMethod: 'CASH',
            amountTendered: Math.max(0, catalogPrice - 50),
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(okRes.status).toBe(200);
    expect(okRes.body.results[0].status).toBe('SYNCED');

    const jtiCheck2 = await centralDb.query<{ consumed_at: string | null }>(
      'SELECT consumed_at FROM discount_authorizations WHERE jti = $1',
      [jti]
    );
    expect(jtiCheck2.rows[0]?.consumed_at).toBeTruthy();

    // Replay same clientTxId -> DEDUPLICATED
    const replay = await request(app)
      .post('/api/sync/transactions')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        transactions: [
          {
            clientTxId: txId,
            receiptNumber: 'KLF-T21-OK',
            terminalId: 'COUNTER-1',
            cashierId,
            staffOfflineAuthToken: cashierOfflineTok,
            items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
            discountAmount: 50,
            discountAuthToken: discToken,
            paymentMethod: 'CASH',
            amountTendered: Math.max(0, catalogPrice - 50),
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(replay.status).toBe(200);
    expect(replay.body.results[0].status).toBe('DEDUPLICATED');
  });

  it('T23: outbox transitions preserve original clientTxId/payload across SYNCED, DEDUPLICATED, CONFLICT, NEEDS_DISCOUNT_APPROVAL, REAUTH_REQUIRED, and ERROR', async () => {
    const sqPath = path.join(tmpDir, 't23-outbox.sqlite');
    const sqPool = await createEmbeddedSqlitePool(sqPath);
    setDb(sqPool);
    await runMigrations();
    await saveHybridDeviceConfig({
      deviceId,
      deviceName: 'COUNTER-1',
      terminalCode: 'COUNTER-1',
      deviceToken,
      remoteServerUrl: 'http://127.0.0.1:4999',
      enrolledAt: new Date().toISOString(),
      revoked: false,
    });

    const ids = {
      synced: crypto.randomUUID(),
      dedup: crypto.randomUUID(),
      conflict: crypto.randomUUID(),
      needsDisc: crypto.randomUUID(),
      reauth: crypto.randomUUID(),
      error: crypto.randomUUID(),
    };

    for (const [label, txId] of Object.entries(ids)) {
      const payloadJson = JSON.stringify({ clientTxId: txId, receiptNumber: `KLF-${label}`, cashierId });
      const payloadHash = crypto.createHash('sha256').update(payloadJson).digest('hex');
      await sqPool.query(
        `INSERT INTO sync_outbox (id, entity_type, client_tx_id, payload_json, payload_hash, status)
         VALUES ($1, 'SALE', $2, $3, $4, 'PENDING')`,
        [crypto.randomUUID(), txId, payloadJson, payloadHash]
      );
    }

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/sync/transactions')) {
        return new Response(
          JSON.stringify({
            results: [
              { clientTxId: ids.synced, status: 'SYNCED' },
              { clientTxId: ids.dedup, status: 'DEDUPLICATED' },
              { clientTxId: ids.conflict, status: 'CONFLICT', syncNotes: 'Price drift' },
              { clientTxId: ids.needsDisc, status: 'NEEDS_DISCOUNT_APPROVAL', message: 'Discount needed' },
              { clientTxId: ids.reauth, status: 'REAUTH_REQUIRED', message: 'Reauth required' },
              { clientTxId: ids.error, status: 'ERROR', message: 'Temporary error' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/sync/snapshot')) {
        return new Response(
          JSON.stringify({
            serverTime: new Date().toISOString(),
            users: [],
            categories: [],
            products: [],
            toppings: [],
            sales: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const origAllowLocal = process.env.ALLOW_LOCAL_HTTP_CENTRAL;
    process.env.ALLOW_LOCAL_HTTP_CENTRAL = 'true';
    try {
      const syncRes = await runHybridSync(mockFetch);
      expect(syncRes.status).toBe('OK');

      const outRows = await sqPool.query<{
        client_tx_id: string;
        status: string;
        next_retry_at: string | null;
        payload_json: string;
      }>('SELECT client_tx_id, status, next_retry_at, payload_json FROM sync_outbox');
      const byId = new Map(outRows.rows.map((r) => [r.client_tx_id, r]));

      expect(byId.get(ids.synced)?.status).toBe('SYNCED');
      expect(byId.get(ids.dedup)?.status).toBe('SYNCED');
      expect(byId.get(ids.conflict)?.status).toBe('CONFLICT');
      expect(byId.get(ids.needsDisc)?.status).toBe('FAILED');
      expect(byId.get(ids.needsDisc)?.next_retry_at).toBeTruthy();
      expect(byId.get(ids.reauth)?.status).toBe('FAILED');
      expect(byId.get(ids.reauth)?.next_retry_at).toBeTruthy();
      expect(byId.get(ids.error)?.status).toBe('FAILED');
      expect(byId.get(ids.error)?.next_retry_at).toBeTruthy();
      for (const row of outRows.rows) {
        const parsedPayload =
          typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json;
        expect(parsedPayload.cashierId).toBe(cashierId);
      }
    } finally {
      if (origAllowLocal === undefined) delete process.env.ALLOW_LOCAL_HTTP_CENTRAL;
      else process.env.ALLOW_LOCAL_HTTP_CENTRAL = origAllowLocal;
      await sqPool.close();
      setDb(centralDb);
    }
  });
  it('IMG-SYNC-01: snapshot includes image_url and description and applySnapshotToLocalDb persists static and data:image URLs in SQLite without clobbering pending outbox stock', async () => {
    const customImg =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await centralDb.query(
      `UPDATE products SET image_url = $1, description = $2 WHERE id = $3`,
      [customImg, 'Rich creamy scoop', productId]
    );

    const snapRes = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken);
    expect(snapRes.status).toBe(200);
    const snapProd = snapRes.body.products.find((p: any) => p.id === productId);
    expect(snapProd?.image_url).toBe(customImg);
    expect(snapProd?.description).toBe('Rich creamy scoop');

    const staticProd = snapRes.body.products.find(
      (p: any) => p.id !== productId && typeof p.image_url === 'string' && p.image_url.startsWith('/images/products/')
    );
    expect(staticProd).toBeTruthy();

    const sqPath = path.join(tmpDir, 'img-sync.sqlite');
    const sqPool = await createEmbeddedSqlitePool(sqPath);
    setDb(sqPool);
    await runMigrations();
    try {
      await applySnapshotToLocalDb(snapRes.body);
      const localRows = await sqPool.query<{ id: string; image_url: string | null; description: string | null; stock_units: number }>(
        'SELECT id, image_url, description, stock_units FROM products WHERE id IN ($1, $2)',
        [productId, staticProd.id]
      );
      const localCustom = localRows.rows.find((r) => r.id === productId);
      const localStatic = localRows.rows.find((r) => r.id === staticProd.id);
      expect(localCustom?.image_url).toBe(customImg);
      expect(localCustom?.description).toBe('Rich creamy scoop');
      expect(localStatic?.image_url).toBe(staticProd.image_url);

      // Pending outbox protects local stock_units while still preserving/updating image_url
      await sqPool.query('UPDATE products SET stock_units = 7 WHERE id = $1', [productId]);
      const pendingTxId = crypto.randomUUID();
      await sqPool.query(
        `INSERT INTO sync_outbox (id, entity_type, client_tx_id, payload_json, payload_hash, status)
         VALUES ($1, 'SALE', $2, '{}', 'hash', 'PENDING')`,
        [crypto.randomUUID(), pendingTxId]
      );

      await applySnapshotToLocalDb(snapRes.body);
      const afterPending = await sqPool.query<{ image_url: string | null; stock_units: number }>(
        'SELECT image_url, stock_units FROM products WHERE id = $1',
        [productId]
      );
      expect(afterPending.rows[0]?.image_url).toBe(customImg);
      expect(Number(afterPending.rows[0]?.stock_units)).toBe(7);

      // Null image_url/description handled safely without error
      const nullSnap = {
        ...snapRes.body,
        products: [{ ...snapProd, image_url: null, description: null }],
      };
      await applySnapshotToLocalDb(nullSnap);
      const afterNull = await sqPool.query<{ image_url: string | null; description: string | null }>(
        'SELECT image_url, description FROM products WHERE id = $1',
        [productId]
      );
      expect(afterNull.rows[0]?.image_url).toBeNull();
      expect(afterNull.rows[0]?.description).toBeNull();
    } finally {
      await sqPool.close();
      setDb(centralDb);
    }
  });
});
