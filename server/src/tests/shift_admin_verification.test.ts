import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { DbExecutor, DbPool, QueryResult, setDb } from '../db/pool.js';
import { runMigrations } from '../db/migrate.js';
import { seedDatabase } from '../db/seed.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { env } from '../config/env.js';
import { signOfflineStaffAuthToken } from '../utils/offlineStaffAuth.js';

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

describe('Admin Shift Verification and Approval', () => {
  let pg: PGlite;
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let managerToken: string;
  let cashierToken: string;
  let adminId: string;
  let cashierId: string;
  let productId: string;
  let productPrice: number;
  let tmpDir: string;

  beforeAll(async () => {
    env.jwtSecret = 'test_jwt_secret_for_shift_verification_32chars';
    env.hybridMode = false;

    pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await runMigrations(db);
    await seedDatabase(db);

    app = createApp();

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: env.seedAdminUsername, password: env.seedAdminPassword });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.token;
    adminId = adminLogin.body.user.id;

    const cashierCreate = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'shift_cashier',
        full_name: 'Shift Cashier',
        role: 'CASHIER',
        password: 'CashierPassword123!',
      });
    expect(cashierCreate.status).toBe(201);
    cashierId = cashierCreate.body.user.id;

    const mgrCreate = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'shift_manager',
        full_name: 'Shift Manager',
        role: 'MANAGER',
        password: 'ManagerPassword123!',
        can_manage_shifts: true,
      });
    expect(mgrCreate.status).toBe(201);

    const cashierLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'shift_cashier', password: 'CashierPassword123!' });
    expect(cashierLogin.status).toBe(200);
    cashierToken = cashierLogin.body.token;

    const mgrLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'shift_manager', password: 'ManagerPassword123!' });
    expect(mgrLogin.status).toBe(200);
    managerToken = mgrLogin.body.token;

    const prodRes = await db.query<{ id: string; base_price: string }>(
      `SELECT id, base_price FROM products WHERE is_active = TRUE LIMIT 1`
    );
    productId = prodRes.rows[0].id;
    productPrice = Number(prodRes.rows[0].base_price);
    await db.query(`UPDATE products SET stock_units = 500 WHERE id = $1`, [productId]);

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilifi-shift-test-'));
  }, 120_000);

  afterAll(async () => {
    await db.close();
    if (tmpDir) {
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows file lock on temp dir cleanup
      }
    }
  });

  it('1 & 5 & 6: balanced shift closes as PENDING_ADMIN_APPROVAL, blocks cashier/manager approval, and allows Admin approval', async () => {
    const openRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 1000, terminalId: 'WEB-POS-1' });
    expect(openRes.status).toBe(201);
    const shiftId = openRes.body.shift.id;

    const closeRes = await request(app)
      .post(`/api/shifts/${shiftId}/close`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ actualClosingCash: 1000, closingNotes: 'Balanced drawer' });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.shift.status).toBe('PENDING_ADMIN_APPROVAL');
    expect(closeRes.body.shift.approval_status).toBe('PENDING_ADMIN_APPROVAL');
    expect(closeRes.body.shift.cash_variance).toBe(0);

    // Cashier cannot edit submitted figures or add movements after close
    const editRes = await request(app)
      .post(`/api/shifts/${shiftId}/close`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ actualClosingCash: 500 });
    expect(editRes.status).toBe(409);

    const movAfterClose = await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ type: 'PAYOUT', amount: 50, reason: 'Attempt after close' });
    expect(movAfterClose.status).toBe(400);

    // 5: Cashier cannot approve their own shift
    const selfApprove = await request(app)
      .post(`/api/shifts/${shiftId}/approve`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ explanation: 'Self approve' });
    expect(selfApprove.status).toBe(403);

    // 6: Manager (non-Admin) cannot approve or reject via Admin approval endpoints
    const mgrApprove = await request(app)
      .post(`/api/shifts/${shiftId}/approve`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ explanation: 'Manager approve' });
    expect(mgrApprove.status).toBe(403);

    const mgrReject = await request(app)
      .post(`/api/shifts/${shiftId}/reject`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ reason: 'Manager reject' });
    expect(mgrReject.status).toBe(403);

    // 1: Admin approves balanced shift without mandatory explanation
    const approveRes = await request(app)
      .post(`/api/shifts/${shiftId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.shift.status).toBe('RECONCILED');
    expect(approveRes.body.shift.approval_status).toBe('APPROVED');
    expect(approveRes.body.shift.approved_by).toBe(adminId);

    const audit = await db.query(
      `SELECT action, actor_id FROM audit_logs WHERE entity_id = $1 AND action = 'SHIFT_APPROVED'`,
      [shiftId]
    );
    expect(audit.rows.length).toBe(1);
    expect(audit.rows[0].actor_id).toBe(adminId);
  });

  it('2: shortage approval requires mandatory explanation and preserves shortage figures', async () => {
    const openRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 500, terminalId: 'WEB-POS-1' });
    expect(openRes.status).toBe(201);
    const shiftId = openRes.body.shift.id;

    const closeRes = await request(app)
      .post(`/api/shifts/${shiftId}/close`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ actualClosingCash: 350 });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.shift.cash_variance).toBe(-150);

    const noExpl = await request(app)
      .post(`/api/shifts/${shiftId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(noExpl.status).toBe(400);

    const withExpl = await request(app)
      .post(`/api/shifts/${shiftId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ explanation: 'Cashier miscounted 150 note; verified with supervisor' });
    expect(withExpl.status).toBe(200);
    expect(Number(withExpl.body.shift.cash_variance)).toBe(-150);
    expect(withExpl.body.shift.approval_notes).toBe('Cashier miscounted 150 note; verified with supervisor');
  });

  it('3: overage approval requires mandatory explanation and preserves overage figures', async () => {
    const openRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 500, terminalId: 'WEB-POS-1' });
    expect(openRes.status).toBe(201);
    const shiftId = openRes.body.shift.id;

    const closeRes = await request(app)
      .post(`/api/shifts/${shiftId}/close`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ actualClosingCash: 620 });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.shift.cash_variance).toBe(120);

    const noExpl = await request(app)
      .post(`/api/shifts/${shiftId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ explanation: 'ok' });
    expect(noExpl.status).toBe(400);

    const withExpl = await request(app)
      .post(`/api/shifts/${shiftId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ explanation: 'Extra float coins left in drawer from prior day' });
    expect(withExpl.status).toBe(200);
    expect(Number(withExpl.body.shift.cash_variance)).toBe(120);
    expect(withExpl.body.shift.approval_status).toBe('APPROVED');
  });

  it('4: rejection requires reason, preserves original closure figures, and does not reopen shift', async () => {
    const openRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 400, terminalId: 'WEB-POS-1' });
    expect(openRes.status).toBe(201);
    const shiftId = openRes.body.shift.id;

    await request(app)
      .post(`/api/shifts/${shiftId}/close`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ actualClosingCash: 250, closingNotes: 'Cashier initial count' });

    const missingReason = await request(app)
      .post(`/api/shifts/${shiftId}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(missingReason.status).toBe(400);

    const rejectRes = await request(app)
      .post(`/api/shifts/${shiftId}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Recount drawer with supervisor before approval' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.shift.status).toBe('REJECTED');
    expect(rejectRes.body.shift.approval_status).toBe('REJECTED');
    expect(Number(rejectRes.body.shift.expected_closing_cash)).toBe(400);
    expect(Number(rejectRes.body.shift.actual_closing_cash)).toBe(250);
    expect(Number(rejectRes.body.shift.cash_variance)).toBe(-150);
    expect(rejectRes.body.shift.rejected_by).toBe(adminId);
  });

  it('7 & 8 & 9: calculates expected physical cash with split payments, M-Pesa/IN_HOUSE exclusion, refunds, and cash movements', async () => {
    const openRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 1000, terminalId: 'WEB-POS-1' });
    expect(openRes.status).toBe(201);
    const shiftId = openRes.body.shift.id;

    // Cash movements: +500 float topup, -200 payout, -100 withdrawal => net +200
    await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ type: 'FLOAT_TOPUP', amount: 500, reason: 'Change coins' });
    await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ type: 'PAYOUT', amount: 200, reason: 'Ice delivery' });
    await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ type: 'WITHDRAWAL', amount: 100, reason: 'Safe drop' });

    // Sale 1: Pure CASH sale (qty 2)
    const sale1Amt = Number((productPrice * 2).toFixed(2));
    const s1 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WEB-POS-1',
        shiftId,
        items: [{ productId, quantity: 2 }],
        payments: [{ method: 'CASH', amount: sale1Amt }],
      });
    expect(s1.status).toBe(201);

    // Sale 2: Split CASH (100) + MPESA (rest)
    const sale2Total = Number((productPrice * 2).toFixed(2));
    const splitCash = Math.min(100, sale2Total - 1);
    const splitMpesa = Number((sale2Total - splitCash).toFixed(2));
    const s2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WEB-POS-1',
        shiftId,
        items: [{ productId, quantity: 2 }],
        payments: [
          { method: 'CASH', amount: splitCash },
          { method: 'MPESA', amount: splitMpesa, mpesaMode: 'PAYBILL_MANUAL', transactionReference: `MP-${Date.now()}` },
        ],
      });
    expect(s2.status).toBe(201);

    // Sale 3: Unpaid IN_HOUSE sale (must be excluded from physical cash)
    const s3 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WEB-POS-1',
        shiftId,
        items: [{ productId, quantity: 1 }],
        payments: [{ method: 'IN_HOUSE', amount: productPrice, inHousePerson: 'Staff Test', inHouseStatus: 'UNPAID' }],
      });
    expect(s3.status).toBe(201);

    // Sale 4: CASH sale that gets REFUNDED by Admin
    const s4 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WEB-POS-1',
        shiftId,
        items: [{ productId, quantity: 1 }],
        payments: [{ method: 'CASH', amount: productPrice }],
      });
    expect(s4.status).toBe(201);
    const refundRes = await request(app)
      .post(`/api/sales/${s4.body.sale.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Customer returned order' });
    expect(refundRes.status).toBe(200);

    // Expected physical cash: 1000 (float) + sale1Amt + splitCash + productPrice (gross) - productPrice (refund) + 200 (net mov)
    const expectedCash = Number((1000 + sale1Amt + splitCash + 200).toFixed(2));
    const closeRes = await request(app)
      .post(`/api/shifts/${shiftId}/close`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ actualClosingCash: expectedCash });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.shift.expected_closing_cash).toBe(expectedCash);
    expect(closeRes.body.shift.cash_variance).toBe(0);
    expect(closeRes.body.shift.cash_refunds).toBe(productPrice);
  });

  it('10 & 11 & 12: offline SQLite shift closure syncs as PENDING_ADMIN_APPROVAL, deduplicates retries, and preserves legacy shifts', async () => {
    // 12: Legacy CLOSED / RECONCILED shifts remain valid
    const legacyShiftId = uuidv4();
    await db.query(
      `INSERT INTO shifts (id, cashier_id, terminal_id, status, opening_float, actual_closing_cash, expected_closing_cash, cash_variance)
       VALUES ($1, $2, 'LEGACY-1', 'RECONCILED', 500, 500, 500, 0)`,
      [legacyShiftId, cashierId]
    );
    const listRes = await request(app)
      .get('/api/shifts')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.shifts.some((s: any) => s.id === legacyShiftId && s.status === 'RECONCILED')).toBe(true);

    // SQLite offline shift closure schema test
    const sqlitePath = path.join(tmpDir, 'offline-shift.sqlite');
    const sqliteDb = await createEmbeddedSqlitePool(sqlitePath);
    await runMigrations(sqliteDb);
    await sqliteDb.query(
      `INSERT INTO users (id, username, full_name, password_hash, role, is_active)
       VALUES ($1, 'offline_cashier', 'Offline Cashier', 'hash', 'CASHIER', 1)`,
      [cashierId]
    );
    const offShiftId = uuidv4();
    await sqliteDb.query(
      `INSERT INTO shifts (id, cashier_id, terminal_id, status, opening_float, expected_closing_cash, actual_closing_cash, cash_variance, approval_status)
       VALUES ($1, $2, 'COUNTER-1', 'PENDING_ADMIN_APPROVAL', 500, 500, 500, 0, 'PENDING_ADMIN_APPROVAL')`,
      [offShiftId, cashierId]
    );
    const offCheck = await sqliteDb.query(`SELECT status, approval_status FROM shifts WHERE id = $1`, [offShiftId]);
    expect(offCheck.rows[0].status).toBe('PENDING_ADMIN_APPROVAL');
    await sqliteDb.close();

    // Sync OPEN + CLOSE from offline terminal to Central
    const deviceId = uuidv4();
    const deviceToken = 'sync_device_token_for_shift_test';
    const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
    await db.query(
      `INSERT INTO pos_devices (id, device_name, terminal_code, device_token_hash, enrolled_by, is_active)
       VALUES ($1, 'COUNTER-1', 'COUNTER-1', $2, $3, TRUE)`,
      [deviceId, tokenHash, adminId]
    );
    await db.query(
      `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at)
       VALUES ($1, $2, 'test_verifier', $3)`,
      [deviceId, cashierId, new Date(Date.now() + 3600_000).toISOString()]
    );

    const staffToken = signOfflineStaffAuthToken({
      userId: cashierId,
      deviceId,
      role: 'CASHIER',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const syncShiftId = uuidv4();
    const openEvId = uuidv4();
    const closeEvId = uuidv4();
    const syncRes = await request(app)
      .post('/api/sync/shifts')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        shifts: [
          {
            clientEventId: openEvId,
            action: 'OPEN',
            shiftId: syncShiftId,
            cashierId,
            terminalId: 'COUNTER-1',
            openingFloat: 700,
            staffOfflineAuthToken: staffToken,
          },
          {
            clientEventId: closeEvId,
            action: 'CLOSE',
            shiftId: syncShiftId,
            actualClosingCash: 650,
            closingNotes: 'Offline closure',
            staffOfflineAuthToken: staffToken,
          },
        ],
      });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.results.map((r: any) => r.status)).toEqual(['SYNCED', 'SYNCED']);

    const syncedRow = await db.query(`SELECT status, approval_status, cash_variance FROM shifts WHERE id = $1`, [syncShiftId]);
    expect(syncedRow.rows[0].status).toBe('PENDING_ADMIN_APPROVAL');
    expect(syncedRow.rows[0].approval_status).toBe('PENDING_ADMIN_APPROVAL');
    expect(Number(syncedRow.rows[0].cash_variance)).toBe(-50);

    // 11: Duplicate sync must deduplicate and not overwrite
    const dupSync = await request(app)
      .post('/api/sync/shifts')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken)
      .send({
        shifts: [
          {
            clientEventId: closeEvId,
            action: 'CLOSE',
            shiftId: syncShiftId,
            actualClosingCash: 999,
            staffOfflineAuthToken: staffToken,
          },
        ],
      });
    expect(dupSync.status).toBe(200);
    expect(dupSync.body.results[0].status).toBe('DEDUPLICATED');
  });
});
