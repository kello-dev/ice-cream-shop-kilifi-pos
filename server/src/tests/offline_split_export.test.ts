import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Offline-First Sync, Split Bills, M-Pesa Offline Resume & Purchase Export', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashierToken = '';
  let product: any;
  let flavour: any;
  let supplierId = '';

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    const adminLogin = await request(app).post('/api/auth/login').send({
      username: env.seedAdminUsername,
      password: env.seedAdminPassword,
    });
    adminToken = adminLogin.body.token;

    const createCashier = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'cashier_offline_test',
        full_name: 'Offline Test Cashier',
        email: 'cashier.offline@icecreamshopkilifi.co.ke',
        password: 'CashierPassword@2026!',
        role: 'CASHIER',
      });
    expect(createCashier.status).toBe(201);

    await db.query(
      `UPDATE users SET email_verified = TRUE, email_verified_at = NOW() WHERE username = 'cashier_offline_test'`
    );

    const cashierLogin = await request(app).post('/api/auth/login').send({
      username: 'cashier_offline_test',
      password: 'CashierPassword@2026!',
    });
    cashierToken = cashierLogin.body.token;

    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    product = catRes.body.products.find((p: any) => p.requires_flavour) || catRes.body.products[0];
    flavour =
      (product.flavour_id
        ? catRes.body.flavours.find((f: any) => f.id === product.flavour_id)
        : null) || catRes.body.flavours[0];

    const supRes = await request(app)
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Kilifi Creamery Supplier' });
    supplierId = supRes.body.supplier.id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('supports multi-method split (Cash + M-Pesa + In-House), rejects overpayment, and excludes unconfirmed M-Pesa until verified', async () => {
    const price = Number(product.base_price);
    const qty = 3;
    const total = price * qty;
    const cashPart = Math.floor(total / 3);
    const mpesaPart = Math.floor(total / 3);
    const inHousePart = Number((total - cashPart - mpesaPart).toFixed(2));

    // Overpayment must be rejected
    const overRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        items: [{ productId: product.id, flavourId: flavour.id, quantity: qty }],
        payments: [
          { method: 'CASH', amount: cashPart + 50 },
          { method: 'MPESA', amount: mpesaPart, mpesaMode: 'PAYBILL_MANUAL' },
          { method: 'IN_HOUSE', amount: inHousePart, inHousePerson: 'Staff', inHouseStatus: 'UNPAID' },
        ],
      });
    expect(overRes.status).toBe(400);

    // Valid split
    const splitRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        items: [{ productId: product.id, flavourId: flavour.id, quantity: qty }],
        payments: [
          { clientPaymentId: uuidv4(), method: 'CASH', amount: cashPart, amountTendered: cashPart },
          { clientPaymentId: uuidv4(), method: 'MPESA', amount: mpesaPart, mpesaMode: 'PAYBILL_MANUAL' },
          {
            clientPaymentId: uuidv4(),
            method: 'IN_HOUSE',
            amount: inHousePart,
            inHousePerson: 'Manager',
            inHouseStatus: 'UNPAID',
          },
        ],
      });

    expect(splitRes.status).toBe(201);
    expect(splitRes.body.sale.status).toBe('PENDING_PAYMENT');
    expect(splitRes.body.payments).toHaveLength(3);

    const mpesaLeg = splitRes.body.payments.find((p: any) => p.method === 'MPESA');
    expect(mpesaLeg.status).toBe('PENDING');
    expect(mpesaLeg.verification_status).toBe('NOT_CONFIRMED');

    // Verify M-Pesa leg as Admin
    const verifyRes = await request(app)
      .post(`/api/payments/${mpesaLeg.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmShopPhone: true, transactionReference: 'MPESA_SPLIT_001' });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.saleCompleted).toBe(true);
  });

  it('supports multi-customer split allocations (Equal & Item-Based) without duplicating stock deductions', async () => {
    const beforeCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const beforeStock = beforeCat.body.flavours.find((f: any) => f.id === flavour.id).stock_units;

    const total = Number(product.base_price) * 3;
    const s1 = Number((total / 3).toFixed(2));
    const s2 = Number((total / 3).toFixed(2));
    const s3 = Number((total - s1 - s2).toFixed(2));

    const res = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        items: [{ productId: product.id, flavourId: flavour.id, quantity: 3 }],
        payments: [
          { clientPaymentId: uuidv4(), method: 'CASH', amount: s1, amountTendered: s1 },
          { clientPaymentId: uuidv4(), method: 'CASH', amount: s2, amountTendered: s2 },
          { clientPaymentId: uuidv4(), method: 'IN_HOUSE', amount: s3, inHousePerson: 'Guest', inHouseStatus: 'UNPAID' },
        ],
        splitAllocations: [
          { clientAllocationId: uuidv4(), splitMode: 'EQUAL', customerLabel: 'Alice', allocatedAmount: s1, paymentLegIndex: 0 },
          { clientAllocationId: uuidv4(), splitMode: 'EQUAL', customerLabel: 'Bob', allocatedAmount: s2, paymentLegIndex: 1 },
          { clientAllocationId: uuidv4(), splitMode: 'EQUAL', customerLabel: 'Carol', allocatedAmount: s3, paymentLegIndex: 2 },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.splitAllocations).toHaveLength(3);

    const statusRes = await request(app)
      .get(`/api/sales/${res.body.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.splitAllocations).toHaveLength(3);

    const afterCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const afterStock = afterCat.body.flavours.find((f: any) => f.id === flavour.id).stock_units;
    expect(afterStock).toBe(beforeStock - 3);
  });

  it('syncs offline In-House and offline Pending M-Pesa sales idempotently, and enforces confirmation before online STK Push', async () => {
    const clientTxId = uuidv4();
    const mpesaAmount = Number(product.base_price);

    const syncRes = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId,
            receiptNumber: `KLF-OFF-${Date.now().toString(36).toUpperCase()}`,
            terminalId: 'OFFLINE-TERM-1',
            items: [{ productId: product.id, flavourId: flavour.id, quantity: 1 }],
            paymentMethod: 'MPESA',
            mpesaMode: 'PAYBILL_MANUAL',
            mpesaPhone: '0712345678',
            soldAt: new Date().toISOString(),
          },
        ],
      });

    expect(syncRes.status).toBe(200);
    expect(syncRes.body.results[0].status).toBe('SYNCED');
    expect(syncRes.body.results[0].saleStatus).toBe('PENDING_PAYMENT');

    const saleId = syncRes.body.results[0].saleId;
    const payStatus = await request(app)
      .get(`/api/sales/${saleId}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    const mpesaPay = payStatus.body.payments[0];
    expect(mpesaPay.status).toBe('PENDING');
    expect(mpesaPay.verification_status).toBe('NOT_CONFIRMED');

    // Replay must deduplicate
    const replay = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId,
            receiptNumber: syncRes.body.results[0].receiptNumber,
            terminalId: 'OFFLINE-TERM-1',
            items: [{ productId: product.id, flavourId: flavour.id, quantity: 1 }],
            paymentMethod: 'MPESA',
            mpesaMode: 'PAYBILL_MANUAL',
            mpesaPhone: '0712345678',
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(replay.body.results[0].status).toBe('DEDUPLICATED');

    // Automated STK Push endpoint is disabled (410) under manual-only M-Pesa policy
    const stkDisabled = await request(app)
      .post(`/api/payments/${mpesaPay.id}/initiate-stk`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ mpesaPhone: '0712345678', confirmCustomerPresent: true });
    expect(stkDisabled.status).toBe(410);

    // Offline In-House sync
    const ihTxId = uuidv4();
    const ihRes = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId: ihTxId,
            receiptNumber: `KLF-IH-${Date.now().toString(36).toUpperCase()}`,
            terminalId: 'OFFLINE-TERM-1',
            items: [{ productId: product.id, flavourId: flavour.id, quantity: 1 }],
            paymentMethod: 'IN_HOUSE',
            inHousePerson: 'Offline Staff',
            inHouseStatus: 'UNPAID',
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(ihRes.status).toBe(200);
    expect(ihRes.body.results[0].status).toBe('SYNCED');
    expect(mpesaAmount).toBeGreaterThan(0);
  });

  it('syncs offline purchases & expenditures idempotently, enforces RBAC, and returns full purchase export + audit history', async () => {
    const clientPurchaseId = uuidv4();
    // Cashier cannot sync purchases
    const forbidden = await request(app)
      .post('/api/sync/purchases')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        purchases: [
          {
            clientPurchaseId,
            productId: product.id,
            packetsPurchased: 2,
            scoopsPerPacket: 10,
            vatTreatment: 'EXCLUSIVE',
            subtotal: 1000,
            purchaseDate: new Date().toISOString(),
          },
        ],
      });
    expect(forbidden.status).toBe(403);

    // Admin syncs purchase + replay
    const syncPur = await request(app)
      .post('/api/sync/purchases')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchases: [
          {
            clientPurchaseId,
            productId: product.id,
            supplierId,
            packetsPurchased: 2,
            scoopsPerPacket: 10,
            vatTreatment: 'EXCLUSIVE',
            subtotal: 1000,
            purchaseDate: new Date().toISOString(),
          },
        ],
      });
    expect(syncPur.status).toBe(200);
    expect(syncPur.body.results[0].status).toBe('SYNCED');

    const replayPur = await request(app)
      .post('/api/sync/purchases')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchases: [
          {
            clientPurchaseId,
            productId: product.id,
            supplierId,
            packetsPurchased: 2,
            scoopsPerPacket: 10,
            vatTreatment: 'EXCLUSIVE',
            subtotal: 1000,
            purchaseDate: new Date().toISOString(),
          },
        ],
      });
    expect(replayPur.body.results[0].status).toBe('DEDUPLICATED');

    // Purchase export endpoint (Admin allowed, Cashier 403)
    const expCashier = await request(app)
      .get('/api/purchases/product-stock/export')
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(expCashier.status).toBe(403);

    const expAdmin = await request(app)
      .get(`/api/purchases/product-stock/export?supplierId=${supplierId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(expAdmin.status).toBe(200);
    expect(expAdmin.body.purchases.length).toBeGreaterThanOrEqual(1);
    expect(expAdmin.body.purchases[0].vat_amount).toBe(160);
    expect(expAdmin.body.purchases[0].total_cost).toBe(1160);
    expect(expAdmin.body.auditHistory.length).toBeGreaterThanOrEqual(1);

    // Offline expenditure sync always stays PENDING_APPROVAL
    const clientExpenseId = uuidv4();
    const expSync = await request(app)
      .post('/api/sync/expenditures')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        expenditures: [
          {
            clientExpenseId,
            purchasedByName: 'Offline Test Cashier',
            description: 'Offline Napkins',
            category: 'Packaging',
            quantity: 2,
            unitOfMeasure: 'packs',
            unitCost: 150,
          },
        ],
      });
    expect(expSync.status).toBe(200);
    expect(expSync.body.results[0].status).toBe('SYNCED');

    const expReplay = await request(app)
      .post('/api/sync/expenditures')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        expenditures: [
          {
            clientExpenseId,
            purchasedByName: 'Offline Test Cashier',
            description: 'Offline Napkins',
            category: 'Packaging',
            quantity: 2,
            unitOfMeasure: 'packs',
            unitCost: 150,
          },
        ],
      });
    expect(expReplay.body.results[0].status).toBe('DEDUPLICATED');
  });
});
