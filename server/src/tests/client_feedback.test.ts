import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Final Client Feedback: M-Pesa CONFIRMED/NOT_CONFIRMED, Purchase Edit & 16% VAT, Daily Expenditures & Remaining Scoops', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let managerToken = '';
  let cashierToken = '';
  let vanillaId = '';
  let strawberryId = '';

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
        username: 'fb_manager',
        full_name: 'Feedback Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_manage_suppliers_purchases: true,
      });

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'fb_cashier',
        full_name: 'Feedback Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });

    managerToken = (
      await request(app).post('/api/auth/login').send({ username: 'fb_manager', password: 'Password123!' })
    ).body.token;
    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'fb_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    vanillaId = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    ).id;
    strawberryId = catRes.body.products.find(
      (p: any) => p.name === 'Strawberry' && p.category_name === 'Daily Happiness Dose'
    ).id;
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('1. M-Pesa simplified verification: defaults NOT_CONFIRMED, excludes unconfirmed from collections, allows shop-phone confirmation & rejects duplicates', async () => {
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-FB',
        items: [{ productId: vanillaId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    expect(saleRes.status).toBe(201);
    const payment = saleRes.body.payments[0];
    expect(payment.verification_status).toBe('NOT_CONFIRMED');
    expect(payment.status).toBe('PENDING');

    // Unconfirmed payment excluded from actual_mpesa_collected
    const repBefore = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repBefore.body.summary.actual_mpesa_collected).toBe(0);
    expect(repBefore.body.summary.unconfirmed_mpesa_amount).toBe(150);
    expect(repBefore.body.summary.unconfirmed_mpesa_count).toBe(1);

    // Reject empty verification claim
    const emptyClaim = await request(app)
      .post(`/api/payments/${payment.id}/verify`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({});
    expect(emptyClaim.status).toBe(400);

    // Cashier or Manager confirms on shop phone without collecting customer phone/name
    const confirmRes = await request(app)
      .post(`/api/payments/${payment.id}/verify`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ confirmShopPhone: true });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.saleCompleted).toBe(true);

    // Manager verification on shop phone also works
    const sale2Res = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-FB',
        items: [{ productId: strawberryId, quantity: 1 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    const managerConfirmRes = await request(app)
      .post(`/api/payments/${sale2Res.body.payments[0].id}/verify`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ confirmShopPhone: true });
    expect(managerConfirmRes.status).toBe(200);

    const statusRes = await request(app)
      .get(`/api/sales/${saleRes.body.sale.id}/payment-status`)
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(statusRes.body.payments[0].verification_status).toBe('CONFIRMED');

    // Duplicate confirmation blocked
    const dupRes = await request(app)
      .post(`/api/payments/${payment.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmShopPhone: true });
    expect(dupRes.status).toBe(400);

    // Confirmed payment now included in actual_mpesa_collected
    const repAfter = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repAfter.body.summary.actual_mpesa_collected).toBe(300);
    expect(repAfter.body.summary.unconfirmed_mpesa_amount).toBe(0);
  });

  it('2 & 3. Stock purchases: 16% VAT (exclusive & inclusive), purchase editing with stock delta & negative-stock protection', async () => {
    // Set Strawberry to 0 first so stock math is exact
    await request(app)
      .patch(`/api/catalog/products/${strawberryId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 0 });

    // Record VAT-exclusive purchase: Subtotal 1000 -> VAT 160 -> Total 1160 (2 packets x 20 scoops = 40 scoops)
    const purExcl = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        productId: strawberryId,
        packetsPurchased: 2,
        scoopsPerPacket: 20,
        purchaseUnit: 'Tub',
        vatTreatment: 'EXCLUSIVE',
        subtotal: 1000,
      });
    expect(purExcl.status).toBe(201);
    expect(purExcl.body.purchase.subtotal).toBe(1000);
    expect(purExcl.body.purchase.vat_amount).toBe(160);
    expect(purExcl.body.purchase.total_cost).toBe(1160);
    expect(purExcl.body.purchase.total_scoops_received).toBe(40);

    // Record VAT-inclusive purchase: Invoice Total 1160 -> Subtotal 1000 -> VAT 160 (no double VAT)
    const purIncl = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: strawberryId,
        packetsPurchased: 1,
        scoopsPerPacket: 20,
        vatTreatment: 'INCLUSIVE',
        totalCost: 1160,
      });
    expect(purIncl.status).toBe(201);
    expect(purIncl.body.purchase.subtotal).toBe(1000);
    expect(purIncl.body.purchase.vat_amount).toBe(160);
    expect(purIncl.body.purchase.total_cost).toBe(1160);

    // Strawberry stock is now 40 + 20 = 60. Sell 55 scoops -> 5 scoops remain.
    const sellRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-FB',
        items: [{ productId: strawberryId, quantity: 55 }],
        paymentMethod: 'CASH',
        amountTendered: 10000,
      });
    expect(sellRes.status).toBe(201);

    // Cashier cannot edit a purchase (403)
    const cashierEdit = await request(app)
      .patch(`/api/purchases/product-stock/${purExcl.body.purchase.id}`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ packetsPurchased: 3, editReason: 'Unauthorized' });
    expect(cashierEdit.status).toBe(403);

    // Attempting to reduce purExcl from 2 packets (40 scoops) to 1 packet (20 scoops) would make stock 5 - 20 = -15 -> rejected (400)
    const negEdit = await request(app)
      .patch(`/api/purchases/product-stock/${purExcl.body.purchase.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ packetsPurchased: 1, editReason: 'Too low' });
    expect(negEdit.status).toBe(400);

    // Increasing purExcl from 2 packets (40 scoops) to 3 packets (60 scoops) adds delta +20 -> stock becomes 5 + 20 = 25
    const okEdit = await request(app)
      .patch(`/api/purchases/product-stock/${purExcl.body.purchase.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ packetsPurchased: 3, subtotal: 1500, vatTreatment: 'EXCLUSIVE', editReason: 'Supplier delivered 3 tubs' });
    expect(okEdit.status).toBe(200);
    expect(okEdit.body.purchase.total_scoops_received).toBe(60);
    expect(okEdit.body.purchase.vat_amount).toBe(240);
    expect(okEdit.body.purchase.total_cost).toBe(1740);

    const catAfter = await request(app).get('/api/catalog').set('Authorization', `Bearer ${cashierToken}`);
    const strawAfter = catAfter.body.products.find((p: any) => p.id === strawberryId);
    expect(Number(strawAfter.stock_units)).toBe(25);
    // Cashier must NOT see internal last_purchase_cost
    expect(strawAfter.last_purchase_cost).toBeUndefined();
  });

  it('4 & 6. Daily expenditures: auto timestamp, duplicate prevention, PENDING excluded, ADMIN approve/reject & reports', async () => {
    const clientExpenseId = crypto.randomUUID();
    const exp1 = await request(app)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        purchasedByName: 'Cashier Jane',
        description: 'KPLC Tokens',
        category: 'KPLC Tokens & Utilities',
        quantity: 1,
        unitOfMeasure: 'token',
        unitCost: 1500,
        clientExpenseId,
      });
    expect(exp1.status).toBe(201);
    expect(exp1.body.expenditure.status).toBe('PENDING_APPROVAL');
    expect(exp1.body.expenditure.total_cost).toBe(1500);
    expect(exp1.body.expenditure.submitted_at).toBeTruthy();

    // Duplicate submission rejected (409)
    const dupExp = await request(app)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        purchasedByName: 'Cashier Jane',
        description: 'KPLC Tokens',
        category: 'KPLC Tokens & Utilities',
        quantity: 1,
        unitOfMeasure: 'token',
        unitCost: 1500,
        clientExpenseId,
      });
    expect(dupExp.status).toBe(409);

    // Second expense to reject
    const exp2 = await request(app)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        purchasedByName: 'Cashier Jane',
        description: 'Unapproved Snacks',
        category: 'Other Operating Expense',
        quantity: 2,
        unitOfMeasure: 'pcs',
        unitCost: 250,
      });
    expect(exp2.status).toBe(201);

    // Cashier and Manager cannot approve (403)
    expect(
      (
        await request(app)
          .post(`/api/expenditures/${exp1.body.expenditure.id}/approve`)
          .set('Authorization', `Bearer ${cashierToken}`)
          .send({})
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/expenditures/${exp1.body.expenditure.id}/approve`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({})
      ).status
    ).toBe(403);

    // Pending expenses excluded from approved_total
    const repBefore = await request(app)
      .get('/api/expenditures/reports')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repBefore.body.totals.approved_total).toBe(0);
    expect(repBefore.body.totals.pending_total).toBe(2000);

    // Admin approves exp1 and rejects exp2
    const appRes = await request(app)
      .post(`/api/expenditures/${exp1.body.expenditure.id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Verified token receipt' });
    expect(appRes.status).toBe(200);
    expect(appRes.body.expenditure.status).toBe('APPROVED');

    const rejRes = await request(app)
      .post(`/api/expenditures/${exp2.body.expenditure.id}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Personal expense' });
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.expenditure.status).toBe('REJECTED');

    // Cannot re-review already approved expense (400)
    const reApprove = await request(app)
      .post(`/api/expenditures/${exp1.body.expenditure.id}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Tamper' });
    expect(reApprove.status).toBe(400);

    const repAfter = await request(app)
      .get('/api/expenditures/reports')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(repAfter.body.totals.approved_total).toBe(1500);
    expect(repAfter.body.totals.rejected_total).toBe(500);
    expect(repAfter.body.totals.pending_total).toBe(0);

    const overviewRes = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(overviewRes.body.summary.approved_expenditure_total).toBe(1500);
    expect(overviewRes.body.summary.stock_purchase_vat).toBe(400); // 240 + 160
  });

  it('5. Cashier stock: rejects selling more scoops than remaining and blocks zero-stock sales', async () => {
    // Strawberry has 25 scoops remaining from test 2; trying to sell 26 must fail (400)
    const overSell = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-FB',
        items: [{ productId: strawberryId, quantity: 26 }],
        paymentMethod: 'CASH',
        amountTendered: 5000,
      });
    expect(overSell.status).toBe(400);
    expect(overSell.body.error).toMatch(/insufficient stock/i);

    // Sell exact 25 remaining scoops -> succeeds, remaining becomes 0
    const exactSell = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-FB',
        items: [{ productId: strawberryId, quantity: 25 }],
        paymentMethod: 'CASH',
        amountTendered: 5000,
      });
    expect(exactSell.status).toBe(201);

    // Zero-stock sale blocked (400 OUT OF STOCK)
    const zeroSell = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-FB',
        items: [{ productId: strawberryId, quantity: 1 }],
        paymentMethod: 'CASH',
        amountTendered: 200,
      });
    expect(zeroSell.status).toBe(400);
    expect(zeroSell.body.error).toMatch(/OUT OF STOCK/i);
  });
});
