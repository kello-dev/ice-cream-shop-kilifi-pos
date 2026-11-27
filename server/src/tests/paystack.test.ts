import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Paystack Kenya M-Pesa STK Push Integration', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let origSecret = '';

  beforeAll(async () => {
    origSecret = env.paystack.secretKey;
    env.paystack.secretKey = 'sk_test_kilifi_pos_secret_12345';

    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    const loginRes = await request(app).post('/api/auth/login').send({
      username: env.seedAdminUsername,
      password: env.seedAdminPassword,
    });
    adminToken = loginRes.body.token;
  }, 60000);

  afterAll(async () => {
    env.paystack.secretKey = origSecret;
    await db.close();
  });

  it('reports stkPushEnabled=true and stkProvider=paystack when PAYSTACK_SECRET_KEY is set', async () => {
    const res = await request(app)
      .get('/api/payments/mpesa/config')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.stkPushEnabled).toBe(true);
    expect(res.body.stkProvider).toBe('paystack');
  });

  it('initiates Paystack M-Pesa STK push, rejects invalid webhook signatures, and settles sale on valid charge.success', async () => {
    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const singleScoop =
      catRes.body.products.find((p: any) => p.requires_flavour) || catRes.body.products[0];
    const vanilla = catRes.body.flavours[0];
    const initialStock = vanilla.stock_units;

    const originalFetch = globalThis.fetch;
    let chargePayload: any = null;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === 'https://api.paystack.co/charge') {
        chargePayload = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            status: true,
            message: 'Charge attempted',
            data: {
              status: 'pay_offline',
              reference: chargePayload.reference,
              display_text: 'Please check your phone to enter your M-Pesa PIN',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    let saleId = '';
    let paystackRef = '';
    try {
      const saleRes = await request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          items: [{ productId: singleScoop.id, flavourId: vanilla.id, quantity: 1 }],
          paymentMethod: 'MPESA',
          mpesaMode: 'PAYBILL_STK',
          mpesaPhone: '0712345678',
        });

      expect(saleRes.status).toBe(201);
      expect(saleRes.body.sale.status).toBe('PENDING_PAYMENT');
      saleId = saleRes.body.sale.id;
      paystackRef = saleRes.body.payments[0].checkout_request_id;
      expect(paystackRef).toBeTruthy();
      expect(chargePayload.currency).toBe('KES');
      expect(chargePayload.amount).toBe(Number(singleScoop.base_price) * 100);
      expect(chargePayload.mobile_money).toEqual({ phone: '+254712345678', provider: 'mpesa' });
    } finally {
      globalThis.fetch = originalFetch;
    }

    const webhookBody = JSON.stringify({
      event: 'charge.success',
      data: {
        status: 'success',
        reference: paystackRef,
        amount: Number(singleScoop.base_price) * 100,
        currency: 'KES',
        gateway_response: 'Approved',
        paid_at: new Date().toISOString(),
        customer: { phone: '+254712345678' },
      },
    });

    // Reject forged/invalid signature
    const badSigRes = await request(app)
      .post('/api/payments/webhooks/paystack')
      .set('x-paystack-signature', 'invalid_signature')
      .set('Content-Type', 'application/json')
      .send(webhookBody);
    expect(badSigRes.status).toBe(401);

    // Accept valid HMAC-SHA512 signature
    const validSig = crypto
      .createHmac('sha512', env.paystack.secretKey)
      .update(webhookBody)
      .digest('hex');

    const okSigRes = await request(app)
      .post('/api/payments/webhooks/paystack')
      .set('x-paystack-signature', validSig)
      .set('Content-Type', 'application/json')
      .send(webhookBody);
    expect(okSigRes.status).toBe(200);
    expect(okSigRes.body.received).toBe(true);

    // Sale should now be COMPLETED and stock deducted once
    const checkSale = await request(app)
      .get(`/api/sales/${saleId}/payment-status`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(checkSale.status).toBe(200);
    expect(checkSale.body.saleStatus).toBe('COMPLETED');
    expect(checkSale.body.payments[0].status).toBe('PAID');
    expect(checkSale.body.payments[0].verification_status).toBe('CONFIRMED');

    const afterCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const afterVanilla = afterCat.body.flavours.find((f: any) => f.id === vanilla.id);
    expect(afterVanilla.stock_units).toBe(initialStock - 1);

    // Replay webhook must be idempotent (no double deduction)
    const replayRes = await request(app)
      .post('/api/payments/webhooks/paystack')
      .set('x-paystack-signature', validSig)
      .set('Content-Type', 'application/json')
      .send(webhookBody);
    expect(replayRes.status).toBe(200);

    const replayCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const replayVanilla = replayCat.body.flavours.find((f: any) => f.id === vanilla.id);
    expect(replayVanilla.stock_units).toBe(initialStock - 1);
  });
});
