import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildOfflineReportData } from '../../../client/src/utils/offlineReports.js';
import { createApp } from '../app.js';
import { DbPool, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { signAuthToken } from '../middleware/auth.js';

describe('Expenditure Reporting, Net Cash, Offline Fallback & Privacy', () => {
  let tmpDir: string;
  let sqliteDb: DbPool;
  let app: any;
  let adminToken: string;
  let cashierToken: string;
  let adminId: string;
  let cashierId: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilifi-exp-report-'));
    sqliteDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'pos.sqlite'));
    setDb(sqliteDb);
    await seedDatabase(sqliteDb);
    app = createApp();

    const adminRow = (
      await sqliteDb.query<{ id: string }>("SELECT id FROM users WHERE username = 'admin' LIMIT 1")
    ).rows[0];
    adminId = adminRow.id;
    adminToken = signAuthToken({
      id: adminId,
      username: 'admin',
      role: 'ADMIN',
      full_name: 'Admin User',
      token_version: 1,
    });

    // Seed a cashier user
    const cashierIns = await sqliteDb.query<{ id: string }>(
      `INSERT INTO users (username, full_name, password_hash, role, is_active)
       VALUES ('cashier_exp', 'Cashier Exp', 'hash', 'CASHIER', TRUE)
       RETURNING id`
    );
    cashierId = cashierIns.rows[0].id;
    cashierToken = signAuthToken({
      id: cashierId,
      username: 'cashier_exp',
      role: 'CASHIER',
      full_name: 'Cashier Exp',
      token_version: 1,
    });

    // Seed a completed cash sale of KSh 2000 on 2026-12-15
    const prod = (await sqliteDb.query<{ id: string; name: string }>(
      'SELECT id, name FROM products LIMIT 1'
    )).rows[0];
    const saleIns = await sqliteDb.query<{ id: string }>(
      `INSERT INTO sales (client_tx_id, receipt_number, terminal_id, cashier_id, subtotal, discount_amount, tax_rate, tax_amount, total_amount, status, sold_at)
       VALUES ('exp-test-tx-001', 'EXP-TEST-001', 'COUNTER-1', $1, 2000, 0, 0, 0, 2000, 'COMPLETED', '2026-12-15T10:00:00.000Z')
       RETURNING id`,
      [cashierId]
    );
    await sqliteDb.query(
      `INSERT INTO sale_items (sale_id, product_id, product_name_snapshot, category_name_snapshot, has_toppings, quantity, unit_price, line_total)
       VALUES ($1, $2, $3, 'Scoops', FALSE, 1, 2000, 2000)`,
      [saleIns.rows[0].id, prod.id, prod.name]
    );
    await sqliteDb.query(
      `INSERT INTO payments (sale_id, method, amount, status)
       VALUES ($1, 'CASH', 2000, 'PAID')`,
      [saleIns.rows[0].id]
    );

    // Seed expenditures:
    // 1. APPROVED KSh 450 on 2026-12-15 (Packaging)
    await sqliteDb.query(
      `INSERT INTO daily_expenditures (id, client_expense_id, purchased_by_name, description, category, quantity, unit_of_measure, unit_cost, total_cost, status, submitted_by, submitted_at, reviewed_by, reviewed_at)
       VALUES ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'John', 'Cups', 'Packaging', 1, 'pack', 450, 450, 'APPROVED', $1, '2026-12-15T11:00:00.000Z', $1, '2026-12-15T11:05:00.000Z')`,
      [adminId]
    );
    // 2. PENDING_APPROVAL KSh 150 on 2026-12-15 (Packaging)
    await sqliteDb.query(
      `INSERT INTO daily_expenditures (id, client_expense_id, purchased_by_name, description, category, quantity, unit_of_measure, unit_cost, total_cost, status, submitted_by, submitted_at)
       VALUES ('22222222-2222-4222-8222-222222222222', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'Mary', 'Spoons', 'Packaging', 1, 'pack', 150, 150, 'PENDING_APPROVAL', $1, '2026-12-15T12:00:00.000Z')`,
      [adminId]
    );
    // 3. REJECTED KSh 300 on 2026-12-15 (Shop Maintenance)
    await sqliteDb.query(
      `INSERT INTO daily_expenditures (id, client_expense_id, purchased_by_name, description, category, quantity, unit_of_measure, unit_cost, total_cost, status, submitted_by, submitted_at, reviewed_by, reviewed_at)
       VALUES ('33333333-3333-4333-8333-333333333333', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', 'Bob', 'Paint', 'Shop Maintenance', 1, 'tin', 300, 300, 'REJECTED', $1, '2026-12-15T13:00:00.000Z', $1, '2026-12-15T13:05:00.000Z')`,
      [adminId]
    );
    // 4. Out-of-range APPROVED KSh 500 on 2026-12-10
    await sqliteDb.query(
      `INSERT INTO daily_expenditures (id, client_expense_id, purchased_by_name, description, category, quantity, unit_of_measure, unit_cost, total_cost, status, submitted_by, submitted_at, reviewed_by, reviewed_at)
       VALUES ('44444444-4444-4444-8444-444444444444', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', 'John', 'Tokens', 'KPLC Tokens & Utilities', 1, 'unit', 500, 500, 'APPROVED', $1, '2026-12-10T09:00:00.000Z', $1, '2026-12-10T09:05:00.000Z')`,
      [adminId]
    );
  });

  afterAll(async () => {
    await sqliteDb.close?.();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('computes approved, pending, rejected totals, net_cash_after_expenditures, and category/daily breakdowns within date range', async () => {
    const res = await request(app)
      .get('/api/reports/overview')
      .query({
        from: '2026-12-15T00:00:00.000Z',
        to: '2026-12-15T23:59:59.999Z',
      })
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.summary.actual_money_collected).toBe(2000);
    expect(res.body.summary.normal_sales_value).toBe(2000);
    expect(res.body.summary.approved_expenditure_total).toBe(450);
    expect(res.body.summary.pending_expenditure_total).toBe(150);
    expect(res.body.summary.rejected_expenditure_total).toBe(300);
    // Net cash deducts ONLY approved expenditures (2000 - 450 = 1550)
    expect(res.body.summary.net_cash_after_expenditures).toBe(1550);

    expect(res.body.expendituresByCategory).toEqual([
      {
        category: 'Packaging',
        approved_total: 450,
        approved_count: 1,
        pending_total: 150,
        pending_count: 1,
      },
    ]);
    expect(res.body.dailyExpenditures).toEqual([
      {
        period: '2026-12-15',
        approved_total: 450,
        approved_count: 1,
        pending_total: 150,
        pending_count: 1,
      },
    ]);
  });

  it('updates report totals and net cash when a PENDING_APPROVAL expenditure is approved without altering sales or COGS', async () => {
    const approveRes = await request(app)
      .post('/api/expenditures/22222222-2222-4222-8222-222222222222/approve')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Verified receipt' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.expenditure.status).toBe('APPROVED');

    const repRes = await request(app)
      .get('/api/reports/overview')
      .query({
        from: '2026-12-15T00:00:00.000Z',
        to: '2026-12-15T23:59:59.999Z',
      })
      .set('Authorization', `Bearer ${adminToken}`);

    expect(repRes.status).toBe(200);
    expect(repRes.body.summary.actual_money_collected).toBe(2000);
    expect(repRes.body.summary.approved_expenditure_total).toBe(600);
    expect(repRes.body.summary.pending_expenditure_total).toBe(0);
    expect(repRes.body.summary.net_cash_after_expenditures).toBe(1400);

    // Inventory profitability (COGS) remains unaffected by expenditure approvals
    const invRes = await request(app)
      .get('/api/reports/inventory-analytics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(invRes.status).toBe(200);
    expect(Array.isArray(invRes.body.productProfitability)).toBe(true);
  });

  it('preserves cashier privacy restrictions in /api/reports/cashier', async () => {
    const res = await request(app)
      .get('/api/reports/cashier')
      .query({
        from: '2026-12-15T00:00:00.000Z',
        to: '2026-12-15T23:59:59.999Z',
      })
      .set('Authorization', `Bearer ${cashierToken}`);

    expect(res.status).toBe(200);
    expect(res.body.summary.approved_expenditure_total).toBe(0);
    expect(res.body.summary.pending_expenditure_total).toBe(0);
    expect(res.body.summary.rejected_expenditure_total).toBe(0);
    expect(res.body.summary.net_cash_after_expenditures).toBeNull();
    expect(res.body.expendituresByCategory).toEqual([]);
    expect(res.body.dailyExpenditures).toEqual([]);
  });

  it('builds offline report fallback with correct keys, pending expenditure visibility, and sync deduplication', () => {
    // 1. Offline without cached server report
    const noCache = buildOfflineReportData({
      cachedReport: null,
      cachedExpenditures: [],
      pendingSales: [
        { paymentMethod: 'CASH', totalAmount: 500, soldAt: '2026-12-17T10:00:00.000Z' },
      ],
      pendingExpenditures: [
        {
          clientExpenseId: 'exp-offline-1',
          category: 'Packaging',
          totalCost: 120,
          submittedAt: '2026-12-17T10:05:00.000Z',
        },
      ],
      isSupervisor: true,
      from: '2026-12-17',
      to: '2026-12-17',
    });

    expect(noCache.summary.approved_expenditure_total).toBe(0);
    expect((noCache.summary as any).approved_expenditures).toBeUndefined();
    expect(noCache.summary.pending_expenditure_total).toBe(120);
    expect(noCache.summary.actual_money_collected).toBe(500);
    // Pending offline expenditure is NOT deducted from net_cash_after_expenditures
    expect(noCache.summary.net_cash_after_expenditures).toBe(500);
    expect(noCache.expendituresByCategory).toEqual([
      {
        category: 'Packaging',
        approved_total: 0,
        approved_count: 0,
        pending_total: 120,
        pending_count: 1,
      },
    ]);

    // 2. Deduplicates if clientExpenseId is already present in cached server expenditures
    const deduped = buildOfflineReportData({
      cachedReport: {
        summary: {
          actual_cash_collected: 2000,
          actual_mpesa_collected: 0,
          other_collections: 0,
          approved_expenditure_total: 450,
          pending_expenditure_total: 120,
          rejected_expenditure_total: 0,
        },
      },
      cachedExpenditures: [{ client_expense_id: 'exp-offline-1' }],
      pendingSales: [],
      pendingExpenditures: [
        {
          clientExpenseId: 'exp-offline-1',
          category: 'Packaging',
          totalCost: 120,
          submittedAt: '2026-12-17T10:05:00.000Z',
        },
      ],
      isSupervisor: true,
      from: '2026-12-17',
      to: '2026-12-17',
    });

    expect(deduped.summary.pending_expenditure_total).toBe(120);
    expect(deduped.summary.approved_expenditure_total).toBe(450);
    expect(deduped.summary.net_cash_after_expenditures).toBe(1550);
    expect(deduped.offlinePendingExpTotal).toBe(0);
  });
});
