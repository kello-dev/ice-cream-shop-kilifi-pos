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

  it('reports stkPushEnabled=false, stkProvider=none, manualOnly=true even when PAYSTACK_SECRET_KEY is set', async () => {
    const res = await request(app)
      .get('/api/payments/mpesa/config')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.stkPushEnabled).toBe(false);
    expect(res.body.stkProvider).toBe('none');
    expect(res.body.manualOnly).toBe(true);
  });

  it('rejects PAYBILL_STK sales, disables check-paystack (410), and ignores Paystack webhooks without settling sales or stock', async () => {
    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const singleScoop =
      catRes.body.products.find((p: any) => p.requires_flavour) || catRes.body.products[0];
    const vanilla =
      (singleScoop.flavour_id
        ? catRes.body.flavours.find((f: any) => f.id === singleScoop.flavour_id)
        : null) || catRes.body.flavours[0];
    const initialStock = vanilla.stock_units;

    // 1. PAYBILL_STK sale is rejected at API validation
    const rejectedStkSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        items: [{ productId: singleScoop.id, flavourId: vanilla.id, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_STK',
        mpesaPhone: '0712345678',
      });
    expect(rejectedStkSale.status).toBe(400);

    // 2. Manual Paybill sale stays PENDING_PAYMENT
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        items: [{ productId: singleScoop.id, flavourId: vanilla.id, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
        mpesaPhone: '0712345678',
      });
    expect(saleRes.status).toBe(201);
    expect(saleRes.body.sale.status).toBe('PENDING_PAYMENT');
    const saleId = saleRes.body.sale.id;
    const paymentId = saleRes.body.payments[0].id;
    const paystackRef = saleRes.body.payments[0].account_reference;

    // 3. check-paystack endpoint is disabled (410) and writes audit log
    const checkRes = await request(app)
      .post(`/api/payments/${paymentId}/check-paystack`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(checkRes.status).toBe(410);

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

    // 4. Reject forged/invalid signature
    const badSigRes = await request(app)
      .post('/api/payments/webhooks/paystack')
      .set('x-paystack-signature', 'invalid_signature')
      .set('Content-Type', 'application/json')
      .send(webhookBody);
    expect(badSigRes.status).toBe(401);

    // 5. Valid HMAC-SHA512 signature is safely ignored (no settlement, no stock deduction)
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
    expect(okSigRes.body.ignored).toBe(true);

    const checkSale = await request(app)
      .get(`/api/sales/${saleId}/payment-status`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(checkSale.status).toBe(200);
    expect(checkSale.body.saleStatus).toBe('PENDING_PAYMENT');
    expect(checkSale.body.payments[0].status).toBe('PENDING');

    const afterCat = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    const afterVanilla = afterCat.body.flavours.find((f: any) => f.id === vanilla.id);
    expect(afterVanilla.stock_units).toBe(initialStock - 1);

    const auditRes = await db.query(
      `SELECT action FROM audit_logs WHERE action IN ('AUTOMATED_PAYMENT_CHECK_REJECTED', 'PAYSTACK_CALLBACK_IGNORED')`
    );
    const actions = auditRes.rows.map((r: any) => r.action);
    expect(actions).toContain('AUTOMATED_PAYMENT_CHECK_REJECTED');
    expect(actions).toContain('PAYSTACK_CALLBACK_IGNORED');
  });
});
