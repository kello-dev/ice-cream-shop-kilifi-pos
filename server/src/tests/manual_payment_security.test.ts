import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Manual M-Pesa & In-House Payment Security Patch (FIND-PAY-001 to 004)', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashierToken = '';
  let waterId = '';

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
      .send({
        username: 'pay_cashier',
        full_name: 'Payment Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });

    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'pay_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    waterId = catRes.body.products.find((p: any) => p.name === 'Water 500ml').id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('FIND-PAY-001: normalizes M-Pesa references, rejects invalid formats, and blocks case-insensitive duplicates', async () => {
    const createMpesaSale = async () =>
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          terminalId: 'T-PAY',
          items: [{ productId: waterId, quantity: 2 }],
          paymentMethod: 'MPESA',
          mpesaMode: 'PAYBILL_MANUAL',
        });

    const s1 = await createMpesaSale();
    const s2 = await createMpesaSale();
    const p1 = s1.body.payments[0].id;
    const p2 = s2.body.payments[0].id;

    // Invalid formats -> 400
    for (const badRef of ['ab', 'bad ref!', '<script>123']) {
      const bad = await request(app)
        .post(`/api/payments/${p1}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ transactionReference: badRef });
      expect(bad.status).toBe(400);
    }

    // Valid with lowercase + surrounding whitespace -> normalized to uppercase trimmed
    const ok1 = await request(app)
      .post(`/api/payments/${p1}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: '  sgr123abc9  ' });
    expect(ok1.status).toBe(200);

    const p1Row = await db.query(
      'SELECT transaction_reference, mpesa_receipt_number FROM payments WHERE id = $1',
      [p1]
    );
    expect(p1Row.rows[0].transaction_reference).toBe('SGR123ABC9');
    expect(p1Row.rows[0].mpesa_receipt_number).toBe('SGR123ABC9');

    // Duplicate with different casing/whitespace -> 409
    const dup = await request(app)
      .post(`/api/payments/${p2}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'SGR123ABC9' });
    expect(dup.status).toBe(409);

    const p2Row = await db.query('SELECT status FROM payments WHERE id = $1', [p2]);
    expect(p2Row.rows[0].status).toBe('PENDING');
  });

  it('FIND-PAY-002: enforces M-Pesa ref on In-House MPESA settlements, blocks cross-table & concurrent duplicates, and preserves Cash + clientSettlementId idempotency', async () => {
    const createInHouse = async (person: string, qty: number) =>
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          terminalId: 'T-IH',
          items: [{ productId: waterId, quantity: qty }],
          paymentMethod: 'IN_HOUSE',
          inHousePerson: person,
          inHouseStatus: 'UNPAID',
        });

    const ih1 = (await createInHouse('Guest A', 4)).body.payments[0].id; // KSh 200
    const ih2 = (await createInHouse('Guest B', 2)).body.payments[0].id; // KSh 100
    const ih3 = (await createInHouse('Guest C', 2)).body.payments[0].id; // KSh 100

    // Missing or invalid M-Pesa ref on MPESA settlement -> 400
    const missingRef = await request(app)
      .post(`/api/payments/${ih1}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'MPESA', amount: 100 });
    expect(missingRef.status).toBe(400);

    const badRef = await request(app)
      .post(`/api/payments/${ih1}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'MPESA', amount: 100, transactionReference: 'bad ref!' });
    expect(badRef.status).toBe(400);

    // Reusing regular payment M-Pesa ref -> 409
    const reuseFromPay = await request(app)
      .post(`/api/payments/${ih1}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'MPESA', amount: 100, transactionReference: 'sgr123abc9' });
    expect(reuseFromPay.status).toBe(409);

    // Valid partial MPESA settlement with clientSettlementId -> 200
    const clientSettleId = crypto.randomUUID();
    const partialOk = await request(app)
      .post(`/api/payments/${ih1}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        settledMethod: 'MPESA',
        amount: 100,
        transactionReference: '  ih_mpesa_777  ',
        clientSettlementId: clientSettleId,
      });
    expect(partialOk.status).toBe(200);
    expect(partialOk.body.in_house_status).toBe('PARTIALLY_PAID');

    // Duplicate retry with same clientSettlementId -> 409
    const retrySameClient = await request(app)
      .post(`/api/payments/${ih1}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        settledMethod: 'MPESA',
        amount: 100,
        transactionReference: 'IH_MPESA_888',
        clientSettlementId: clientSettleId,
      });
    expect(retrySameClient.status).toBe(409);

    // Valid Cash settlement without M-Pesa ref completes remaining balance -> 200
    const cashFinish = await request(app)
      .post(`/api/payments/${ih1}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'CASH', amount: 100 });
    expect(cashFinish.status).toBe(200);
    expect(cashFinish.body.in_house_status).toBe('PAID');

    // Concurrent duplicate MPESA settlement attempts with same normalized ref -> 1 succeeds (200), 1 rejected (409)
    const [c1, c2] = await Promise.all([
      request(app)
        .post(`/api/payments/${ih2}/settle-in-house`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          settledMethod: 'MPESA',
          amount: 100,
          transactionReference: 'CONC_REF_999',
          clientSettlementId: crypto.randomUUID(),
        }),
      request(app)
        .post(`/api/payments/${ih3}/settle-in-house`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          settledMethod: 'MPESA',
          amount: 100,
          transactionReference: 'conc_ref_999',
          clientSettlementId: crypto.randomUUID(),
        }),
    ]);
    expect([c1.status, c2.status].sort()).toEqual([200, 409]);

    // Regular M-Pesa verify also blocks ref already used in in_house_settlements -> 409
    const sMpesa = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-IH',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const mpesaPayId = sMpesa.body.payments[0].id;
    const reuseFromIh = await request(app)
      .post(`/api/payments/${mpesaPayId}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'IH_MPESA_777' });
    expect(reuseFromIh.status).toBe(409);
  });

  it('FIND-PAY-003 & FIND-PAY-004: blocks In-House settlement and unmatched allocation against refunded sales/payments with zero side effects', async () => {
    // 1. Refunded In-House sale cannot be settled
    const ihSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-REF',
        items: [{ productId: waterId, quantity: 2 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Refunded Guest',
        inHouseStatus: 'UNPAID',
      });
    const ihSaleId = ihSale.body.sale.id;
    const ihPayId = ihSale.body.payments[0].id;

    await request(app)
      .post(`/api/sales/${ihSaleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Test refund guard on in-house' });

    const countBefore = await db.query('SELECT COUNT(*)::int AS cnt FROM in_house_settlements WHERE payment_id = $1', [
      ihPayId,
    ]);
    const settleRefunded = await request(app)
      .post(`/api/payments/${ihPayId}/settle-in-house`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ settledMethod: 'CASH', amount: 100 });
    expect(settleRefunded.status).toBe(400);

    const countAfter = await db.query('SELECT COUNT(*)::int AS cnt FROM in_house_settlements WHERE payment_id = $1', [
      ihPayId,
    ]);
    expect(countAfter.rows[0].cnt).toBe(countBefore.rows[0].cnt);

    // 2. Unmatched allocation: rejected on refunded sale/payment, succeeds on valid pending payment
    const mpesaRefundSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-REF',
        items: [{ productId: waterId, quantity: 2 }], // KSh 100
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    await request(app)
      .post(`/api/sales/${mpesaRefundSale.body.sale.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Refund before unmatched allocate' });

    const unmIns = await db.query<{ id: string }>(
      `INSERT INTO unmatched_mpesa_payments (trans_id, trans_amount, msisdn, bill_ref_number, status, raw_payload)
       VALUES ('UNM_TEST_001', 100, '254712345678', 'UNKNOWN', 'UNMATCHED', '{}'::jsonb)
       RETURNING id`
    );
    const unmId = unmIns.rows[0].id;

    const allocRefunded = await request(app)
      .post(`/api/payments/unmatched/${unmId}/allocate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ paymentId: mpesaRefundSale.body.payments[0].id });
    expect(allocRefunded.status).toBe(400);

    const unmStillUnmatched = await db.query('SELECT status FROM unmatched_mpesa_payments WHERE id = $1', [unmId]);
    expect(unmStillUnmatched.rows[0].status).toBe('UNMATCHED');

    // Valid allocation succeeds
    const validMpesaSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-REF',
        items: [{ productId: waterId, quantity: 2 }], // KSh 100
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const allocValid = await request(app)
      .post(`/api/payments/unmatched/${unmId}/allocate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ paymentId: validMpesaSale.body.payments[0].id });
    expect(allocValid.status).toBe(200);
    expect(allocValid.body.saleCompleted).toBe(true);
  });

  it('FIND-PAY-005 & FIND-PAY-006: enforces M-Pesa ref integrity on direct sales, unmatched allocation, concurrent cross-endpoint races, and zero partial mutations on rejection', async () => {
    // 1. Direct MPESA sale with lowercase + whitespace ref -> normalized uppercase
    const directOk = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-DIR',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
        transactionReference: '  dir_mpesa_001  ',
      });
    expect(directOk.status).toBe(201);
    expect(directOk.body.payments[0].transaction_reference).toBe('DIR_MPESA_001');

    // 2. Duplicate ref on direct MPESA sale -> 409, and stock/sales/movements unchanged
    const stockBefore = (
      await db.query<{ stock_units: number }>('SELECT stock_units FROM products WHERE id = $1', [waterId])
    ).rows[0].stock_units;
    const salesBefore = (await db.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM sales')).rows[0].cnt;

    const directDup = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-DIR',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
        transactionReference: 'dir_mpesa_001',
      });
    expect(directDup.status).toBe(409);

    // Duplicate against existing in_house_settlements ref on direct IN_HOUSE PAID MPESA sale -> 409
    const directIhDup = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-DIR',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Direct Guest',
        inHouseStatus: 'PAID',
        inHousePaidMethod: 'MPESA',
        transactionReference: 'IH_MPESA_777',
      });
    expect(directIhDup.status).toBe(409);

    const stockAfter = (
      await db.query<{ stock_units: number }>('SELECT stock_units FROM products WHERE id = $1', [waterId])
    ).rows[0].stock_units;
    const salesAfter = (await db.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM sales')).rows[0].cnt;
    expect(stockAfter).toBe(stockBefore);
    expect(salesAfter).toBe(salesBefore);

    // 3. Unmatched allocation with duplicate trans_id -> 409, unmatched record remains UNMATCHED
    const pendingSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-UNM',
        items: [{ productId: waterId, quantity: 2 }], // KSh 100
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const pendingPayId = pendingSale.body.payments[0].id;

    const dupUnmIns = await db.query<{ id: string }>(
      `INSERT INTO unmatched_mpesa_payments (trans_id, trans_amount, msisdn, bill_ref_number, status, raw_payload)
       VALUES ('dir_mpesa_001', 100, '254712345678', 'UNKNOWN', 'UNMATCHED', '{}'::jsonb)
       RETURNING id`
    );
    const dupUnmId = dupUnmIns.rows[0].id;
    const allocDup = await request(app)
      .post(`/api/payments/unmatched/${dupUnmId}/allocate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ paymentId: pendingPayId });
    expect(allocDup.status).toBe(409);
    const dupUnmRow = await db.query('SELECT status FROM unmatched_mpesa_payments WHERE id = $1', [dupUnmId]);
    expect(dupUnmRow.rows[0].status).toBe('UNMATCHED');

    // 4. Concurrent allocation of the same valid unmatched payment -> 1 succeeds (200), 1 fails (400)
    const pendingSale2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-UNM',
        items: [{ productId: waterId, quantity: 2 }], // KSh 100
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const validUnmIns = await db.query<{ id: string }>(
      `INSERT INTO unmatched_mpesa_payments (trans_id, trans_amount, msisdn, bill_ref_number, status, raw_payload)
       VALUES ('unm_conc_555', 100, '254712345678', 'UNKNOWN', 'UNMATCHED', '{}'::jsonb)
       RETURNING id`
    );
    const validUnmId = validUnmIns.rows[0].id;

    const [u1, u2] = await Promise.all([
      request(app)
        .post(`/api/payments/unmatched/${validUnmId}/allocate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paymentId: pendingPayId }),
      request(app)
        .post(`/api/payments/unmatched/${validUnmId}/allocate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paymentId: pendingSale2.body.payments[0].id }),
    ]);
    expect([u1.status, u2.status].sort()).toEqual([200, 400]);

    // 5. Concurrent cross-endpoint race: direct POST /sales vs POST /payments/:id/verify with same M-Pesa ref
    const pendingSale3 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-RACE',
        items: [{ productId: waterId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const [raceDirect, raceVerify] = await Promise.all([
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          terminalId: 'T-RACE',
          items: [{ productId: waterId, quantity: 1 }],
          paymentMethod: 'MPESA',
          mpesaMode: 'PAYBILL_MANUAL',
          transactionReference: 'CROSS_RACE_777',
        }),
      request(app)
        .post(`/api/payments/${pendingSale3.body.payments[0].id}/verify`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ transactionReference: '  cross_race_777  ' }),
    ]);
    const winner = [raceDirect.status, raceVerify.status];
    expect(winner.includes(409)).toBe(true);
    expect(winner.some((s) => s === 200 || s === 201)).toBe(true);
  });
});
