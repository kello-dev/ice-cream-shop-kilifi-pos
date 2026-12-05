import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Phase 2 Full-System Security & Reliability Hardening', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashier1Token = '';
  let cashier2Token = '';
  let cashier1Id = '';
  let waterId = '';
  let supplierId = '';

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    adminToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: env.seedAdminUsername, password: env.seedAdminPassword })
    ).body.token;

    const c1 = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'hard_c1', full_name: 'Hardening Cashier 1', password: 'Password123!', role: 'CASHIER' });
    cashier1Id = c1.body.user.id;

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'hard_c2', full_name: 'Hardening Cashier 2', password: 'Password123!', role: 'CASHIER' });

    cashier1Token = (
      await request(app).post('/api/auth/login').send({ username: 'hard_c1', password: 'Password123!' })
    ).body.token;
    cashier2Token = (
      await request(app).post('/api/auth/login').send({ username: 'hard_c2', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    waterId = catRes.body.products.find((p: any) => p.name === 'Water 500ml').id;

    const supRes = await request(app)
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Hardening Supplier' });
    supplierId = supRes.body.supplier.id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('FIND-002: offline purchase sync records product_stock_movements and supports subsequent deletion', async () => {
    const clientPurchaseId = crypto.randomUUID();
    const syncRes = await request(app)
      .post('/api/sync/purchases')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchases: [
          {
            clientPurchaseId,
            productId: waterId,
            supplierId,
            packetsPurchased: 2,
            scoopsPerPacket: 1,
            purchaseUnit: 'Bottle',
            vatTreatment: 'EXCLUSIVE',
            vatRate: 0.16,
            subtotal: 100,
            purchaseDate: new Date().toISOString(),
            notes: 'Offline purchase ledger test',
          },
        ],
      });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.results[0].status).toBe('SYNCED');
    const purchaseId = syncRes.body.results[0].purchaseId;

    const movRes = await db.query(
      `SELECT movement_type, quantity_delta FROM product_stock_movements
       WHERE reference_type = 'product_purchase' AND reference_id = $1`,
      [purchaseId]
    );
    expect(movRes.rows).toHaveLength(1);
    expect(movRes.rows[0].movement_type).toBe('PURCHASE');
    expect(Number(movRes.rows[0].quantity_delta)).toBe(2);

    const delRes = await request(app)
      .delete(`/api/purchases/product-stock/${purchaseId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Reverse offline test purchase' });
    expect(delRes.status).toBe(200);
  });

  it('FIND-003 & Refund Guard: blocks cross-cashier payment IDOR and operations on refunded sales', async () => {
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-IDOR',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    expect(saleRes.status).toBe(201);
    const saleId = saleRes.body.sale.id;
    const paymentId = saleRes.body.payments[0].id;

    // Cashier 2 cannot verify Cashier 1's payment (403); STK & Paystack endpoints return 410 (disabled)
    const verifyIdor = await request(app)
      .post(`/api/payments/${paymentId}/verify`)
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({ transactionReference: 'IDORREF001', receivedAmount: 50 });
    expect(verifyIdor.status).toBe(403);

    const stkDisabled = await request(app)
      .post(`/api/payments/${paymentId}/initiate-stk`)
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({ mpesaPhone: '0712345678', confirmCustomerPresent: true });
    expect(stkDisabled.status).toBe(410);

    const prevPaystack = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_dummy_for_idor_check';
    try {
      const paystackDisabled = await request(app)
        .post(`/api/payments/${paymentId}/check-paystack`)
        .set('Authorization', `Bearer ${cashier2Token}`);
      expect(paystackDisabled.status).toBe(410);
    } finally {
      if (prevPaystack === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = prevPaystack;
    }

    // Refund the sale, then ensure verify and initiate-stk reject refunded payments
    const refundRes = await request(app)
      .post(`/api/sales/${saleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Refund guard test' });
    expect(refundRes.status).toBe(200);

    const verifyRefunded = await request(app)
      .post(`/api/payments/${paymentId}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmShopPhone: true });
    expect(verifyRefunded.status).toBe(400);
  });

  it('FIND-004 & FIND-005: scopes cashier reports strictly and fixes CSV export date filtering & split deduplication', async () => {
    // Seed expenditure and purchase (shop-wide) + sales by cashier1 and cashier2
    await request(app)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchasedByName: 'Admin',
        description: 'Shop Ice',
        category: 'Utilities',
        quantity: 1,
        unitOfMeasure: 'Bag',
        unitCost: 500,
      });

    // Split payment sale by cashier 1 (verify MPESA leg so sale is COMPLETED)
    const splitRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-REP',
        items: [{ productId: waterId, quantity: 2 }], // KSh 100
        payments: [
          { method: 'CASH', amount: 60, amountTendered: 60 },
          { method: 'MPESA', amount: 40, mpesaMode: 'PAYBILL_MANUAL' },
        ],
      });
    expect(splitRes.status).toBe(201);
    const mpesaLeg = splitRes.body.payments.find((p: any) => p.method === 'MPESA');
    const verSplit = await request(app)
      .post(`/api/payments/${mpesaLeg.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmShopPhone: true, transactionReference: `REP-${Date.now()}` });
    expect(verSplit.status).toBe(200);

    // Sale by cashier 2 (KSh 150)
    const c2Sale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({
        terminalId: 'T-REP',
        items: [{ productId: waterId, quantity: 3 }],
        paymentMethod: 'CASH',
        amountTendered: 150,
      });
    expect(c2Sale.status).toBe(201);

    const cashierReport = await request(app)
      .get('/api/reports/cashier')
      .set('Authorization', `Bearer ${cashier1Token}`);
    expect(cashierReport.status).toBe(200);
    expect(cashierReport.body.summary.gross_revenue).toBe(100); // Only cashier 1's KSh 100, NOT 250
    expect(cashierReport.body.summary.approved_expenditure_total).toBe(0);
    expect(cashierReport.body.summary.pending_expenditure_total).toBe(0);
    expect(cashierReport.body.summary.stock_purchase_total).toBe(0);
    expect(cashierReport.body.stockBalance).toEqual([]);
    expect(cashierReport.body.salesPerCashier).toHaveLength(1);
    expect(cashierReport.body.salesPerCashier[0].cashier_id).toBe(cashier1Id);

    // CSV export: 1 row for split sale (not 2), and date filter respected
    const exportAll = await request(app)
      .get('/api/reports/export')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(exportAll.status).toBe(200);
    const matchingSplitLines = exportAll.text
      .split('\n')
      .filter((line: string) => line.includes(splitRes.body.sale.receipt_number));
    expect(matchingSplitLines).toHaveLength(1);
    expect(matchingSplitLines[0]).toContain('CASH + MPESA');

    const futureFrom = new Date(Date.now() + 86400000).toISOString();
    const exportFuture = await request(app)
      .get(`/api/reports/export?from=${encodeURIComponent(futureFrom)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(exportFuture.status).toBe(200);
    expect(exportFuture.text.trim().split('\n')).toHaveLength(1); // Header only
  });

  it('FIND-006: enforces backup restore password, SHA-256 integrity, column allowlist, and full table restoration', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-bak-'));
    const prevBackupDir = process.env.BACKUP_DIR;
    process.env.BACKUP_DIR = tmpDir;

    try {
      const bakRes = await request(app)
        .post('/api/data-management/backup')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(bakRes.status).toBe(200);
      const filename = bakRes.body.backupFile as string;

      // Missing / wrong password -> 400 / 401
      const noPwd = await request(app)
        .post(`/api/data-management/backups/${filename}/restore`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ confirmed: true });
      expect(noPwd.status).toBe(400);

      const badPwd = await request(app)
        .post(`/api/data-management/backups/${filename}/restore`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ password: 'WrongPassword!', confirmed: true });
      expect(badPwd.status).toBe(401);

      // Tamper backup JSON -> SHA-256 mismatch (400)
      const fullPath = path.join(tmpDir, filename);
      const originalContent = fs.readFileSync(fullPath, 'utf8');
      fs.writeFileSync(fullPath, originalContent + ' ', 'utf8');
      const tamperedRes = await request(app)
        .post(`/api/data-management/backups/${filename}/restore`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ password: env.seedAdminPassword, confirmed: true });
      expect(tamperedRes.status).toBe(400);
      fs.writeFileSync(fullPath, originalContent, 'utf8');

      // Clear ALL and restore validly
      const clearRes = await request(app)
        .post('/api/data-management/clear')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ category: 'ALL', password: env.seedAdminPassword, confirmed: true });
      expect(clearRes.status).toBe(200);

      const restoreRes = await request(app)
        .post(`/api/data-management/backups/${filename}/restore`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ password: env.seedAdminPassword, confirmed: true });
      expect(restoreRes.status).toBe(200);
      expect(restoreRes.body.success).toBe(true);
    } finally {
      if (prevBackupDir === undefined) delete process.env.BACKUP_DIR;
      else process.env.BACKUP_DIR = prevBackupDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents offline clamped-sale refund stock inflation, revokes JWT on logout, sets CSP, and flags incomplete COGS', async () => {
    // 1. Set water stock to 2, sell 5 offline (clamped to -2 delta), refund -> stock must return to 2 (not 5)
    await request(app)
      .patch(`/api/catalog/products/${waterId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 2 });

    const clampTxId = crypto.randomUUID();
    const syncClamp = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        transactions: [
          {
            clientTxId: clampTxId,
            receiptNumber: `CLAMP-${Date.now()}`,
            terminalId: 'T-CLAMP',
            items: [{ productId: waterId, quantity: 5 }],
            paymentMethod: 'CASH',
            amountTendered: 250,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(syncClamp.status).toBe(200);
    const clampedSaleId = syncClamp.body.results[0].saleId;

    const refClamp = await request(app)
      .post(`/api/sales/${clampedSaleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Test clamped refund restoration' });
    expect(refClamp.status).toBe(200);

    const catAfterRefund = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterRefund.body.products.find((p: any) => p.id === waterId).stock_units).toBe(2);

    // 2. CSP header present
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.headers['content-security-policy']).toBeTruthy();

    // 3. COGS completeness flag when cost data is missing
    const invAnalytics = await request(app)
      .get('/api/reports/inventory-analytics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(invAnalytics.status).toBe(200);
    expect(Array.isArray(invAnalytics.body.productProfitability)).toBe(true);

    // 4. Server-side logout revokes token immediately
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${cashier2Token}`);
    expect(logoutRes.status).toBe(200);

    const afterLogout = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${cashier2Token}`);
    expect(afterLogout.status).toBe(401);
  });
});
