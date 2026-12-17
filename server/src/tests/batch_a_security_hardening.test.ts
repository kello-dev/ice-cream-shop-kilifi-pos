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
import { signAuthToken } from '../middleware/auth.js';
import { signDiscountAuthToken } from '../utils/discountAuth.js';
import { signOfflineStaffAuthToken } from '../utils/offlineStaffAuth.js';
import { hashPassword } from '../utils/password.js';

describe('Batch A Security Hardening: SEC-01, SEC-02, SEC-03, SEC-05 & Input Validation', () => {
  let tmpDir: string;
  let centralDb: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminId: string;
  let adminToken: string;
  let managerId: string;
  let managerToken: string;
  let cashier1Id: string;
  let cashier1Token: string;
  let cashier2Id: string;
  let cashier2Token: string;
  let productId: string;
  let catalogPrice: number;
  let deviceId: string;
  let deviceToken: string;
  let cashier1OfflineTok: string;
  let managerOfflineTok: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-batch-a-'));
    process.env.USE_EMBEDDED_PG = 'true';
    process.env.USE_EMBEDDED_SQLITE = 'false';
    process.env.HYBRID_LOCAL_MODE = 'false';
    process.env.PGLITE_DATA_DIR = path.join(tmpDir, 'pgdata');
    process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test-batch-a-jwt-secret-that-is-at-least-64-characters-long-987654';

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

    managerId = crypto.randomUUID();
    const mgrHash = await hashPassword('ManagerPass!2026');
    await db.query(
      `INSERT INTO users (
         id, username, full_name, password_hash, role, is_active, token_version,
         can_manage_products, can_manage_inventory, can_authorize_discounts, can_manage_shifts
       ) VALUES ($1, 'batch_a_mgr', 'Batch A Manager', $2, 'MANAGER', TRUE, 1, TRUE, TRUE, TRUE, TRUE)`,
      [managerId, mgrHash]
    );
    managerToken = signAuthToken({ id: managerId, role: 'MANAGER', token_version: 1 });

    cashier1Id = crypto.randomUUID();
    cashier2Id = crypto.randomUUID();
    const cashHash = await hashPassword('CashierPass!2026');
    await db.query(
      `INSERT INTO users (id, username, full_name, password_hash, role, is_active, token_version)
       VALUES ($1, 'batch_a_c1', 'Cashier One', $3, 'CASHIER', TRUE, 1),
              ($2, 'batch_a_c2', 'Cashier Two', $3, 'CASHIER', TRUE, 1)`,
      [cashier1Id, cashier2Id, cashHash]
    );
    cashier1Token = signAuthToken({ id: cashier1Id, role: 'CASHIER', token_version: 1 });
    cashier2Token = signAuthToken({ id: cashier2Id, role: 'CASHIER', token_version: 1 });

    const prodRes = await db.query<{ id: string; base_price: string }>(
      `SELECT id, base_price FROM products WHERE is_active = TRUE AND base_price >= 50 LIMIT 1`
    );
    productId = prodRes.rows[0].id;
    catalogPrice = Number(prodRes.rows[0].base_price);

    // Ensure at least one ingredient with purchase_cost exists for SEC-05
    await db.query(
      `INSERT INTO ingredients (id, sku, name, category, purchase_unit, consumption_unit, pack_size, conversion_factor, purchase_cost, current_stock, is_active)
       VALUES ($1, 'ING-SEC05', 'Cream Base', 'Dairy', 'Litre', 'ml', 1, 1000, 450.5, 20, TRUE)
       ON CONFLICT (sku) DO NOTHING`,
      [crypto.randomUUID()]
    );

    const enroll = await request(app)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ deviceName: 'Batch A Terminal', terminalCode: 'BATCH-A-1' });
    expect(enroll.status).toBe(201);
    deviceId = enroll.body.deviceId;
    deviceToken = enroll.body.deviceToken;

    cashier1OfflineTok = signOfflineStaffAuthToken({
      userId: cashier1Id,
      deviceId,
      role: 'CASHIER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 86400_000),
    });
    managerOfflineTok = signOfflineStaffAuthToken({
      userId: managerId,
      deviceId,
      role: 'MANAGER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 86400_000),
    });
  });

  afterAll(async () => {
    await centralDb?.end?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('SEC-01: Offline Sync Price Authorization', () => {
    it('rejects CASHIER unitPrice: 0.01 and other below-catalog prices without authorization', async () => {
      // Bearer / PWA without device credentials: 0.01 -> ERROR
      const pwaPenny = await request(app)
        .post('/api/sync/transactions')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          transactions: [
            {
              clientTxId: crypto.randomUUID(),
              receiptNumber: 'KLF-SEC01-PWA-01',
              terminalId: 'WEB-POS',
              cashierId: cashier1Id,
              items: [{ productId, quantity: 1, unitPrice: 0.01 }],
              paymentMethod: 'CASH',
              amountTendered: 0.01,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(pwaPenny.status).toBe(200);
      expect(pwaPenny.body.results[0].status).toBe('ERROR');

      // Bearer / PWA without device credentials: catalogPrice - 20 -> ERROR
      const lowerPrice = Math.max(10, catalogPrice - 20);
      const pwaLower = await request(app)
        .post('/api/sync/transactions')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          transactions: [
            {
              clientTxId: crypto.randomUUID(),
              receiptNumber: 'KLF-SEC01-PWA-LOW',
              terminalId: 'WEB-POS',
              cashierId: cashier1Id,
              items: [{ productId, quantity: 1, unitPrice: lowerPrice }],
              paymentMethod: 'CASH',
              amountTendered: lowerPrice,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(pwaLower.status).toBe(200);
      expect(pwaLower.body.results[0].status).toBe('ERROR');

      // Trusted device: 0.01 and severe (< 50%) override without discountAuthToken -> NEEDS_DISCOUNT_APPROVAL
      const devPenny = await request(app)
        .post('/api/sync/transactions')
        .set('x-device-id', deviceId)
        .set('x-device-token', deviceToken)
        .send({
          transactions: [
            {
              clientTxId: crypto.randomUUID(),
              receiptNumber: 'KLF-SEC01-DEV-01',
              terminalId: 'BATCH-A-1',
              cashierId: cashier1Id,
              staffOfflineAuthToken: cashier1OfflineTok,
              items: [{ productId, quantity: 1, unitPrice: 0.01 }],
              paymentMethod: 'CASH',
              amountTendered: 0.01,
              soldAt: new Date().toISOString(),
            },
            {
              clientTxId: crypto.randomUUID(),
              receiptNumber: 'KLF-SEC01-DEV-5',
              terminalId: 'BATCH-A-1',
              cashierId: cashier1Id,
              staffOfflineAuthToken: cashier1OfflineTok,
              items: [{ productId, quantity: 1, unitPrice: 5 }],
              paymentMethod: 'CASH',
              amountTendered: 5,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(devPenny.status).toBe(200);
      expect(devPenny.body.results[0].status).toBe('NEEDS_DISCOUNT_APPROVAL');
      expect(devPenny.body.results[1].status).toBe('NEEDS_DISCOUNT_APPROVAL');
    });

    it('accepts valid manager-authorized discount, rejects expired/invalid token, and preserves idempotency', async () => {
      const txId = crypto.randomUUID();
      const discountedPrice = 10;
      const reduction = Number((catalogPrice - discountedPrice).toFixed(2));

      const authRes = await request(app)
        .post('/api/auth/authorize-discount')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          username: 'batch_a_mgr',
          password: 'ManagerPass!2026',
          targetType: 'SALE',
          clientTxId: txId,
          cashierId: cashier1Id,
          maxDiscountAmount: reduction,
        });
      expect([200, 201]).toContain(authRes.status);
      const validToken = authRes.body.discountAuthToken as string;

      // Invalid token -> rejected
      const badTokenRes = await request(app)
        .post('/api/sync/transactions')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          transactions: [
            {
              clientTxId: txId,
              receiptNumber: 'KLF-SEC01-BADTOK',
              terminalId: 'WEB-POS',
              cashierId: cashier1Id,
              discountAuthToken: 'invalid.jwt.token.value',
              items: [{ productId, quantity: 1, unitPrice: discountedPrice }],
              paymentMethod: 'CASH',
              amountTendered: discountedPrice,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(badTokenRes.body.results[0].status).toBe('ERROR');

      // Expired token -> rejected
      const expiredToken = signDiscountAuthToken({
        jti: crypto.randomUUID(),
        targetType: 'SALE',
        clientTxId: txId,
        cashierId: cashier1Id,
        authorizerId: managerId,
        maxDiscountAmount: reduction,
        expiresAt: new Date(Date.now() - 60_000),
      });
      const expRes = await request(app)
        .post('/api/sync/transactions')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          transactions: [
            {
              clientTxId: txId,
              receiptNumber: 'KLF-SEC01-EXPTOK',
              terminalId: 'WEB-POS',
              cashierId: cashier1Id,
              discountAuthToken: expiredToken,
              items: [{ productId, quantity: 1, unitPrice: discountedPrice }],
              paymentMethod: 'CASH',
              amountTendered: discountedPrice,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(expRes.body.results[0].status).toBe('ERROR');

      // Valid manager-authorized discount -> accepted (CONFLICT due to Price drift note or SYNCED)
      const okRes = await request(app)
        .post('/api/sync/transactions')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          transactions: [
            {
              clientTxId: txId,
              receiptNumber: 'KLF-SEC01-VALID-DISC',
              terminalId: 'WEB-POS',
              cashierId: cashier1Id,
              discountAuthToken: validToken,
              items: [{ productId, quantity: 1, unitPrice: discountedPrice }],
              paymentMethod: 'CASH',
              amountTendered: discountedPrice,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(okRes.status).toBe(200);
      expect(['SYNCED', 'CONFLICT']).toContain(okRes.body.results[0].status);

      // Duplicate clientTxId -> DEDUPLICATED
      const dupRes = await request(app)
        .post('/api/sync/transactions')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          transactions: [
            {
              clientTxId: txId,
              receiptNumber: 'KLF-SEC01-VALID-DISC',
              terminalId: 'WEB-POS',
              cashierId: cashier1Id,
              discountAuthToken: validToken,
              items: [{ productId, quantity: 1, unitPrice: discountedPrice }],
              paymentMethod: 'CASH',
              amountTendered: discountedPrice,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(dupRes.body.results[0].status).toBe('DEDUPLICATED');
    });

    it('allows ADMIN/MANAGER privileged discounts, normal full-price sales, and historical offline price after central price update', async () => {
      // Privileged MANAGER discount without discountAuthToken -> accepted
      const mgrRes = await request(app)
        .post('/api/sync/transactions')
        .set('x-device-id', deviceId)
        .set('x-device-token', deviceToken)
        .send({
          transactions: [
            {
              clientTxId: crypto.randomUUID(),
              receiptNumber: 'KLF-SEC01-MGR-PRIV',
              terminalId: 'BATCH-A-1',
              cashierId: managerId,
              staffOfflineAuthToken: managerOfflineTok,
              items: [{ productId, quantity: 1, unitPrice: 1 }],
              paymentMethod: 'CASH',
              amountTendered: 1,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(['SYNCED', 'CONFLICT']).toContain(mgrRes.body.results[0].status);

      // Full-price offline sale -> SYNCED
      const fullRes = await request(app)
        .post('/api/sync/transactions')
        .set('x-device-id', deviceId)
        .set('x-device-token', deviceToken)
        .send({
          transactions: [
            {
              clientTxId: crypto.randomUUID(),
              receiptNumber: 'KLF-SEC01-FULL',
              terminalId: 'BATCH-A-1',
              cashierId: cashier1Id,
              staffOfflineAuthToken: cashier1OfflineTok,
              items: [{ productId, quantity: 1, unitPrice: catalogPrice }],
              paymentMethod: 'CASH',
              amountTendered: catalogPrice,
              soldAt: new Date().toISOString(),
            },
          ],
        });
      expect(fullRes.body.results[0].status).toBe('SYNCED');

      // Historical price: product updated centrally AFTER soldAt on trusted device -> CONFLICT (preserved)
      const pastSoldAt = new Date(Date.now() - 3600_000).toISOString();
      await getDb().query('UPDATE products SET updated_at = NOW() WHERE id = $1', [productId]);
      const histPrice = Math.max(5, Number((catalogPrice * 0.4).toFixed(2)));
      const histRes = await request(app)
        .post('/api/sync/transactions')
        .set('x-device-id', deviceId)
        .set('x-device-token', deviceToken)
        .send({
          transactions: [
            {
              clientTxId: crypto.randomUUID(),
              receiptNumber: 'KLF-SEC01-HIST',
              terminalId: 'BATCH-A-1',
              cashierId: cashier1Id,
              staffOfflineAuthToken: cashier1OfflineTok,
              items: [{ productId, quantity: 1, unitPrice: histPrice }],
              paymentMethod: 'CASH',
              amountTendered: histPrice,
              soldAt: pastSoldAt,
            },
          ],
        });
      expect(histRes.body.results[0].status).toBe('CONFLICT');
      expect(histRes.body.results[0].syncNotes).toMatch(/Price drift/);
    });
  });

  describe('SEC-02: Shift Approval Bypass Prevention', () => {
    it('blocks MANAGER reconcile on PENDING_ADMIN_APPROVAL, enforces ADMIN + variance explanation, and allows Manager reconcile on already-approved CLOSED shift', async () => {
      const db = getDb();
      const pendingShiftId = crypto.randomUUID();
      await db.query(
        `INSERT INTO shifts (id, cashier_id, terminal_id, status, approval_status, opening_float, expected_closing_cash, actual_closing_cash, cash_variance, closed_at)
         VALUES ($1, $2, 'BATCH-A-1', 'PENDING_ADMIN_APPROVAL', 'PENDING_ADMIN_APPROVAL', 500, 500, 450, -50, NOW())`,
        [pendingShiftId, cashier1Id]
      );

      // CASHIER cannot reconcile -> 403
      const cashRec = await request(app)
        .post(`/api/shifts/${pendingShiftId}/reconcile`)
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({ notes: 'Cashier try' });
      expect(cashRec.status).toBe(403);

      // MANAGER cannot bypass PENDING_ADMIN_APPROVAL via /reconcile -> 403
      const mgrRec = await request(app)
        .post(`/api/shifts/${pendingShiftId}/reconcile`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ notes: 'Manager bypass try' });
      expect(mgrRec.status).toBe(403);

      // ADMIN reconciling PENDING_ADMIN_APPROVAL with variance and missing explanation -> 400
      const adminBadRec = await request(app)
        .post(`/api/shifts/${pendingShiftId}/reconcile`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notes: 'no' });
      expect(adminBadRec.status).toBe(400);

      // ADMIN approving with valid explanation -> 200
      const adminApprove = await request(app)
        .post(`/api/shifts/${pendingShiftId}/approve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ explanation: 'Verified till shortage with cashier' });
      expect(adminApprove.status).toBe(200);
      expect(adminApprove.body.shift.status).toBe('RECONCILED');
      expect(adminApprove.body.shift.approval_status).toBe('APPROVED');

      // Legitimate MANAGER reconciliation of an already-approved CLOSED shift -> 200
      const approvedClosedId = crypto.randomUUID();
      await db.query(
        `INSERT INTO shifts (id, cashier_id, terminal_id, status, approval_status, approved_by, approved_at, opening_float, expected_closing_cash, actual_closing_cash, cash_variance, closed_at)
         VALUES ($1, $2, 'BATCH-A-1', 'CLOSED', 'APPROVED', $3, NOW(), 500, 500, 500, 0, NOW())`,
        [approvedClosedId, cashier1Id, adminId]
      );
      const mgrLegitRec = await request(app)
        .post(`/api/shifts/${approvedClosedId}/reconcile`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ notes: 'Final filing' });
      expect(mgrLegitRec.status).toBe(200);
      const recCheck = await db.query<{ status: string }>('SELECT status FROM shifts WHERE id = $1', [approvedClosedId]);
      expect(recCheck.rows[0].status).toBe('RECONCILED');

      // Rejected shift cannot be reconciled -> 409
      const rejectedId = crypto.randomUUID();
      await db.query(
        `INSERT INTO shifts (id, cashier_id, terminal_id, status, approval_status, opening_float, expected_closing_cash, actual_closing_cash, cash_variance, closed_at)
         VALUES ($1, $2, 'BATCH-A-1', 'REJECTED', 'REJECTED', 500, 500, 400, -100, NOW())`,
        [rejectedId, cashier1Id]
      );
      const rejRec = await request(app)
        .post(`/api/shifts/${rejectedId}/reconcile`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notes: 'Try reconcile rejected' });
      expect(rejRec.status).toBe(409);
    });
  });

  describe('SEC-03: Offline Shift Ownership', () => {
    it('allows CASHIER own shift sync, blocks cross-cashier shift sync, allows MANAGER/ADMIN, and preserves idempotency', async () => {
      const c1ShiftId = crypto.randomUUID();
      const openEvtId = crypto.randomUUID();

      // CASHIER 1 opens own shift -> SYNCED
      const openRes = await request(app)
        .post('/api/sync/shifts')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          shifts: [
            {
              clientEventId: openEvtId,
              action: 'OPEN',
              shiftId: c1ShiftId,
              terminalId: 'WEB-POS',
              openingFloat: 500,
              openedAt: new Date().toISOString(),
            },
          ],
        });
      expect(openRes.status).toBe(200);
      expect(openRes.body.results[0].status).toBe('SYNCED');

      // Duplicate open event -> DEDUPLICATED
      const dupOpen = await request(app)
        .post('/api/sync/shifts')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          shifts: [
            {
              clientEventId: openEvtId,
              action: 'OPEN',
              shiftId: c1ShiftId,
              terminalId: 'WEB-POS',
              openingFloat: 500,
              openedAt: new Date().toISOString(),
            },
          ],
        });
      expect(dupOpen.body.results[0].status).toBe('DEDUPLICATED');

      // CASHIER 2 tries CASH_MOVEMENT and CLOSE on CASHIER 1's shift -> ERROR
      const crossMove = await request(app)
        .post('/api/sync/shifts')
        .set('Authorization', `Bearer ${cashier2Token}`)
        .send({
          shifts: [
            {
              clientEventId: crypto.randomUUID(),
              action: 'CASH_MOVEMENT',
              shiftId: c1ShiftId,
              type: 'PAYOUT',
              amount: 50,
              reason: 'Hijack',
            },
            {
              clientEventId: crypto.randomUUID(),
              action: 'CLOSE',
              shiftId: c1ShiftId,
              actualClosingCash: 500,
            },
          ],
        });
      expect(crossMove.status).toBe(200);
      expect(crossMove.body.results[0].status).toBe('ERROR');
      expect(crossMove.body.results[1].status).toBe('ERROR');

      // Nonexistent shiftId -> ERROR
      const missingShift = await request(app)
        .post('/api/sync/shifts')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          shifts: [
            {
              clientEventId: crypto.randomUUID(),
              action: 'CLOSE',
              shiftId: crypto.randomUUID(),
              actualClosingCash: 500,
            },
          ],
        });
      expect(missingShift.body.results[0].status).toBe('ERROR');

      // MANAGER (with can_manage_shifts) records movement on CASHIER 1's shift -> SYNCED
      const mgrMove = await request(app)
        .post('/api/sync/shifts')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          shifts: [
            {
              clientEventId: crypto.randomUUID(),
              action: 'CASH_MOVEMENT',
              shiftId: c1ShiftId,
              type: 'FLOAT_TOPUP',
              amount: 100,
              reason: 'Manager float topup',
            },
          ],
        });
      expect(mgrMove.body.results[0].status).toBe('SYNCED');

      // CASHIER 1 closes own shift -> SYNCED
      const c1Close = await request(app)
        .post('/api/sync/shifts')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          shifts: [
            {
              clientEventId: crypto.randomUUID(),
              action: 'CLOSE',
              shiftId: c1ShiftId,
              actualClosingCash: 600,
              closedAt: new Date().toISOString(),
            },
          ],
        });
      expect(c1Close.body.results[0].status).toBe('SYNCED');
    });
  });

  describe('SEC-05: Wholesale Ingredient Cost Disclosure', () => {
    it('includes ingredients.purchase_cost for ADMIN/MANAGER and omits it for CASHIER and device-only snapshots', async () => {
      const adminSnap = await request(app)
        .get('/api/sync/snapshot')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminSnap.status).toBe(200);
      expect(adminSnap.body.ingredients.length).toBeGreaterThan(0);
      expect(adminSnap.body.ingredients[0].purchase_cost).toBeDefined();

      const mgrSnap = await request(app)
        .get('/api/sync/snapshot')
        .set('Authorization', `Bearer ${managerToken}`);
      expect(mgrSnap.status).toBe(200);
      expect(mgrSnap.body.ingredients[0].purchase_cost).toBeDefined();

      const cashSnap = await request(app)
        .get('/api/sync/snapshot')
        .set('Authorization', `Bearer ${cashier1Token}`);
      expect(cashSnap.status).toBe(200);
      expect(cashSnap.body.ingredients.length).toBeGreaterThan(0);
      expect(cashSnap.body.ingredients[0].name).toBeDefined();
      expect(cashSnap.body.ingredients[0].purchase_cost).toBeUndefined();

      const devSnap = await request(app)
        .get('/api/sync/snapshot')
        .set('x-device-id', deviceId)
        .set('x-device-token', deviceToken);
      expect(devSnap.status).toBe(200);
      expect(devSnap.body.ingredients[0].name).toBeDefined();
      expect(devSnap.body.ingredients[0].purchase_cost).toBeUndefined();
    });
  });

  describe('Phase 5: Boundary Input Validation (UUIDs & Dates)', () => {
    it('returns 400 for malformed UUIDs, invalid dates, and inverted date ranges, while preserving valid & empty optional queries', async () => {
      // Invalid UUIDs -> 400
      const badSalesCashier = await request(app)
        .get('/api/sales?cashierId=not-a-uuid')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badSalesCashier.status).toBe(400);

      const badProdPatch = await request(app)
        .patch('/api/catalog/products/bad-uuid')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'X' });
      expect(badProdPatch.status).toBe(400);

      const badFlavPatch = await request(app)
        .patch('/api/catalog/flavours/bad-uuid')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'X' });
      expect(badFlavPatch.status).toBe(400);

      // Valid UUID -> 200
      const okSalesCashier = await request(app)
        .get(`/api/sales?cashierId=${cashier1Id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(okSalesCashier.status).toBe(200);

      // Invalid dates & inverted ranges -> 400
      const badExpRepDate = await request(app)
        .get('/api/expenditures/reports?from=not-a-date')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badExpRepDate.status).toBe(400);

      const badExpRepRange = await request(app)
        .get('/api/expenditures/reports?from=2026-12-20&to=2026-12-10')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badExpRepRange.status).toBe(400);

      const badSalesRange = await request(app)
        .get('/api/sales?from=2026-12-20&to=2026-12-10')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badSalesRange.status).toBe(400);

      // Valid range & optional empty params -> 200
      const okExpRep = await request(app)
        .get('/api/expenditures/reports?from=2026-12-01&to=2026-12-31')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(okExpRep.status).toBe(200);

      const emptyExpRep = await request(app)
        .get('/api/expenditures/reports?from=&to=')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(emptyExpRep.status).toBe(200);

      // Cashier still blocked from /api/expenditures/reports -> 403
      const cashExpRep = await request(app)
        .get('/api/expenditures/reports')
        .set('Authorization', `Bearer ${cashier1Token}`);
      expect(cashExpRep.status).toBe(403);
    });
  });
});
