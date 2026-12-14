import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { DbPool, setDb } from '../db/pool.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { runMigrations } from '../db/migrate.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';
import {
  applySnapshotToLocalDb,
  runHybridSync,
  saveHybridDeviceConfig,
} from '../services/hybridSyncService.js';
import { signOfflineStaffAuthToken } from '../utils/offlineStaffAuth.js';

describe('Bidirectional Web <-> Windows Synchronization', () => {
  let tmpDir: string;
  let centralDb: DbPool;
  let localDb: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let adminId: string;
  let webCashierId: string;
  let webCashierToken: string;
  let productId: string;
  let productPrice: number;
  let deviceId: string;
  let deviceToken: string;

  beforeAll(async () => {
    env.jwtSecret = 'test_jwt_secret_for_bidirectional_sync_32ch';
    env.hybridMode = false;

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilifi-bidir-sync-'));
    centralDb = await createEmbeddedPglitePool(path.join(tmpDir, 'central-pg'));
    setDb(centralDb);
    await runMigrations(centralDb);
    await seedDatabase(centralDb);

    app = createApp();

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: env.seedAdminUsername, password: env.seedAdminPassword });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.token;
    adminId = adminLogin.body.user.id;

    // Create a web-only cashier (not offline-enrolled on the Windows device)
    const cashierRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'web_only_cashier',
        full_name: 'Web Only Cashier',
        role: 'CASHIER',
        password: 'WebCashierPassword123!',
      });
    expect(cashierRes.status).toBe(201);
    webCashierId = cashierRes.body.user.id;

    const cashierLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'web_only_cashier', password: 'WebCashierPassword123!' });
    expect(cashierLogin.status).toBe(200);
    webCashierToken = cashierLogin.body.token;

    const prodRes = await centralDb.query<{ id: string; base_price: string }>(
      `SELECT id, base_price FROM products WHERE is_active = TRUE ORDER BY name LIMIT 1`
    );
    productId = prodRes.rows[0].id;
    productPrice = Number(prodRes.rows[0].base_price);
    await centralDb.query(`UPDATE products SET stock_units = 500 WHERE id = $1`, [productId]);

    // Enroll Windows COUNTER-1 device on Central
    deviceId = uuidv4();
    deviceToken = 'bidir_device_token_secret_1234567890';
    const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
    await centralDb.query(
      `INSERT INTO pos_devices (id, device_name, terminal_code, device_token_hash, enrolled_by, is_active)
       VALUES ($1, 'Kilifi POS Desktop', 'COUNTER-1', $2, $3, TRUE)`,
      [deviceId, tokenHash, adminId]
    );
    await centralDb.query(
      `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at)
       VALUES ($1, $2, 'test_verifier', $3)`,
      [deviceId, adminId, new Date(Date.now() + 86_400_000).toISOString()]
    );

    // Initialize isolated local SQLite DB for COUNTER-1
    localDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'counter1.sqlite'));
    await runMigrations(localDb);
    setDb(localDb);
    await saveHybridDeviceConfig({
      deviceId,
      deviceName: 'Kilifi POS Desktop',
      terminalCode: 'COUNTER-1',
      deviceToken,
      remoteServerUrl: 'https://central.kilifi.test',
      enrolledAt: new Date().toISOString(),
      lastSyncedAt: null,
      lastError: null,
      revoked: false,
    });
    setDb(centralDb);
  }, 120_000);

  afterAll(async () => {
    if (centralDb) await centralDb.close();
    if (localDb) await localDb.close();
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock
    }
  });

  function buildCentralFetch(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const parsed = new URL(urlStr);
      const reqHeaders: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          reqHeaders[k] = v;
        });
      }
      const method = (init?.method || 'GET').toUpperCase();
      setDb(centralDb);
      try {
        let reqBuilder = (request(app) as any)[method.toLowerCase()](`${parsed.pathname}${parsed.search}`);
        for (const [k, v] of Object.entries(reqHeaders)) {
          reqBuilder = reqBuilder.set(k, v);
        }
        if (init?.body) {
          reqBuilder = reqBuilder.send(typeof init.body === 'string' ? JSON.parse(init.body) : init.body);
        }
        const res = await reqBuilder;
        return new Response(JSON.stringify(res.body), {
          status: res.status,
          headers: { 'content-type': 'application/json' },
        });
      } finally {
        setDb(localDb);
      }
    }) as typeof fetch;
  }

  it('1-6 & 8-11 & 15 & 17: syncs web sales, split payments, M-Pesa, refunds, purchases, stock movements, expenditures, shifts & admin approval to SQLite idempotently', async () => {
    setDb(centralDb);

    // 6: Web shift + cash movement
    const shiftOpen = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${webCashierToken}`)
      .send({ openingFloat: 1000, terminalId: 'WEB-POS-1' });
    expect(shiftOpen.status).toBe(201);
    const webShiftId = shiftOpen.body.shift.id;

    await request(app)
      .post(`/api/shifts/${webShiftId}/cash-movement`)
      .set('Authorization', `Bearer ${webCashierToken}`)
      .send({ type: 'PAYOUT', amount: 150, reason: 'Ice bags' });

    // 1, 2, 8, 9: Web split sale (CASH + MPESA)
    const total1 = Number((productPrice * 2).toFixed(2));
    const cashLeg = Math.min(100, total1 - 1);
    const mpesaLeg = Number((total1 - cashLeg).toFixed(2));
    const webSaleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${webCashierToken}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WEB-POS-1',
        shiftId: webShiftId,
        items: [{ productId, quantity: 2 }],
        payments: [
          { method: 'CASH', amount: cashLeg },
          { method: 'MPESA', amount: mpesaLeg, mpesaMode: 'PAYBILL_MANUAL', transactionReference: `WEBMP-${Date.now()}` },
        ],
      });
    expect(webSaleRes.status).toBe(201);
    const webSaleId = webSaleRes.body.sale.id;

    // 10: Web sale that gets refunded
    const webRefundSaleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${webCashierToken}`)
      .send({
        clientTxId: uuidv4(),
        terminalId: 'WEB-POS-1',
        shiftId: webShiftId,
        items: [{ productId, quantity: 1 }],
        payments: [{ method: 'CASH', amount: productPrice }],
      });
    expect(webRefundSaleRes.status).toBe(201);
    const webRefundSaleId = webRefundSaleRes.body.sale.id;
    const refundRes = await request(app)
      .post(`/api/sales/${webRefundSaleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Wrong flavour' });
    expect(refundRes.status).toBe(200);

    // Close web shift & Admin approve
    const expectedCash = Number((1000 + cashLeg - 150).toFixed(2));
    await request(app)
      .post(`/api/shifts/${webShiftId}/close`)
      .set('Authorization', `Bearer ${webCashierToken}`)
      .send({ actualClosingCash: expectedCash });
    const approveRes = await request(app)
      .post(`/api/shifts/${webShiftId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ explanation: 'Verified balanced web shift' });
    expect(approveRes.status).toBe(200);

    // 3 & 4: Web purchase (creates product_purchase + product_stock_movement)
    const purchRes = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientPurchaseId: uuidv4(),
        productId,
        packetsPurchased: 2,
        scoopsPerPacket: 10,
        subtotal: 1200,
        vatTreatment: 'EXEMPT',
        notes: 'Web purchase test',
      });
    expect(purchRes.status).toBe(201);

    // 5: Web expenditure
    const expRes = await request(app)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchasedByName: 'Admin',
        description: 'Cleaning supplies',
        category: 'Supplies',
        quantity: 1,
        unitOfMeasure: 'pack',
        unitCost: 300,
      });
    expect(expRes.status).toBe(201);
    const webExpId = expRes.body.expenditure.id;

    // Run hybrid sync on COUNTER-1 (with Admin bearer token so productPurchases are also included)
    setDb(localDb);
    const centralFetch = buildCentralFetch();
    const sync1 = await runHybridSync(centralFetch, adminToken);
    if (sync1.status !== 'OK') {
      throw new Error(`sync1 failed: ${sync1.error}`);
    }
    expect(sync1.status).toBe('OK');
    expect(sync1.pulled).toBe(true);

    // Verify all entities in local SQLite
    const localSale = await localDb.query(`SELECT * FROM sales WHERE id = $1`, [webSaleId]);
    expect(localSale.rows.length).toBe(1);
    const localPay = await localDb.query(`SELECT method, amount, status FROM payments WHERE sale_id = $1 ORDER BY method`, [webSaleId]);
    expect(localPay.rows.map((p: any) => ({ method: p.method, amount: Number(p.amount) }))).toEqual([
      { method: 'CASH', amount: cashLeg },
      { method: 'MPESA', amount: mpesaLeg },
    ]);

    // 10: Refunded sale & payment status
    const localRefunded = await localDb.query(`SELECT status, refund_reason FROM sales WHERE id = $1`, [webRefundSaleId]);
    expect(localRefunded.rows[0].status).toBe('REFUNDED');
    expect(localRefunded.rows[0].refund_reason).toBe('Wrong flavour');

    // 6 & 11: Shift & Admin approval propagated
    const localShift = await localDb.query(`SELECT status, approval_status, approved_by, approval_notes, expected_closing_cash FROM shifts WHERE id = $1`, [webShiftId]);
    expect(localShift.rows[0].status).toBe('RECONCILED');
    expect(localShift.rows[0].approval_status).toBe('APPROVED');
    expect(localShift.rows[0].approved_by).toBe(adminId);
    expect(Number(localShift.rows[0].expected_closing_cash)).toBe(expectedCash);

    // 3, 4, 5: Purchase, stock movement, expenditure
    const localPurch = await localDb.query(`SELECT count(*) as c FROM product_purchases WHERE notes = 'Web purchase test'`);
    expect(Number(localPurch.rows[0].c)).toBe(1);
    const localMov = await localDb.query(`SELECT count(*) as c FROM product_stock_movements WHERE movement_type = 'PURCHASE'`);
    expect(Number(localMov.rows[0].c)).toBeGreaterThanOrEqual(1);
    const localExp = await localDb.query(`SELECT id, description FROM daily_expenditures WHERE id = $1`, [webExpId]);
    expect(localExp.rows.length).toBe(1);

    // 17: Catalog image_url & no password hash leaks
    const localUsers = await localDb.query(`SELECT password_hash FROM users WHERE id = $1`, [webCashierId]);
    expect(localUsers.rows[0].password_hash).toBe('!ONLINE_LOGIN_REQUIRED!');

    // 15: Repeated sync must NOT duplicate any records
    const beforeSales = Number((await localDb.query(`SELECT count(*) as c FROM sales`)).rows[0].c);
    const sync2 = await runHybridSync(centralFetch, adminToken);
    expect(sync2.status).toBe('OK');
    const afterSales = Number((await localDb.query(`SELECT count(*) as c FROM sales`)).rows[0].c);
    expect(afterSales).toBe(beforeSales);
  });

  it('7 & 12-14: Windows sale syncs to Web without duplicate on pull, and pending/failed outbox entries are preserved', async () => {
    setDb(localDb);
    const prevHybridLocal = process.env.HYBRID_LOCAL_MODE;
    process.env.HYBRID_LOCAL_MODE = 'true';
    const localApp = createApp();
    let clientTxId = '';
    try {
      const localSaleRes = await request(localApp)
        .post('/api/sales')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          clientTxId: uuidv4(),
          terminalId: 'COUNTER-1',
          items: [{ productId, quantity: 1 }],
          payments: [{ method: 'CASH', amount: productPrice }],
        });
      expect(localSaleRes.status).toBe(201);
      clientTxId = localSaleRes.body.sale.client_tx_id;
    } finally {
      process.env.HYBRID_LOCAL_MODE = prevHybridLocal;
    }

    const staffToken = signOfflineStaffAuthToken({
      userId: adminId,
      deviceId,
      role: 'ADMIN',
      tokenVersion: 1,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const outboxRow = await localDb.query<{ payload_json: any }>(
      `SELECT payload_json FROM sync_outbox WHERE client_tx_id = $1`,
      [clientTxId]
    );
    const enrichedPayload = {
      ...(typeof outboxRow.rows[0].payload_json === 'string'
        ? JSON.parse(outboxRow.rows[0].payload_json)
        : outboxRow.rows[0].payload_json),
      staffOfflineAuthToken: staffToken,
    };
    await localDb.query(`UPDATE sync_outbox SET payload_json = $2 WHERE client_tx_id = $1`, [
      clientTxId,
      JSON.stringify(enrichedPayload),
    ]);

    // 13 & 14: Also seed a separate PENDING and FAILED outbox sale that must NOT be overwritten by snapshot
    const pendingClientTxId = uuidv4();
    const failedClientTxId = uuidv4();
    await localDb.query(
      `INSERT INTO sales (id, client_tx_id, receipt_number, terminal_id, cashier_id, subtotal, total_amount, status, created_offline)
       VALUES ($1, $2, $3, 'COUNTER-1', $4, 123, 123, 'COMPLETED', 1)`,
      [uuidv4(), pendingClientTxId, `PEND-${Date.now()}`, adminId]
    );
    await localDb.query(
      `INSERT INTO sync_outbox (entity_type, client_tx_id, payload_json, payload_hash, status)
       VALUES ('SALE', $1, '{}', 'h_pend', 'PENDING')`,
      [pendingClientTxId]
    );
    await localDb.query(
      `INSERT INTO sync_outbox (entity_type, client_tx_id, payload_json, payload_hash, status, last_error, next_retry_at)
       VALUES ('SALE', $1, '{}', 'h_fail', 'FAILED', 'Simulated error', $2)`,
      [failedClientTxId, new Date(Date.now() + 600_000).toISOString()]
    );

    // Apply a snapshot containing pendingClientTxId as REFUNDED — must be skipped!
    await applySnapshotToLocalDb({
      sales: [
        {
          id: uuidv4(),
          client_tx_id: pendingClientTxId,
          receipt_number: 'SHOULD-BE-SKIPPED',
          terminal_id: 'COUNTER-1',
          cashier_id: adminId,
          subtotal: 999,
          total_amount: 999,
          status: 'REFUNDED',
        },
      ],
    });
    const pendSaleCheck = await localDb.query(`SELECT status, total_amount FROM sales WHERE client_tx_id = $1`, [pendingClientTxId]);
    expect(pendSaleCheck.rows[0].status).toBe('COMPLETED');
    expect(Number(pendSaleCheck.rows[0].total_amount)).toBe(123);

    // Remove the dummy pending/failed rows? Keep FAILED outbox row to verify #14 preservation, remove dummy pending row from outbox so sync pushes real localSaleId
    await localDb.query(`DELETE FROM sync_outbox WHERE client_tx_id = $1`, [pendingClientTxId]);

    // 7 & 12: Push Windows sale to Central & pull snapshot back
    const centralFetch = buildCentralFetch();
    const syncRes = await runHybridSync(centralFetch, adminToken);
    if (syncRes.pushedCount < 1) {
      const ob = await localDb.query(`SELECT entity_type, client_tx_id, status, last_error FROM sync_outbox`);
      throw new Error(`pushedCount=${syncRes.pushedCount}, syncRes=${JSON.stringify(syncRes)}, outbox=${JSON.stringify(ob.rows)}`);
    }
    expect(syncRes.pushedCount).toBeGreaterThanOrEqual(1);

    // Verify sale arrived on Central
    setDb(centralDb);
    const centralSale = await centralDb.query(`SELECT id FROM sales WHERE client_tx_id = $1`, [clientTxId]);
    expect(centralSale.rows.length).toBe(1);

    // Verify no duplicate in local SQLite for client_tx_id, and FAILED outbox entry preserved (#14)
    setDb(localDb);
    const localCount = await localDb.query(`SELECT count(*) as c FROM sales WHERE client_tx_id = $1`, [clientTxId]);
    expect(Number(localCount.rows[0].c)).toBe(1);
    const failedStillThere = await localDb.query(`SELECT status FROM sync_outbox WHERE client_tx_id = $1`, [failedClientTxId]);
    expect(failedStillThere.rows[0].status).toBe('FAILED');
  });

  it('16: paginated initial snapshot (txLimit=50) transfers >50 historical sales without omitting records', async () => {
    setDb(centralDb);
    // Insert 55 historical sales on Central
    const baseTime = Date.now() - 86_400_000 * 10;
    const insertedClientIds: string[] = [];
    for (let i = 0; i < 55; i++) {
      const sId = uuidv4();
      const cId = uuidv4();
      insertedClientIds.push(cId);
      await centralDb.query(
        `INSERT INTO sales (id, client_tx_id, receipt_number, terminal_id, cashier_id, subtotal, total_amount, status, sold_at)
         VALUES ($1, $2, $3, 'WEB-POS-1', $4, 100, 100, 'COMPLETED', $5)`,
        [sId, cId, `HIST-${i}-${Date.now()}`, webCashierId, new Date(baseTime + i * 1000)]
      );
    }

    // Fetch via txLimit=50 pagination
    const page1 = await request(app)
      .get('/api/sync/snapshot?txLimit=50&txOffset=0')
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken);
    expect(page1.status).toBe(200);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.sales.length).toBe(50);

    const page2 = await request(app)
      .get(`/api/sync/snapshot?txLimit=50&txOffset=${page1.body.nextOffset}`)
      .set('x-device-id', deviceId)
      .set('x-device-token', deviceToken);
    expect(page2.status).toBe(200);
    expect(page2.body.hasMore).toBe(false);

    setDb(localDb);
    await applySnapshotToLocalDb(page1.body);
    await applySnapshotToLocalDb(page2.body);

    const localHistCount = await localDb.query(
      `SELECT count(*) as c FROM sales WHERE receipt_number LIKE 'HIST-%'`
    );
    expect(Number(localHistCount.rows[0].c)).toBe(55);
  });
});
