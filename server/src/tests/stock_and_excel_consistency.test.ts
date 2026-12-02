import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Automatic Stock Deduction, Authoritative Balance, Concurrency & Report Consistency', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashier1Token = '';
  let cashier2Token = '';
  let vanillaId = '';
  let water500Id = '';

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
      .send({ username: 'stk_c1', full_name: 'Cashier One', password: 'Password123!', role: 'CASHIER' });
    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'stk_c2', full_name: 'Cashier Two', password: 'Password123!', role: 'CASHIER' });

    cashier1Token = (
      await request(app).post('/api/auth/login').send({ username: 'stk_c1', password: 'Password123!' })
    ).body.token;
    cashier2Token = (
      await request(app).post('/api/auth/login').send({ username: 'stk_c2', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    vanillaId = catRes.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    ).id;
    water500Id = catRes.body.products.find((p: any) => p.name === 'Water 500ml').id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('deducts 23 -> 21 scoops for ice cream and 29 -> 28 bottles for water consistently across catalog and stock reports', async () => {
    // Set exact starting stocks: 23 scoops Vanilla, 29 bottles Water 500ml
    await request(app)
      .patch(`/api/catalog/products/${vanillaId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 23 });
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 29 });
    await new Promise((r) => setTimeout(r, 20));
    const reportFrom = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));

    // Sell 2 scoops Vanilla + 1 bottle Water 500ml
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-STK',
        items: [
          { productId: vanillaId, quantity: 2 },
          { productId: water500Id, quantity: 1 },
        ],
        paymentMethod: 'CASH',
      });
    expect(saleRes.status).toBe(201);

    // Verify catalog remaining stock
    const catAfter = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const vanillaAfter = catAfter.body.products.find((p: any) => p.id === vanillaId);
    const waterAfter = catAfter.body.products.find((p: any) => p.id === water500Id);
    expect(vanillaAfter.stock_units).toBe(21);
    expect(vanillaAfter.consumption_unit).toBe('Scoop');
    expect(waterAfter.stock_units).toBe(28);
    expect(waterAfter.consumption_unit).toBe('Bottle');

    // Verify authoritative stock balance report
    const stkRes = await request(app)
      .get(`/api/reports/stock-balance?from=${encodeURIComponent(reportFrom)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(stkRes.status).toBe(200);

    const vRow = stkRes.body.stockBalance.find((r: any) => r.product_id === vanillaId);
    expect(vRow).toMatchObject({
      unit: 'Scoop',
      opening_stock: 23,
      purchased_qty: 0,
      sold_qty: 2,
      adjustments: 0,
      closing_stock: 21,
    });

    const wRow = stkRes.body.stockBalance.find((r: any) => r.product_id === water500Id);
    expect(wRow).toMatchObject({
      unit: 'Bottle',
      opening_stock: 29,
      purchased_qty: 0,
      sold_qty: 1,
      adjustments: 0,
      closing_stock: 28,
    });

    // Refund the sale -> restores 21 -> 23 scoops and 28 -> 29 bottles
    const refundRes = await request(app)
      .post(`/api/sales/${saleRes.body.sale.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Customer changed mind' });
    expect(refundRes.status).toBe(200);

    const catAfterRefund = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterRefund.body.products.find((p: any) => p.id === vanillaId).stock_units).toBe(23);
    expect(catAfterRefund.body.products.find((p: any) => p.id === water500Id).stock_units).toBe(29);

    const stkAfterRefund = await request(app)
      .get(`/api/reports/stock-balance?from=${encodeURIComponent(reportFrom)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(stkAfterRefund.body.stockBalance.find((r: any) => r.product_id === vanillaId)).toMatchObject({
      opening_stock: 23,
      sold_qty: 0,
      closing_stock: 23,
    });
    expect(stkAfterRefund.body.stockBalance.find((r: any) => r.product_id === water500Id)).toMatchObject({
      opening_stock: 29,
      sold_qty: 0,
      closing_stock: 29,
    });
  });

  it('prevents overselling, handles simultaneous cashiers safely, and prevents duplicate deductions on replay/offline sync', async () => {
    // Set Water 500ml to exactly 2 bottles
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 2 });

    // Oversell attempt (3 > 2) rejected
    const overRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        terminalId: 'T-STK',
        items: [{ productId: water500Id, quantity: 3 }],
        paymentMethod: 'CASH',
      });
    expect(overRes.status).toBe(400);

    // Two cashiers simultaneously try to buy 2 bottles each
    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          clientTxId: crypto.randomUUID(),
          terminalId: 'T-STK-1',
          items: [{ productId: water500Id, quantity: 2 }],
          paymentMethod: 'CASH',
        }),
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashier2Token}`)
        .send({
          clientTxId: crypto.randomUUID(),
          terminalId: 'T-STK-2',
          items: [{ productId: water500Id, quantity: 2 }],
          paymentMethod: 'CASH',
        }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 400]);

    // Stock must be 0, never negative
    const catZero = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catZero.body.products.find((p: any) => p.id === water500Id).stock_units).toBe(0);

    // Offline sync idempotency & replay protection
    await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 10 });

    const offlineTxId = crypto.randomUUID();
    const syncPayload = {
      transactions: [
        {
          clientTxId: offlineTxId,
          receiptNumber: 'KLF-OFF-1001',
          terminalId: 'T-OFF',
          items: [{ productId: water500Id, quantity: 3, unitPrice: 50 }],
          paymentMethod: 'CASH',
          soldAt: new Date().toISOString(),
        },
      ],
    };

    const sync1 = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send(syncPayload);
    expect(sync1.status).toBe(200);
    expect(sync1.body.results[0].status).toBe('SYNCED');

    // Replay same offline transaction ID -> must NOT deduct again
    const sync2 = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send(syncPayload);
    expect(sync2.status).toBe(200);
    expect(sync2.body.results[0].status).toBe('DEDUPLICATED');

    const catAfterReplay = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterReplay.body.products.find((p: any) => p.id === water500Id).stock_units).toBe(7);
  });
});

describe('Historical Ledger Stock Report, Units, Thresholds & Archived Products', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let adminId = '';
  let supplierId = '';

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username: env.seedAdminUsername, password: env.seedAdminPassword });
    adminToken = loginRes.body.token;
    adminId = loginRes.body.user.id;

    const supRes = await request(app)
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Ledger Test Supplier', phone: '0700000001' });
    supplierId = supRes.body.supplier.id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('enforces Serving units for Medium Milkshake and Special desserts, keeps Tutti fruity/Tutti Fruity separate, and preserves stock & prices on migration 016', async () => {
    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const products: any[] = catRes.body.products;

    const medMilkshake = products.find((p) => p.name === 'Medium Milkshake');
    const tuttiExotic = products.find((p) => p.name === 'Tutti fruity' && p.category_name === 'Exotics');
    const tuttiDessert = products.find((p) => p.name === 'Tutti Fruity' && p.category_name === 'Special desserts');
    const water = products.find((p) => p.name === 'Water 500ml');

    expect(medMilkshake).toBeTruthy();
    expect(medMilkshake.purchase_unit).toBe('Serving');
    expect(medMilkshake.consumption_unit).toBe('Serving');
    expect(medMilkshake.scoops_per_packet).toBe(1);

    expect(tuttiExotic).toBeTruthy();
    expect(tuttiDessert).toBeTruthy();
    expect(tuttiExotic.id).not.toBe(tuttiDessert.id);
    expect(tuttiDessert.purchase_unit).toBe('Serving');
    expect(tuttiDessert.consumption_unit).toBe('Serving');
    expect(tuttiDessert.scoops_per_packet).toBe(1);
    expect(water.consumption_unit).toBe('Bottle');

    // Set specific stock and record price before re-running migration SQL
    await request(app)
      .patch(`/api/catalog/products/${medMilkshake.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 17 });
    const priceBefore = Number(medMilkshake.base_price);

    const fs = await import('node:fs');
    const path = await import('node:path');
    const migPath = path.resolve(process.cwd(), 'src/db/migrations/016_product_units_serving.sql');
    const migSql = fs.readFileSync(migPath, 'utf8');
    await db.query(migSql);

    const catAfter = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const medAfter = catAfter.body.products.find((p: any) => p.id === medMilkshake.id);
    expect(medAfter.stock_units).toBe(17);
    expect(Number(medAfter.base_price)).toBe(priceBefore);
    expect(medAfter.consumption_unit).toBe('Serving');
  });

  it('calculates ledger-based point-in-time opening, purchases (with edits/reversals), net sales (with refunds), adjustments, thresholds, and archived products', async () => {
    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const medMilkshake = catRes.body.products.find((p: any) => p.name === 'Medium Milkshake');
    const bananaSplit = catRes.body.products.find((p: any) => p.name === 'Banana Split');
    const water500 = catRes.body.products.find((p: any) => p.name === 'Water 500ml');
    const vanillaFlavour = catRes.body.flavours.find((f: any) => f.name === 'Vanilla');

    await request(app)
      .patch(`/api/catalog/products/${medMilkshake.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ low_stock_threshold: 5 });

    // Clear prior movements for clean ledger assertions
    await db.query('DELETE FROM product_stock_movements');
    await db.query('UPDATE products SET stock_units = 0');

    // Day 1: 2026-11-26
    // 1. Set opening adjustment for Banana Split (+10)
    await request(app)
      .patch(`/api/catalog/products/${bananaSplit.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 10, low_stock_threshold: 5 });

    // 2. Purchase 12 Servings of Medium Milkshake, edit to 15 (+3), then create a second purchase of 5 and delete it (reversal -5)
    const p1 = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: medMilkshake.id,
        supplierId,
        packetsPurchased: 12,
        totalCost: 1200,
        purchaseDate: '2026-11-26',
      });
    expect(p1.status).toBe(201);

    const p1Edit = await request(app)
      .patch(`/api/purchases/product-stock/${p1.body.purchase.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ packetsPurchased: 15, totalCost: 1500, editReason: 'Supplier delivered 3 extra' });
    expect(p1Edit.status).toBe(200);

    const p2 = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: medMilkshake.id,
        supplierId,
        packetsPurchased: 5,
        totalCost: 500,
        purchaseDate: '2026-11-26',
      });
    expect(p2.status).toBe(201);

    const p2Del = await request(app)
      .delete(`/api/purchases/product-stock/${p2.body.purchase.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Entered by mistake' });
    expect(p2Del.status).toBe(200);

    // Move Day 1 ledger entries to 2026-11-26T10:00:00Z
    await db.query(`UPDATE product_stock_movements SET created_at = '2026-11-26T10:00:00Z'`);

    // 3. Day 1 multi-item sale: 6 Medium Milkshake + 5 Banana Split
    const sale1 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-LEDGER',
        items: [
          { productId: medMilkshake.id, flavourId: vanillaFlavour.id, quantity: 6 },
          { productId: bananaSplit.id, quantity: 5 },
        ],
        paymentMethod: 'CASH',
      });
    expect(sale1.status).toBe(201);
    await db.query(
      `UPDATE product_stock_movements SET created_at = '2026-11-26T14:00:00Z' WHERE reference_id = $1`,
      [sale1.body.sale.id]
    );

    // 4. Separate Day 1 sale of 1 Banana Split that is refunded in full -> net sold = 5, remaining = 5 -> LOW STOCK (threshold=5)
    const saleRefTarget = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-LEDGER',
        items: [{ productId: bananaSplit.id, quantity: 1 }],
        paymentMethod: 'CASH',
      });
    expect(saleRefTarget.status).toBe(201);
    await db.query(
      `UPDATE product_stock_movements SET created_at = '2026-11-26T14:30:00Z' WHERE reference_id = $1`,
      [saleRefTarget.body.sale.id]
    );

    const ref1 = await request(app)
      .post(`/api/sales/${saleRefTarget.body.sale.id}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Customer changed mind on 1 item' });
    expect(ref1.status).toBe(200);
    await db.query(
      `UPDATE product_stock_movements SET created_at = '2026-11-26T15:00:00Z' WHERE movement_type = 'REFUND' AND reference_id = $1`,
      [saleRefTarget.body.sale.id]
    );

    // 5. Day 2 (2026-11-27) sale on Medium Milkshake (9 units -> drops live stock to 0 OUT OF STOCK)
    const sale2 = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-LEDGER',
        items: [{ productId: medMilkshake.id, flavourId: vanillaFlavour.id, quantity: 9 }],
        paymentMethod: 'CASH',
      });
    expect(sale2.status).toBe(201);
    await db.query(
      `UPDATE product_stock_movements SET created_at = '2026-11-27T09:00:00Z' WHERE reference_id = $1`,
      [sale2.body.sale.id]
    );

    // 6. Archive Banana Split after Day 1 activity
    await request(app)
      .delete(`/api/catalog/products/${bananaSplit.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Seasonal pause' });

    // Query Day 1 ONLY (2026-11-26) -> Day 2 sale of 9 Medium Milkshake MUST NOT affect Day 1 closing stock!
    const day1Res = await request(app)
      .get('/api/reports/overview?from=2026-11-26T00:00:00Z&to=2026-11-26T23:59:59Z')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(day1Res.status).toBe(200);

    const day1Rows: any[] = day1Res.body.stockBalance;
    const medDay1 = day1Rows.find((r) => r.product_id === medMilkshake.id);
    const banDay1 = day1Rows.find((r) => r.product_id === bananaSplit.id);

    expect(medDay1.opening_stock).toBe(0);
    expect(medDay1.purchased_qty).toBe(15); // 12 + 3 edit + 5 - 5 reversal = 15 (no double count!)
    expect(medDay1.sold_qty).toBe(6);
    expect(medDay1.adjustments).toBe(0);
    expect(medDay1.closing_stock).toBe(9); // Point-in-time on Nov 26 (NOT 0!)
    expect(medDay1.status).toBe('IN STOCK');
    expect(medDay1.reconstruction_status).toBe('COMPLETE');

    // Archived Banana Split still appears in Day 1 report with 10 + 0 - 5 + 0? Wait: adjustment was +10 on Day 1
    expect(banDay1).toBeTruthy();
    expect(banDay1.is_active).toBe(false);
    expect(banDay1.opening_stock).toBe(0);
    expect(banDay1.adjustments).toBe(10);
    expect(banDay1.sold_qty).toBe(5); // 6 sold - 1 refunded
    expect(banDay1.closing_stock).toBe(5);
    expect(banDay1.status).toBe('LOW STOCK'); // threshold = 5

    // Query Day 2 ONLY (2026-11-27) -> Medium Milkshake opening=9, sold=9, closing=0 OUT OF STOCK
    const day2Res = await request(app)
      .get('/api/reports/overview?from=2026-11-27T00:00:00Z&to=2026-11-27T23:59:59Z')
      .set('Authorization', `Bearer ${adminToken}`);
    const medDay2 = day2Res.body.stockBalance.find((r: any) => r.product_id === medMilkshake.id);
    expect(medDay2.opening_stock).toBe(9);
    expect(medDay2.sold_qty).toBe(9);
    expect(medDay2.closing_stock).toBe(0);
    expect(medDay2.status).toBe('OUT OF STOCK');

    // Simulate pre-ledger missing history on Water 500ml (live stock = 12, legacy sale exists, 0 ledger rows)
    await db.query('UPDATE products SET stock_units = 12 WHERE id = $1', [water500.id]);
    const legacySaleId = crypto.randomUUID();
    await db.query(
      `INSERT INTO sales (id, client_tx_id, receipt_number, terminal_id, cashier_id, subtotal, discount_amount, tax_amount, total_amount, status, sold_at)
       VALUES ($1, $2, 'KLF-LEG-001', 'T-LEG', $3, 100, 0, 0, 100, 'COMPLETED', '2026-11-26T12:00:00Z')`,
      [legacySaleId, crypto.randomUUID(), adminId]
    );
    await db.query(
      `INSERT INTO sale_items (sale_id, product_id, product_name_snapshot, category_name_snapshot, quantity, unit_price, line_total)
       VALUES ($1, $2, 'Water 500ml', 'Beverages & Water', 2, 50, 100)`,
      [legacySaleId, water500.id]
    );
    const histRes = await request(app)
      .get('/api/reports/stock-balance?from=2026-11-26T00:00:00Z&to=2026-11-27T23:59:59Z')
      .set('Authorization', `Bearer ${adminToken}`);
    const waterRow = histRes.body.stockBalance.find((r: any) => r.product_id === water500.id);
    expect(waterRow.reconstruction_status).toBe('INCOMPLETE_HISTORY');
    expect(waterRow.opening_stock).toBeNull();
    expect(waterRow.reconstruction_note).toBeTruthy();
    expect(waterRow.closing_stock).toBe(12);
    expect(adminId).toBeTruthy();
  });
});
