import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { setDb } from '../db/pool.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { seedDatabase } from '../db/seed.js';
import { processSale } from '../services/salesService.js';
import { normalizeKenyanPhone } from '../utils/phone.js';

describe('M-Pesa Paybill & Direct Send Money Integration', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;

  let adminToken = '';
  let cashierToken = '';
  let cashierUser: any = null;
  let vanillaId = '';
  let bananaSplitId = '';

  const origDaraja = { ...env.daraja };

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    // Mocked Daraja Paybill & Send Money configuration (no real payments)
    env.daraja.env = 'sandbox';
    env.daraja.consumerKey = 'test-key';
    env.daraja.consumerSecret = 'test-secret';
    env.daraja.paybillNumber = '522522';
    env.daraja.passkey = 'test-passkey';
    env.daraja.callbackUrl = 'https://example.test/api/payments/webhooks/daraja';
    env.daraja.webhookToken = 'secret-cb-token';
    env.daraja.sendMoneyPhone = '0700123456';
    env.daraja.sendMoneyName = 'Ice Cream Shop Kilifi';

    adminToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: env.seedAdminUsername, password: env.seedAdminPassword })
    ).body.token;

    const cRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'mpesa_cashier',
        full_name: 'M-Pesa Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });
    cashierUser = cRes.body.user;

    cashierToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'mpesa_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    vanillaId = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    ).id;
    bananaSplitId = catRes.body.products.find((p: any) => p.name === 'Banana Split').id;
  }, 60000);

  afterAll(async () => {
    Object.assign(env.daraja, origDaraja);
    await db.close();
  });

  it('validates and normalizes Kenyan phone numbers and exposes safe config', async () => {
    expect(normalizeKenyanPhone('0712345678')).toBe('254712345678');
    expect(normalizeKenyanPhone('0112345678')).toBe('254112345678');
    expect(normalizeKenyanPhone('+254712345678')).toBe('254712345678');
    expect(() => normalizeKenyanPhone('12345')).toThrow();

    const cfgRes = await request(app)
      .get('/api/payments/mpesa/config')
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.body.paybillNumber).toBe('522522');
    expect(cfgRes.body.sendMoneyPhone).toBe('0700123456');
    expect(cfgRes.body.consumerSecret).toBeUndefined();
    expect(cfgRes.body.passkey).toBeUndefined();
  });

  it('handles Paybill C2B callbacks, account reference matching, duplicates, ambiguous & unmatched payments', async () => {
    // 1. Manual Paybill sale for KSh 500
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    expect(saleRes.status).toBe(201);
    expect(saleRes.body.sale.status).toBe('PENDING_PAYMENT');
    const saleId = saleRes.body.sale.id;
    const accountRef = saleRes.body.payments[0].account_reference;
    expect(accountRef).toMatch(/^KLF/);

    // 2. C2B Validation check
    const valOk = await request(app)
      .post('/api/payments/webhooks/c2b/validation?token=secret-cb-token')
      .send({ TransID: 'PB_VAL_1', TransAmount: '500' });
    expect(valOk.body.ResultCode).toBe(0);

    // 3. C2B Confirmation queues into unmatched_mpesa_payments instead of auto-settling (manual-only policy)
    const c2bPayload = {
      TransID: 'PB_TX_1001',
      TransAmount: '500.00',
      MSISDN: '254722000111',
      BillRefNumber: accountRef,
      FirstName: 'Amina',
      BusinessShortCode: '522522',
      TransTime: '20261123120000',
    };
    const cb1 = await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send(c2bPayload);
    expect(cb1.status).toBe(200);
    expect(cb1.body.ResultCode).toBe(0);

    // Duplicate C2B callback must be idempotent
    const cbDup = await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send(c2bPayload);
    expect(cbDup.status).toBe(200);

    // Sale MUST remain PENDING_PAYMENT until authorized human allocation/verification
    const statusRes = await request(app)
      .get(`/api/sales/${saleId}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(statusRes.body.saleStatus).toBe('PENDING_PAYMENT');
    expect(statusRes.body.payments[0].status).toBe('PENDING');

    // Admin manually allocates the queued C2B confirmation to the sale
    const unmList0 = await request(app)
      .get('/api/payments/unmatched')
      .set('Authorization', `Bearer ${adminToken}`);
    const queuedItem = unmList0.body.unmatched.find((u: any) => u.trans_id === 'PB_TX_1001');
    expect(queuedItem).toBeTruthy();

    const alloc0 = await request(app)
      .post(`/api/payments/unmatched/${queuedItem.id}/allocate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ paymentId: saleRes.body.payments[0].id });
    expect(alloc0.status).toBe(200);
    expect(alloc0.body.saleCompleted).toBe(true);

    const afterAllocStatus = await request(app)
      .get(`/api/sales/${saleId}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(afterAllocStatus.body.saleStatus).toBe('COMPLETED');
    expect(afterAllocStatus.body.payments[0].mpesa_receipt_number).toBe('PB_TX_1001');

    // 4. Ambiguous / unmatched C2B payment (two pending sales for KSh 150, no BillRefNumber)
    const sA = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-2',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });

    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_AMBIG_99',
        TransAmount: '150.00',
        MSISDN: '254799888777',
        FirstName: 'Juma',
      });

    // Neither sale should auto-complete
    const stA = await request(app)
      .get(`/api/sales/${sA.body.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(stA.body.saleStatus).toBe('PENDING_PAYMENT');

    // Admin allocates unmatched payment to sale A
    const unmList = await request(app)
      .get('/api/payments/unmatched')
      .set('Authorization', `Bearer ${adminToken}`);
    const unmItem = unmList.body.unmatched.find((u: any) => u.trans_id === 'PB_AMBIG_99');
    expect(unmItem).toBeTruthy();

    const allocRes = await request(app)
      .post(`/api/payments/unmatched/${unmItem.id}/allocate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ paymentId: sA.body.payments[0].id });
    expect(allocRes.status).toBe(200);
    expect(allocRes.body.saleCompleted).toBe(true);

    // 5. Incorrect or missing BusinessShortCode must NOT auto-settle; routes to unmatched queue
    const sShortcode = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const scRef = sShortcode.body.payments[0].account_reference;

    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_BAD_SC_01',
        TransAmount: '500.00',
        BillRefNumber: scRef,
        BusinessShortCode: '999999', // wrong Paybill!
      });

    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_MISSING_SC_02',
        TransAmount: '500.00',
        BillRefNumber: scRef,
        // missing BusinessShortCode!
      });

    const stSc = await request(app)
      .get(`/api/sales/${sShortcode.body.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(stSc.body.saleStatus).toBe('PENDING_PAYMENT');

    const unmAfterSc = await request(app)
      .get('/api/payments/unmatched')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(unmAfterSc.body.unmatched.some((u: any) => u.trans_id === 'PB_BAD_SC_01')).toBe(true);
    expect(unmAfterSc.body.unmatched.some((u: any) => u.trans_id === 'PB_MISSING_SC_02')).toBe(true);

    // 6. Strict BillRefNumber rules: missing ref w/ matching phone, wrong ref w/ matching phone,
    //    correct ref w/ wrong amount, and multiple pending payments with same account_reference
    const sStrict = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }], // KSh 500
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
        mpesaPhone: '0733445566',
      });
    const strictRef = sStrict.body.payments[0].account_reference;

    // 6a. Missing reference with matching phone and amount -> unmatched
    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_NO_REF_PHONE',
        TransAmount: '500.00',
        MSISDN: '254733445566',
        BusinessShortCode: '522522',
      });

    // 6b. Wrong reference with matching phone and amount -> unmatched
    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_WRONG_REF_PHONE',
        TransAmount: '500.00',
        MSISDN: '254733445566',
        BillRefNumber: 'WRONG-REF',
        BusinessShortCode: '522522',
      });

    // 6c. Correct reference but incorrect amount (including +/- KSh 0.01) -> unmatched
    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_WRONG_AMT',
        TransAmount: '450.00',
        MSISDN: '254733445566',
        BillRefNumber: strictRef,
        BusinessShortCode: '522522',
      });

    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_UNDER_1CENT',
        TransAmount: '499.99',
        MSISDN: '254733445566',
        BillRefNumber: strictRef,
        BusinessShortCode: '522522',
      });

    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_OVER_1CENT',
        TransAmount: '500.01',
        MSISDN: '254733445566',
        BillRefNumber: strictRef,
        BusinessShortCode: '522522',
      });

    const stStrict = await request(app)
      .get(`/api/sales/${sStrict.body.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(stStrict.body.saleStatus).toBe('PENDING_PAYMENT');

    const unmStrict = await request(app)
      .get('/api/payments/unmatched')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(unmStrict.body.unmatched.some((u: any) => u.trans_id === 'PB_NO_REF_PHONE')).toBe(true);
    expect(unmStrict.body.unmatched.some((u: any) => u.trans_id === 'PB_WRONG_REF_PHONE')).toBe(true);
    expect(unmStrict.body.unmatched.some((u: any) => u.trans_id === 'PB_WRONG_AMT')).toBe(true);
    expect(unmStrict.body.unmatched.some((u: any) => u.trans_id === 'PB_UNDER_1CENT')).toBe(true);
    expect(unmStrict.body.unmatched.some((u: any) => u.trans_id === 'PB_OVER_1CENT')).toBe(true);

    // 6d. Multiple pending payments with the same account_reference -> ambiguous -> unmatched
    const dupRefNum = 'KLF-SHARED-REF';
    const sDup1 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        receiptNumber: 'KLF-DUP-1',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const sDup2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-2',
        receiptNumber: 'KLF-DUP-2',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    await db.query('UPDATE payments SET account_reference = $1 WHERE id IN ($2, $3)', [
      dupRefNum,
      sDup1.body.payments[0].id,
      sDup2.body.payments[0].id,
    ]);

    await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send({
        TransID: 'PB_AMBIG_REF',
        TransAmount: '150.00',
        BillRefNumber: dupRefNum,
        BusinessShortCode: '522522',
      });

    const stDup1 = await request(app)
      .get(`/api/sales/${sDup1.body.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(stDup1.body.saleStatus).toBe('PENDING_PAYMENT');
  });

  it('enforces manual-only M-Pesa policy: rejects PAYBILL_STK, disables initiate-stk (410), ignores STK callbacks, and keeps legacy PAYBILL_STK records manually reconcilable', async () => {
    let fetchCalled = false;
    const mockDarajaFetch = (async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    // 1. Reject PAYBILL_STK at API validation & service level without external Daraja calls
    const apiStkRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_STK',
        mpesaPhone: '0712345678',
      });
    expect(apiStkRes.status).toBe(400);

    await expect(
      processSale(
        {
          terminalId: 'T-1',
          items: [{ productId: bananaSplitId, quantity: 1 }],
          payments: [
            { method: 'CASH', amount: 200, amountTendered: 200 },
            { method: 'MPESA', amount: 300, mpesaMode: 'PAYBILL_STK', mpesaPhone: '0712345678' } as any,
          ],
        },
        cashierUser,
        db,
        mockDarajaFetch
      )
    ).rejects.toThrow(/PAYBILL_STK.*disabled/i);
    expect(fetchCalled).toBe(false);

    // 2. Split Payment: Cash 200 + PAYBILL_MANUAL 300 = 500 stays PENDING_PAYMENT until verified
    const splitResult = await processSale(
      {
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        payments: [
          { method: 'CASH', amount: 200, amountTendered: 200 },
          { method: 'MPESA', amount: 300, mpesaMode: 'PAYBILL_MANUAL', mpesaPhone: '0712345678' },
        ],
      },
      cashierUser,
      db
    );
    expect(splitResult.sale.status).toBe('PENDING_PAYMENT');
    const mpesaLeg = splitResult.payments.find((p: any) => p.method === 'MPESA');

    // 3. initiate-stk endpoint is disabled (410)
    const initStkRes = await request(app)
      .post(`/api/payments/${mpesaLeg.id}/initiate-stk`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ mpesaPhone: '0712345678', confirmCustomerPresent: true });
    expect(initStkRes.status).toBe(410);

    // 4. Unauthorized STK webhook -> 401; Authorized STK webhook -> 200 ignored without settling
    expect((await request(app).post('/api/payments/webhooks/daraja?token=bad').send({})).status).toBe(401);

    const stkIgnoreRes = await request(app)
      .post('/api/payments/webhooks/daraja?token=secret-cb-token')
      .send({
        Body: {
          stkCallback: {
            CheckoutRequestID: 'CR-IGNORED-01',
            ResultCode: 0,
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 300 },
                { Name: 'MpesaReceiptNumber', Value: 'STK_IGNORED_01' },
              ],
            },
          },
        },
      });
    expect(stkIgnoreRes.status).toBe(200);
    expect(stkIgnoreRes.body.ResultCode).toBe(0);

    // 5. Legacy historical PAYBILL_STK row remains readable and manually reconcilable by Admin
    const legacySaleRes = await db.query<{ id: string }>(
      `INSERT INTO sales (
        receipt_number, client_tx_id, terminal_id, cashier_id,
        subtotal, discount_amount, total_amount, status
      ) VALUES ('KLF-LEGACY-STK-1', $1, 'T-HIST', $2, 150, 0, 150, 'PENDING_PAYMENT')
      RETURNING id`,
      [uuidv4(), cashierUser.id]
    );
    const legacySaleId = legacySaleRes.rows[0].id;
    const legacyPayRes = await db.query<{ id: string }>(
      `INSERT INTO payments (
        sale_id, method, mpesa_mode, status, amount, checkout_request_id, account_reference
      ) VALUES ($1, 'MPESA', 'PAYBILL_STK', 'PENDING', 150, 'CR-LEGACY-999', 'KLF-LEG-1')
      RETURNING id`,
      [legacySaleId]
    );
    const legacyPayId = legacyPayRes.rows[0].id;

    // STK callback targeting the legacy CheckoutRequestID must NOT settle it
    await request(app)
      .post('/api/payments/webhooks/stk?token=secret-cb-token')
      .send({
        Body: {
          stkCallback: {
            CheckoutRequestID: 'CR-LEGACY-999',
            ResultCode: 0,
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 150 },
                { Name: 'MpesaReceiptNumber', Value: 'LEG_AUTO_NOPE' },
              ],
            },
          },
        },
      });
    const legPendingStatus = await request(app)
      .get(`/api/sales/${legacySaleId}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(legPendingStatus.status).toBe(200);
    expect(legPendingStatus.body.saleStatus).toBe('PENDING_PAYMENT');
    expect(legPendingStatus.body.payments[0].mpesa_mode).toBe('PAYBILL_STK');

    // Admin manually reconciles the legacy PAYBILL_STK payment
    const legVerify = await request(app)
      .post(`/api/payments/${legacyPayId}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'LEG_MAN_150', receivedAmount: 150 });
    expect(legVerify.status).toBe(200);
    expect(legVerify.body.saleCompleted).toBe(true);
  });

  it('handles direct Send Money manual verification, blocks Cashiers, prevents duplicate codes & wrong amounts, and keeps offline cash safe', async () => {
    const smSale1 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }], // 500
        paymentMethod: 'MPESA',
        mpesaMode: 'SEND_MONEY',
        mpesaPhone: '0711223344',
      });
    expect(smSale1.status).toBe(201);
    const payId1 = smSale1.body.payments[0].id;

    // Cashier cannot verify Send Money
    const cashierVerify = await request(app)
      .post(`/api/payments/${payId1}/verify`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ transactionReference: 'SM_CODE_001', receivedAmount: 500 });
    expect(cashierVerify.status).toBe(403);

    // Incorrect amount is rejected
    const wrongAmtVerify = await request(app)
      .post(`/api/payments/${payId1}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'SM_CODE_001', receivedAmount: 300 });
    expect(wrongAmtVerify.status).toBe(400);

    // Valid Admin verification
    const okVerify = await request(app)
      .post(`/api/payments/${payId1}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        transactionReference: 'SM_CODE_001',
        receivedAmount: 500,
        payerPhone: '0711223344',
        transTime: new Date().toISOString(),
      });
    expect(okVerify.status).toBe(200);
    expect(okVerify.body.saleCompleted).toBe(true);

    // Reusing the same M-Pesa transaction code on another sale is blocked (409)
    const smSale2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'SEND_MONEY',
      });
    const dupCodeRes = await request(app)
      .post(`/api/payments/${smSale2.body.payments[0].id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'SM_CODE_001', receivedAmount: 500 });
    expect(dupCodeRes.status).toBe(409);

    // Offline sync records M-Pesa as PENDING_PAYMENT (never auto-confirmed)
    const offlineMpesa = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId: uuidv4(),
            receiptNumber: 'KLF-OFF-SM-1',
            terminalId: 'T-1',
            items: [{ productId: vanillaId, quantity: 1 }],
            paymentMethod: 'MPESA',
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(offlineMpesa.status).toBe(200);
    expect(offlineMpesa.body.results[0].status).toBe('SYNCED');
    expect(offlineMpesa.body.results[0].saleStatus).toBe('PENDING_PAYMENT');
  });

  it('rejects CARD for new online/offline sales, keeps manual M-Pesa ref PENDING until verified, and preserves historical CARD readability', async () => {
    // 1. Reject CARD via /api/sales (single & split)
    const cardSingleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'CARD',
      });
    expect(cardSingleRes.status).toBe(400);

    const cardSplitRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        payments: [
          { method: 'CASH', amount: 200, amountTendered: 200 },
          { method: 'CARD', amount: 300 },
        ],
      });
    expect(cardSplitRes.status).toBe(400);

    // 2. Reject CARD in service layer & offline sync
    await expect(
      processSale(
        {
          terminalId: 'T-1',
          items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
          paymentMethod: 'CARD' as any,
        },
        cashierUser,
        db
      )
    ).rejects.toThrow(/CARD.*disabled/i);

    const cardSyncRes = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId: uuidv4(),
            receiptNumber: 'KLF-CARD-OFF-1',
            terminalId: 'T-1',
            items: [{ productId: vanillaId, quantity: 1 }],
            paymentMethod: 'CARD',
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(cardSyncRes.status).toBe(400);

    // 3. Manual M-Pesa with cashier-entered transactionReference stays PENDING until Admin verifies
    const manualRefSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }], // 150
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
        transactionReference: '  manref9988  ',
      });
    expect(manualRefSale.status).toBe(201);
    expect(manualRefSale.body.sale.status).toBe('PENDING_PAYMENT');
    expect(manualRefSale.body.payments[0].status).toBe('PENDING');
    expect(manualRefSale.body.payments[0].verification_status).toBe('NOT_CONFIRMED');
    expect(manualRefSale.body.payments[0].transaction_reference).toBe('MANREF9988');

    const verifyManual = await request(app)
      .post(`/api/payments/${manualRefSale.body.payments[0].id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'MANREF9988', receivedAmount: 150 });
    expect(verifyManual.status).toBe(200);
    expect(verifyManual.body.saleCompleted).toBe(true);

    // 4. Historical CARD record remains readable in payment-status and reports
    const histCardSale = await db.query<{ id: string }>(
      `INSERT INTO sales (
        receipt_number, client_tx_id, terminal_id, cashier_id,
        subtotal, discount_amount, total_amount, status
      ) VALUES ('KLF-HIST-CARD-1', $1, 'T-HIST', $2, 150, 0, 150, 'COMPLETED')
      RETURNING id`,
      [uuidv4(), cashierUser.id]
    );
    await db.query(
      `INSERT INTO payments (
        sale_id, method, status, verification_status, amount, transaction_reference
      ) VALUES ($1, 'CARD', 'PAID', 'CONFIRMED', 150, 'HIST-CARD-AUTH-1')`,
      [histCardSale.rows[0].id]
    );

    const histStatus = await request(app)
      .get(`/api/sales/${histCardSale.rows[0].id}/payment-status`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(histStatus.status).toBe(200);
    expect(histStatus.body.saleStatus).toBe('COMPLETED');
    expect(histStatus.body.payments[0].method).toBe('CARD');
    expect(histStatus.body.payments[0].transaction_reference).toBe('HIST-CARD-AUTH-1');

    const repRes = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repRes.status).toBe(200);
    expect(Number(repRes.body.summary.other_collections)).toBeGreaterThanOrEqual(150);
  });

  it('settles sales consistently with KSh 0.01 rounding tolerance, blocks >0.01 shortfall, handles split & in-house settlements, and prevents repeat verification', async () => {
    // 1. Exact payment -> completes and blocks repeat verification without duplicate stock deduction
    const beforeCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const beforeVanillaStock = beforeCat.body.products.find((p: any) => p.id === vanillaId).stock_units;

    const exactSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-RND',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }], // 150
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    expect(exactSale.status).toBe(201);
    const exactPayId = exactSale.body.payments[0].id;

    const v1 = await request(app)
      .post(`/api/payments/${exactPayId}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'RND_EXACT_1', receivedAmount: 150 });
    expect(v1.status).toBe(200);
    expect(v1.body.saleCompleted).toBe(true);

    // Repeat verification must fail (400) and never double-deduct stock
    const v2 = await request(app)
      .post(`/api/payments/${exactPayId}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'RND_EXACT_2', receivedAmount: 150 });
    expect(v2.status).toBe(400);

    const afterCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const afterVanillaStock = afterCat.body.products.find((p: any) => p.id === vanillaId).stock_units;
    expect(afterVanillaStock).toBe(beforeVanillaStock - 1);

    // 2. Payment short by KSh 0.01 across split legs (CASH 50 + MPESA 99.99 = 149.99 on 150.00 sale) -> completes
    const tolSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-RND',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }], // 150
        payments: [
          { method: 'CASH', amount: 50, amountTendered: 50 },
          { method: 'MPESA', amount: 99.99, mpesaMode: 'PAYBILL_MANUAL' },
        ],
      });
    expect(tolSale.status).toBe(201);
    expect(tolSale.body.sale.status).toBe('PENDING_PAYMENT');
    const tolMpesaLeg = tolSale.body.payments.find((p: any) => p.method === 'MPESA');

    const tolVerify = await request(app)
      .post(`/api/payments/${tolMpesaLeg.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'RND_TOL_01', receivedAmount: 99.99 });
    expect(tolVerify.status).toBe(200);
    expect(tolVerify.body.saleCompleted).toBe(true);

    const tolStatus = await request(app)
      .get(`/api/sales/${tolSale.body.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(tolStatus.body.saleStatus).toBe('COMPLETED');

    // 3. Payment short by > KSh 0.01 (149.98 on 150.00 sale) -> stays PENDING_PAYMENT
    const shortSaleRes = await db.query<{ id: string }>(
      `INSERT INTO sales (
        receipt_number, client_tx_id, terminal_id, cashier_id,
        subtotal, discount_amount, total_amount, status
      ) VALUES ('KLF-SHORT-002', $1, 'T-RND', $2, 150, 0, 150, 'PENDING_PAYMENT')
      RETURNING id`,
      [uuidv4(), cashierUser.id]
    );
    const shortPayRes = await db.query<{ id: string }>(
      `INSERT INTO payments (
        sale_id, method, mpesa_mode, status, amount
      ) VALUES ($1, 'MPESA', 'PAYBILL_MANUAL', 'PENDING', 149.98)
      RETURNING id`,
      [shortSaleRes.rows[0].id]
    );
    const shortVerify = await request(app)
      .post(`/api/payments/${shortPayRes.rows[0].id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'RND_SHORT_02', receivedAmount: 149.98 });
    expect(shortVerify.status).toBe(200);
    expect(shortVerify.body.saleCompleted).toBe(false);

    const shortStatus = await request(app)
      .get(`/api/sales/${shortSaleRes.rows[0].id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(shortStatus.body.saleStatus).toBe('PENDING_PAYMENT');

    // 4. Multiple pending split-payment legs -> stays PENDING_PAYMENT until final leg is verified
    const multiSplit = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-RND',
        items: [{ productId: bananaSplitId, quantity: 1 }], // 500
        payments: [
          { method: 'MPESA', amount: 200, mpesaMode: 'PAYBILL_MANUAL' },
          { method: 'MPESA', amount: 300, mpesaMode: 'SEND_MONEY' },
        ],
      });
    expect(multiSplit.status).toBe(201);
    const [legA, legB] = multiSplit.body.payments;

    const vLegA = await request(app)
      .post(`/api/payments/${legA.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'RND_SPLIT_A', receivedAmount: 200 });
    expect(vLegA.status).toBe(200);
    expect(vLegA.body.saleCompleted).toBe(false);

    const vLegB = await request(app)
      .post(`/api/payments/${legB.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'RND_SPLIT_B', receivedAmount: 300 });
    expect(vLegB.status).toBe(200);
    expect(vLegB.body.saleCompleted).toBe(true);

    // 5. In-house settlement (UNPAID -> PARTIALLY_PAID -> PAID)
    const ihSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-RND',
        items: [{ productId: bananaSplitId, quantity: 1 }], // 500
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Staff Member',
        inHouseStatus: 'UNPAID',
      });
    expect(ihSale.status).toBe(201);
    const ihPayId = ihSale.body.payments[0].id;

    const ihPart = await request(app)
      .post(`/api/payments/${ihPayId}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'CASH', amount: 200 });
    expect(ihPart.status).toBe(200);
    expect(ihPart.body.in_house_status).toBe('PARTIALLY_PAID');
    expect(ihPart.body.outstanding_balance).toBe(300);

    const ihFull = await request(app)
      .post(`/api/payments/${ihPayId}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'MPESA', amount: 300, transactionReference: 'RND_IH_300' });
    expect(ihFull.status).toBe(200);
    expect(ihFull.body.in_house_status).toBe('PAID');
    expect(ihFull.body.outstanding_balance).toBe(0);
  });
});
