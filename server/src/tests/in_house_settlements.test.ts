import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('In-House Outstanding Payments, Partial/Full Settlement & Accounting', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashierToken = '';
  let vanillaId = '';
  let bananaSplitId = '';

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

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'ih_cashier', full_name: 'IH Cashier', password: 'Password123!', role: 'CASHIER' });

    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'ih_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    vanillaId = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    ).id;
    bananaSplitId = catRes.body.products.find((p: any) => p.name === 'Banana Split').id;
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('supports PAID and default UNPAID in-house consumption, deducts stock regardless of status, and tracks partial/full settlement accurately', async () => {
    const stockBefore = Number(
      (await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [vanillaId]))
        .rows[0].stock_units
    );

    // 1. Normal cash sale (KSh 150) for accounting comparison
    const normalRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-IH',
        items: [{ productId: vanillaId, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: 150,
      });
    expect(normalRes.status).toBe(201);

    // 2. Paid In-House consumption (KSh 500 via MPESA)
    const paidIhRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-IH',
        items: [{ productId: bananaSplitId, quantity: 1 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Director A',
        inHouseStatus: 'PAID',
        inHousePaidMethod: 'MPESA',
        transactionReference: 'IH-MPESA-01',
      });
    expect(paidIhRes.status).toBe(201);
    expect(paidIhRes.body.payments[0].in_house_status).toBe('PAID');
    expect(Number(paidIhRes.body.payments[0].in_house_amount_paid)).toBe(500);

    // 3. Unpaid In-House consumption (default UNPAID, KSh 300 = 2x Vanilla)
    const unpaidIhRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-IH',
        items: [{ productId: vanillaId, quantity: 2 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Staff Member B',
      });
    expect(unpaidIhRes.status).toBe(201);
    const unpaidPayId = unpaidIhRes.body.payments[0].id;
    expect(unpaidIhRes.body.payments[0].in_house_status).toBe('UNPAID');
    expect(Number(unpaidIhRes.body.payments[0].in_house_amount_paid)).toBe(0);

    // Stock deducted for BOTH normal sale (1) and unpaid in-house (2) = 3 total
    const stockAfter = Number(
      (await db.query<{ stock_units: string }>('SELECT stock_units FROM products WHERE id = $1', [vanillaId]))
        .rows[0].stock_units
    );
    expect(stockAfter).toBe(stockBefore - 3);

    // Cashier cannot view or settle in-house outstanding balances (403)
    expect(
      (await request(app).get('/api/payments/in-house').set('Authorization', `Bearer ${cashierToken}`)).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/payments/${unpaidPayId}/settle-in-house`)
          .set('Authorization', `Bearer ${cashierToken}`)
          .send({ settledMethod: 'CASH', amount: 100 })
      ).status
    ).toBe(403);

    // Report before settlement:
    // normal_sales_value = 150, in_house_consumption_value = 800, in_house_amount_paid = 500, in_house_outstanding_value = 300
    // actual_cash_collected = 150, actual_mpesa_collected = 500
    const rep1 = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(rep1.status).toBe(200);
    expect(rep1.body.summary.normal_sales_value).toBe(150);
    expect(rep1.body.summary.in_house_consumption_value).toBe(800);
    expect(rep1.body.summary.in_house_amount_paid).toBe(500);
    expect(rep1.body.summary.in_house_outstanding_value).toBe(300);
    expect(rep1.body.summary.actual_cash_collected).toBe(150);
    expect(rep1.body.summary.actual_mpesa_collected).toBe(500);

    // 4. Reject overpayment (> 300)
    const overpay = await request(app)
      .post(`/api/payments/${unpaidPayId}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'CASH', amount: 350 });
    expect(overpay.status).toBe(400);

    // 5. Partial settlement (KSh 120 CASH) with idempotency key
    const settleId1 = crypto.randomUUID();
    const part1 = await request(app)
      .post(`/api/payments/${unpaidPayId}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'CASH', amount: 120, clientSettlementId: settleId1 });
    expect(part1.status).toBe(200);
    expect(part1.body.in_house_status).toBe('PARTIALLY_PAID');
    expect(part1.body.amount_paid).toBe(120);
    expect(part1.body.outstanding_balance).toBe(180);

    // Duplicate submission with same clientSettlementId is rejected (409)
    const dupPart1 = await request(app)
      .post(`/api/payments/${unpaidPayId}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'CASH', amount: 120, clientSettlementId: settleId1 });
    expect(dupPart1.status).toBe(409);

    // Filter /api/payments/in-house by PARTIALLY_PAID & person
    const listPart = await request(app)
      .get('/api/payments/in-house?status=PARTIALLY_PAID&person=Staff')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listPart.status).toBe(200);
    expect(listPart.body.records.length).toBe(1);
    expect(listPart.body.records[0].outstanding_balance).toBe(180);

    // 6. Settle remaining KSh 180 via MPESA
    const part2 = await request(app)
      .post(`/api/payments/${unpaidPayId}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        settledMethod: 'MPESA',
        amount: 180,
        transactionReference: 'MPESA-SETTLE-180',
        clientSettlementId: crypto.randomUUID(),
      });
    expect(part2.status).toBe(200);
    expect(part2.body.in_house_status).toBe('PAID');
    expect(part2.body.amount_paid).toBe(300);
    expect(part2.body.outstanding_balance).toBe(0);

    // Further settlement after PAID is rejected (400)
    const extraSettle = await request(app)
      .post(`/api/payments/${unpaidPayId}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'CASH', amount: 10 });
    expect(extraSettle.status).toBe(400);

    // Final report:
    // normal_sales_value still 150 (no duplicate revenue)
    // in_house_consumption_value still 800, in_house_amount_paid = 800, in_house_outstanding_value = 0
    // actual_cash_collected = 150 + 120 = 270, actual_mpesa_collected = 500 + 180 = 680
    const rep2 = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(rep2.status).toBe(200);
    expect(rep2.body.summary.normal_sales_value).toBe(150);
    expect(rep2.body.summary.in_house_consumption_value).toBe(800);
    expect(rep2.body.summary.in_house_amount_paid).toBe(800);
    expect(rep2.body.summary.in_house_outstanding_value).toBe(0);
    expect(rep2.body.summary.actual_cash_collected).toBe(270);
    expect(rep2.body.summary.actual_mpesa_collected).toBe(680);
    expect(rep2.body.summary.actual_money_collected).toBe(950);

    // Audit trail recorded both settlements
    const auditRes = await db.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at ASC`,
      [unpaidPayId]
    );
    expect(auditRes.rows.map((r) => r.action)).toEqual([
      'IN_HOUSE_PARTIAL_SETTLEMENT',
      'IN_HOUSE_SETTLED',
    ]);
  });
});
