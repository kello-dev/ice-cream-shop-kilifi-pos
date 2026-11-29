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

    // 3. C2B Confirmation matched by exact amount + account_reference (BillRefNumber)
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

    // Duplicate C2B callback must be idempotent
    const cbDup = await request(app)
      .post('/api/payments/webhooks/c2b/confirmation?token=secret-cb-token')
      .send(c2bPayload);
    expect(cbDup.status).toBe(200);

    const statusRes = await request(app)
      .get(`/api/sales/${saleId}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(statusRes.body.saleStatus).toBe('COMPLETED');
    expect(statusRes.body.payments[0].mpesa_receipt_number).toBe('PB_TX_1001');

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

  it('handles Paybill STK Push (CustomerPayBillOnline), failures, cancels, timeouts, concurrent split callbacks & wrong amount', async () => {
    let lastStkBody: any = null;
    const mockDarajaFetch = (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/oauth/v1/generate')) {
        return new Response(JSON.stringify({ access_token: 'mock-access-token' }), { status: 200 });
      }
      lastStkBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          MerchantRequestID: `MR-${Date.now()}`,
          CheckoutRequestID: `CR-${lastStkBody.AccountReference}-${Math.random().toString(36).slice(2, 6)}`,
          ResponseCode: '0',
          ResponseDescription: 'Success',
          CustomerMessage: 'Success. Request accepted for processing',
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    // 1. Split Payment: Cash 200 + Paybill STK 300 = 500
    const splitResult = await processSale(
      {
        terminalId: 'T-1',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        payments: [
          { method: 'CASH', amount: 200, amountTendered: 200 },
          { method: 'MPESA', amount: 300, mpesaMode: 'PAYBILL_STK', mpesaPhone: '0712345678' },
        ],
      },
      cashierUser,
      db,
      mockDarajaFetch
    );

    expect(lastStkBody.TransactionType).toBe('CustomerPayBillOnline');
    expect(lastStkBody.BusinessShortCode).toBe('522522');
    expect(lastStkBody.PartyB).toBe('522522');
    expect(lastStkBody.PhoneNumber).toBe('254712345678');
    expect(splitResult.sale.status).toBe('PENDING_PAYMENT');

    const mpesaLeg = splitResult.payments.find((p: any) => p.method === 'MPESA');
    const checkoutId = mpesaLeg.checkout_request_id;

    // 2. Wrong amount in STK callback -> FAILED, sale remains PENDING_PAYMENT
    await request(app)
      .post('/api/payments/webhooks/daraja?token=secret-cb-token')
      .send({
        Body: {
          stkCallback: {
            CheckoutRequestID: checkoutId,
            ResultCode: 0,
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 100 },
                { Name: 'MpesaReceiptNumber', Value: 'WRONG_AMT_01' },
              ],
            },
          },
        },
      });
    let st = await request(app)
      .get(`/api/sales/${splitResult.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(st.body.saleStatus).toBe('PENDING_PAYMENT');
    expect(st.body.payments.find((p: any) => p.method === 'MPESA').status).toBe('FAILED');

    // 3. Concurrent STK success callbacks for same CheckoutRequestID -> settles once
    const stkOk = await processSale(
      {
        terminalId: 'T-1',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }], // 150
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_STK',
        mpesaPhone: '0712345678',
      },
      cashierUser,
      db,
      mockDarajaFetch
    );
    const okCheckoutId = stkOk.payments[0].checkout_request_id;

    const cbPayload = {
      Body: {
        stkCallback: {
          CheckoutRequestID: okCheckoutId,
          ResultCode: 0,
          CallbackMetadata: {
            Item: [
              { Name: 'Amount', Value: 150 },
              { Name: 'MpesaReceiptNumber', Value: 'STK_CONC_777' },
              { Name: 'PhoneNumber', Value: 254712345678 },
            ],
          },
        },
      },
    };
    const [r1, r2] = await Promise.all([
      request(app).post('/api/payments/webhooks/daraja?token=secret-cb-token').send(cbPayload),
      request(app).post('/api/payments/webhooks/daraja?token=secret-cb-token').send(cbPayload),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    st = await request(app)
      .get(`/api/sales/${stkOk.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(st.body.saleStatus).toBe('COMPLETED');
    expect(st.body.payments[0].status).toBe('PAID');

    // 4. Failed (1), Cancelled (1032), Timed Out (1037)
    for (const tc of [
      { code: 1, expected: 'FAILED' },
      { code: 1032, expected: 'CANCELLED' },
      { code: 1037, expected: 'TIMED_OUT' },
    ]) {
      const s = await processSale(
        {
          terminalId: 'T-1',
          items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
          paymentMethod: 'MPESA',
          mpesaMode: 'PAYBILL_STK',
          mpesaPhone: '0712345678',
        },
        cashierUser,
        db,
        mockDarajaFetch
      );
      await request(app)
        .post('/api/payments/webhooks/daraja?token=secret-cb-token')
        .send({
          Body: {
            stkCallback: {
              CheckoutRequestID: s.payments[0].checkout_request_id,
              ResultCode: tc.code,
              ResultDesc: tc.expected,
            },
          },
        });
      const resSt = await request(app)
        .get(`/api/sales/${s.sale.id}/payment-status`)
        .set('Authorization', `Bearer ${cashierToken}`);
      expect(resSt.body.payments[0].status).toBe(tc.expected);
    }

    // 5. Invalid & unauthorized callbacks
    expect((await request(app).post('/api/payments/webhooks/daraja?token=bad').send({})).status).toBe(401);
    expect(
      (await request(app).post('/api/payments/webhooks/daraja?token=secret-cb-token').send({ bad: 1 })).status
    ).toBe(400);

    // 6. Concurrent STK callback + manual verification race on same payment -> only one settles
    const raceSale = await processSale(
      {
        terminalId: 'T-1',
        items: [{ productId: vanillaId, hasToppings: false, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_STK',
        mpesaPhone: '0712345678',
      },
      cashierUser,
      db,
      mockDarajaFetch
    );
    const racePayId = raceSale.payments[0].id;
    const raceCheckoutId = raceSale.payments[0].checkout_request_id;

    const [cbRace, manualRace] = await Promise.all([
      request(app)
        .post('/api/payments/webhooks/daraja?token=secret-cb-token')
        .send({
          Body: {
            stkCallback: {
              CheckoutRequestID: raceCheckoutId,
              ResultCode: 0,
              CallbackMetadata: {
                Item: [
                  { Name: 'Amount', Value: 150 },
                  { Name: 'MpesaReceiptNumber', Value: 'RACE_CB_111' },
                ],
              },
            },
          },
        }),
      request(app)
        .post(`/api/payments/${racePayId}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ transactionReference: 'RACE_MAN_222', receivedAmount: 150 }),
    ]);

    expect(cbRace.status).toBe(200);
    expect([200, 400]).toContain(manualRace.status);
    const raceStatus = await request(app)
      .get(`/api/sales/${raceSale.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(raceStatus.body.saleStatus).toBe('COMPLETED');
    expect(raceStatus.body.settledAmount).toBe(150);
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
});
