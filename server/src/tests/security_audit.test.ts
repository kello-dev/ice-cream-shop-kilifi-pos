import jwt from 'jsonwebtoken';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Security Audit Regression Suite', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashier1Token = '';
  let cashier2Token = '';
  let cashier1Id = '';
  let vanillaId = '';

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
      .send({ username: 'sec_cashier1', full_name: 'Sec Cashier 1', password: 'Password123!', role: 'CASHIER' });
    cashier1Id = c1.body.user.id;

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'sec_cashier2', full_name: 'Sec Cashier 2', password: 'Password123!', role: 'CASHIER' });

    cashier1Token = (
      await request(app).post('/api/auth/login').send({ username: 'sec_cashier1', password: 'Password123!' })
    ).body.token;
    cashier2Token = (
      await request(app).post('/api/auth/login').send({ username: 'sec_cashier2', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    vanillaId = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    ).id;
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('rejects missing, malformed, wrong-secret, and expired JWT tokens', async () => {
    expect((await request(app).get('/api/auth/me')).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Bearer not.a.jwt')).status).toBe(401);

    const wrongSecretToken = jwt.sign({ sub: cashier1Id, role: 'ADMIN' }, 'wrong-secret');
    expect(
      (await request(app).get('/api/auth/me').set('Authorization', `Bearer ${wrongSecretToken}`)).status
    ).toBe(401);

    const expiredToken = jwt.sign({ sub: cashier1Id, role: 'CASHIER' }, env.jwtSecret, { expiresIn: -10 });
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expiredToken}`)).status).toBe(
      401
    );
  });

  it('prevents privilege escalation, unauthorized admin endpoints, and cross-cashier IDOR', async () => {
    // Cashier cannot access admin/manager endpoints
    expect(
      (
        await request(app)
          .post('/api/users')
          .set('Authorization', `Bearer ${cashier1Token}`)
          .send({ username: 'hacker', full_name: 'Hacker', password: 'Password123!', role: 'ADMIN' })
      ).status
    ).toBe(403);

    expect(
      (
        await request(app)
          .put('/api/settings')
          .set('Authorization', `Bearer ${cashier1Token}`)
          .send({ tax_config: { rate: 0, inclusive: true, label: 'VAT' } })
      ).status
    ).toBe(403);

    expect(
      (await request(app).get('/api/reports/overview').set('Authorization', `Bearer ${cashier1Token}`)).status
    ).toBe(403);

    // Cashier cannot self-authorize a discount
    const discRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-SEC',
        items: [{ productId: vanillaId, quantity: 1 }],
        discountAmount: 50,
        discountAuthorizedBy: cashier1Id,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(discRes.status).toBe(403);

    // Create a sale as cashier 1; cashier 2 cannot inspect its payment status or refund it
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-SEC',
        items: [{ productId: vanillaId, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: 150,
      });
    expect(saleRes.status).toBe(201);
    const saleId = saleRes.body.sale.id;

    expect(
      (
        await request(app)
          .get(`/api/sales/${saleId}/payment-status`)
          .set('Authorization', `Bearer ${cashier2Token}`)
      ).status
    ).toBe(403);

    expect(
      (
        await request(app)
          .post(`/api/sales/${saleId}/refund`)
          .set('Authorization', `Bearer ${cashier1Token}`)
          .send({ reason: 'Unauthorized refund attempt' })
      ).status
    ).toBe(403);
  });

  it('handles SQL injection attempts, malformed query limits, and non-UUID params safely', async () => {
    const sqliLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: "' OR 1=1 --", password: 'anything' });
    expect(sqliLogin.status).toBe(401);

    const badLimit = await request(app)
      .get('/api/sales?limit=abc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(badLimit.status).toBe(200);

    const badUuid = await request(app)
      .get('/api/sales/not-a-valid-uuid/payment-status')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(badUuid.status).toBe(400);
  });

  it('audits failed logins without passwords and enforces brute-force rate limiting', async () => {
    for (let i = 0; i < 20; i++) {
      const r = await request(app)
        .post('/api/auth/login')
        .send({ username: 'brute_target', password: `WrongPass${i}` });
      expect(r.status).toBe(401);
    }

    const blocked = await request(app)
      .post('/api/auth/login')
      .send({ username: 'brute_target', password: 'WrongPassFinal' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();

    const auditRes = await db.query<{ action: string; details: any }>(
      `SELECT action, details FROM audit_logs WHERE action = 'USER_LOGIN_FAILED' ORDER BY created_at DESC LIMIT 1`
    );
    expect(auditRes.rows.length).toBe(1);
    expect(JSON.stringify(auditRes.rows[0].details)).not.toContain('WrongPass');
  });

  it('fails closed on M-Pesa webhooks in production when DARAJA_WEBHOOK_TOKEN is unset', async () => {
    const origEnv = env.nodeEnv;
    const origToken = env.daraja.webhookToken;
    try {
      env.nodeEnv = 'production';
      env.daraja.webhookToken = '';
      const res = await request(app)
        .post('/api/payments/webhooks/daraja')
        .send({ Body: { stkCallback: { CheckoutRequestID: 'ws_CO_123', ResultCode: 0 } } });
      expect(res.status).toBe(401);
    } finally {
      env.nodeEnv = origEnv;
      env.daraja.webhookToken = origToken;
    }
  });
});
