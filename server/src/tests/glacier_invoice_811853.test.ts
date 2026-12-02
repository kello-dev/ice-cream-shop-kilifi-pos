import crypto from 'node:crypto';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import {
  buildGlacierInvoice811853Draft,
  removeInvoiceDraftLine,
  updateInvoiceDraftLine,
} from '../../../client/src/utils/invoicePurchaseDraft.js';
import { applyOfflineStockDeltas } from '../../../client/src/utils/offlineStockMerge.js';

describe('Glacier Products Limited Invoice #811853 — Local Purchases & Packet-to-Scoop Draft', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';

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
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Glacier Products Limited', contact_person: 'Dairyland' });
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('builds the 20-line draft preserving conversions, dual Orange Sorbet lines, provisional subtotals, and submits safely without changing prices', async () => {
    const [catRes, supRes] = await Promise.all([
      request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/purchases/suppliers').set('Authorization', `Bearer ${adminToken}`),
    ]);

    const productsBefore: any[] = catRes.body.products;
    const suppliers: any[] = supRes.body.suppliers;

    const draft = buildGlacierInvoice811853Draft(productsBefore, suppliers, () => crypto.randomUUID());

    expect(draft.supplierFound).toBe(true);
    expect(draft.supplierName).toBe('Glacier Products Limited');
    expect(draft.lines).toHaveLength(20);
    expect(draft.unmatchedProductCount).toBe(0);
    expect(draft.excludedItems).toHaveLength(3);
    expect(draft.questionableConversionCount).toBe(0); // Confirmed 23 scoops/packet from catalogue
    expect(draft.totals.totalPackets).toBe(36);
    expect(draft.totals.totalEquivalentScoops).toBe(828); // 36 * 23
    expect(draft.totals.subtotalExclVat).toBe(38012.06);
    expect(draft.totals.vatAmount).toBe(6081.91);
    expect(draft.totals.totalCostInclVat).toBe(44093.97);
    expect(draft.totals.printedInvoiceGross).toBe(61652.0);

    // Draft alone must NOT create purchases, stock movements, or alter stock
    const purBefore = await db.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM product_purchases');
    const movBefore = await db.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM product_stock_movements');
    expect(purBefore.rows[0].cnt).toBe(0);
    expect(movBefore.rows[0].cnt).toBe(0);

    // Preserve both Orange Sorbet lines separately with different unit prices
    const orangeLines = draft.lines.filter((l) => l.productName === 'Orange');
    expect(orangeLines).toHaveLength(2);
    expect(orangeLines.map((l) => l.unitPriceExclVat)).toEqual([1257.76, 1425.86]);

    // Tutti fruity matched to Exotics, NOT Special desserts
    const tuttiLine = draft.lines.find((l) => l.productName === 'Tutti fruity');
    expect(tuttiLine?.categoryName).toBe('Exotics');

    // Provisional Qty x Unit Price subtotals for discrepant lines
    expect(draft.lines.find((l) => l.productName === 'Salted caramel')?.subtotal).toBe(1425.56);
    expect(draft.lines.find((l) => l.productName === 'Vanilla')?.subtotal).toBe(4181.05);
    expect(draft.lines.find((l) => l.productName === 'Blueberry')?.subtotal).toBe(1172.41);
    expect(draft.lines.find((l) => l.productName === 'Biskoti')?.subtotal).toBe(1425.56);

    // Every line includes invoice date, supplier, 23 scoops/packet, and accurate Total Scoops & Cost / Scoop calculations
    for (const l of draft.lines) {
      expect(l.purchaseDate).toBe('2026-11-30');
      expect(l.supplierName).toBe('Glacier Products Limited');
      expect(l.scoopsPerPacket).toBe(23);
      expect(l.totalEquivalentScoops).toBe(l.packetsPurchased * 23);
      expect(l.costPerScoop).toBe(Number((l.totalCost / l.totalEquivalentScoops).toFixed(4)));
    }

    // Per-line edit and remove recalculate totals without mutating original draft
    const vanillaLine = draft.lines.find((l) => l.productName === 'Vanilla')!;
    const edited = updateInvoiceDraftLine(draft, vanillaLine.clientPurchaseId, {
      packetsPurchased: 8,
    });
    const editedVanilla = edited.lines.find((l) => l.productName === 'Vanilla')!;
    expect(editedVanilla.totalEquivalentScoops).toBe(184);
    expect(editedVanilla.conversionQuestionable).toBe(false);
    expect(edited.totals.totalPackets).toBe(39);

    const removed = removeInvoiceDraftLine(edited, vanillaLine.clientPurchaseId);
    expect(removed.lines).toHaveLength(19);
    expect(removed.totals.totalPackets).toBe(31);

    // Submit line 1, simulate retry after partial failure (409), then submit remaining 19 lines
    const submitLine = (line: (typeof draft.lines)[number]) =>
      request(app)
        .post('/api/purchases/product-stock')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          productId: line.productId,
          supplierId: draft.supplierId,
          packetsPurchased: line.packetsPurchased,
          scoopsPerPacket: line.scoopsPerPacket,
          purchaseUnit: line.purchaseUnit,
          vatTreatment: line.vatTreatment,
          vatRate: line.vatRate,
          subtotal: line.subtotal,
          purchaseDate: new Date(draft.purchaseDate).toISOString(),
          notes: line.notes,
          clientPurchaseId: line.clientPurchaseId,
        });

    const firstRes = await submitLine(draft.lines[0]);
    expect(firstRes.status).toBe(201);
    expect(firstRes.body.purchase.total_scoops_received).toBe(23);

    // Retry line 1 with same clientPurchaseId -> blocked with 409
    const retryRes = await submitLine(draft.lines[0]);
    expect(retryRes.status).toBe(409);

    for (const line of draft.lines.slice(1)) {
      const res = await submitLine(line);
      expect(res.status).toBe(201);
      expect(res.body.purchase.vat_treatment).toBe('EXCLUSIVE');
      expect(res.body.purchase.total_scoops_received).toBe(line.packetsPurchased * 23);
    }

    // Verify selling prices untouched and 20 PURCHASE ledger entries totaling 828 scoops
    const catAfter = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    for (const before of productsBefore) {
      const after = catAfter.body.products.find((p: any) => p.id === before.id);
      expect(after.base_price).toBe(before.base_price);
      expect(after.toppings_price).toBe(before.toppings_price);
    }

    const movRes = await db.query<{ cnt: number; scoops: number }>(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(quantity_delta), 0)::int AS scoops
       FROM product_stock_movements WHERE movement_type = 'PURCHASE'`
    );
    expect(movRes.rows[0].cnt).toBe(20);
    expect(movRes.rows[0].scoops).toBe(828);
  });

  it('updates POS menu stock immediately (20 -> 43 -> 41) on packet purchase, sale, and retry', async () => {
    const catInit = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const vanilla = catInit.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    );
    expect(vanilla.scoops_per_packet).toBe(23);

    // 1. Start with 20 scoops
    const setRes = await request(app)
      .patch(`/api/catalog/products/${vanilla.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 20 });
    expect(setRes.status).toBe(200);

    // 2. Purchase 1 packet at 23 scoops/packet
    const retryableClientPurchaseId = crypto.randomUUID();
    const purRes = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: vanilla.id,
        packetsPurchased: 1,
        vatTreatment: 'EXCLUSIVE',
        subtotal: 836.21,
        notes: 'Menu stock sync test',
        clientPurchaseId: retryableClientPurchaseId,
      });
    expect(purRes.status).toBe(201);
    expect(purRes.body.purchase.total_scoops_received).toBe(23);

    // 3. Verify menu (/api/catalog) displays 43 scoops
    const catAfterPur = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const vanillaAfterPur = catAfterPur.body.products.find((p: any) => p.id === vanilla.id);
    expect(vanillaAfterPur.stock_units).toBe(43);
    expect(vanillaAfterPur.in_stock).toBe(true);

    // 4. Sell 2 scoops
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-MENU',
        items: [{ productId: vanilla.id, quantity: 2 }],
        paymentMethod: 'CASH',
      });
    expect(saleRes.status).toBe(201);

    // 5. Verify menu displays 41 scoops
    const catAfterSale = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const vanillaAfterSale = catAfterSale.body.products.find((p: any) => p.id === vanilla.id);
    expect(vanillaAfterSale.stock_units).toBe(41);

    // 6. Retry the same purchase request -> must be rejected (409) and menu must still display 41 (not 64)
    const retryRes = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: vanilla.id,
        packetsPurchased: 1,
        vatTreatment: 'EXCLUSIVE',
        subtotal: 836.21,
        notes: 'Menu stock sync test',
        clientPurchaseId: retryableClientPurchaseId,
      });
    expect(retryRes.status).toBe(409);

    const catAfterRetry = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const vanillaAfterRetry = catAfterRetry.body.products.find((p: any) => p.id === vanilla.id);
    expect(vanillaAfterRetry.stock_units).toBe(41);
  });

  it('keeps product and flavour stock consistent across manual adjustments, offline purchases, sync retries, sales, and non-flavoured products', async () => {
    const catInit = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const vanilla = catInit.body.products.find(
      (p: any) => p.name === 'Vanilla' && p.category_name === 'Daily Happiness Dose'
    );
    const water500 = catInit.body.products.find((p: any) => p.name === 'Water 500ml');
    expect(vanilla.flavour_id).toBeTruthy();
    expect(water500.flavour_id).toBeNull();

    // Align Vanilla product & flavour to 20 via manual adjustment
    await db.query('UPDATE flavours SET stock_units = $1 WHERE id = $2', [
      vanilla.stock_units,
      vanilla.flavour_id,
    ]);
    const adjRes = await request(app)
      .patch(`/api/catalog/products/${vanilla.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 20 });
    expect(adjRes.status).toBe(200);

    // Non-flavoured product manual adjustment also works normally
    const waterAdj = await request(app)
      .patch(`/api/catalog/products/${water500.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 10 });
    expect(waterAdj.status).toBe(200);

    const catAfterAdj = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const vanillaAdj = catAfterAdj.body.products.find((p: any) => p.id === vanilla.id);
    const vanillaFlavAdj = catAfterAdj.body.flavours.find((f: any) => f.id === vanilla.flavour_id);
    expect(vanillaAdj.stock_units).toBe(20);
    expect(vanillaFlavAdj.stock_units).toBe(20);

    // 2. Offline purchase adds 23 to BOTH product and flavour stock optimistically (plus 5 bottles to Water 500ml)
    const offlineClientPurchaseId = crypto.randomUUID();
    const offlineWaterPurchaseId = crypto.randomUUID();
    const pendingPurchases: any[] = [
      {
        clientPurchaseId: offlineClientPurchaseId,
        productId: vanilla.id,
        productName: vanilla.name,
        categoryName: vanilla.category_name,
        supplierId: null,
        supplierName: 'Glacier Products Limited',
        packetsPurchased: 1,
        scoopsPerPacket: 23,
        purchaseUnit: 'Packet',
        subtotal: 836.21,
        vatTreatment: 'EXCLUSIVE',
        vatRate: 0.16,
        vatAmount: 133.79,
        totalCost: 970,
        purchaseDate: '2026-11-30',
        actorName: 'Admin',
        createdAt: new Date().toISOString(),
        syncStatus: 'PENDING',
      },
      {
        clientPurchaseId: offlineWaterPurchaseId,
        productId: water500.id,
        productName: water500.name,
        categoryName: water500.category_name,
        supplierId: null,
        supplierName: 'Direct',
        packetsPurchased: 5,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        subtotal: 150,
        vatTreatment: 'EXEMPT',
        vatRate: 0,
        vatAmount: 0,
        totalCost: 150,
        purchaseDate: '2026-11-30',
        actorName: 'Admin',
        createdAt: new Date().toISOString(),
        syncStatus: 'PENDING',
      },
    ];

    const optimistic = applyOfflineStockDeltas(
      catAfterAdj.body.products,
      catAfterAdj.body.flavours,
      [],
      pendingPurchases
    );
    expect(optimistic.products.find((p) => p.id === vanilla.id)?.stock_units).toBe(43);
    expect(optimistic.flavours.find((f) => f.id === vanilla.flavour_id)?.stock_units).toBe(43);
    expect(optimistic.products.find((p) => p.id === water500.id)?.stock_units).toBe(15);

    // 3. Offline sync to server -> clearing pending queue + refreshing catalog does NOT double-count
    const sync1 = await request(app)
      .post('/api/sync/purchases')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchases: pendingPurchases.map((p) => ({
          clientPurchaseId: p.clientPurchaseId,
          productId: p.productId,
          packetsPurchased: p.packetsPurchased,
          scoopsPerPacket: p.scoopsPerPacket,
          purchaseUnit: p.purchaseUnit,
          vatTreatment: p.vatTreatment,
          subtotal: p.subtotal,
          purchaseDate: new Date(p.purchaseDate).toISOString(),
        })),
      });
    expect(sync1.status).toBe(200);
    expect(sync1.body.results.every((r: any) => r.status === 'SYNCED')).toBe(true);

    // Retry same offline sync payload -> DEDUPLICATED, no extra stock added
    const syncRetry = await request(app)
      .post('/api/sync/purchases')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchases: pendingPurchases.map((p) => ({
          clientPurchaseId: p.clientPurchaseId,
          productId: p.productId,
          packetsPurchased: p.packetsPurchased,
          scoopsPerPacket: p.scoopsPerPacket,
          purchaseUnit: p.purchaseUnit,
          vatTreatment: p.vatTreatment,
          subtotal: p.subtotal,
          purchaseDate: new Date(p.purchaseDate).toISOString(),
        })),
      });
    expect(syncRetry.status).toBe(200);
    expect(syncRetry.body.results.every((r: any) => r.status === 'DEDUPLICATED')).toBe(true);

    const catAfterSync = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const syncedState = applyOfflineStockDeltas(
      catAfterSync.body.products,
      catAfterSync.body.flavours,
      [],
      []
    );
    expect(syncedState.products.find((p) => p.id === vanilla.id)?.stock_units).toBe(43);
    expect(syncedState.flavours.find((f) => f.id === vanilla.flavour_id)?.stock_units).toBe(43);
    expect(syncedState.products.find((p) => p.id === water500.id)?.stock_units).toBe(15);

    // 4. Sale of 2 scoops reduces BOTH product and flavour stock consistently (43 -> 41)
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-CONS',
        items: [{ productId: vanilla.id, quantity: 2 }],
        paymentMethod: 'CASH',
      });
    expect(saleRes.status).toBe(201);

    const catAfterSale = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterSale.body.products.find((p: any) => p.id === vanilla.id).stock_units).toBe(41);
    expect(catAfterSale.body.flavours.find((f: any) => f.id === vanilla.flavour_id).stock_units).toBe(41);

    // 5. Direct flavour stock adjustment updates BOTH flavour and linked product stock, and logs MANUAL_ADJUSTMENT + audit
    const flavAdjRes = await request(app)
      .patch(`/api/catalog/flavours/${vanilla.flavour_id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stock_units: 55 });
    expect(flavAdjRes.status).toBe(200);

    const catAfterFlavAdj = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterFlavAdj.body.flavours.find((f: any) => f.id === vanilla.flavour_id).stock_units).toBe(55);
    expect(catAfterFlavAdj.body.products.find((p: any) => p.id === vanilla.id).stock_units).toBe(55);
    expect(catAfterFlavAdj.body.products.find((p: any) => p.id === water500.id).stock_units).toBe(15);

    const flavMov = await db.query<{ quantity_delta: number; balance_after: number; reference_type: string }>(
      `SELECT quantity_delta, balance_after, reference_type
       FROM product_stock_movements
       WHERE product_id = $1 AND movement_type = 'MANUAL_ADJUSTMENT'
       ORDER BY created_at DESC LIMIT 1`,
      [vanilla.id]
    );
    expect(flavMov.rows[0]).toMatchObject({
      quantity_delta: 14,
      balance_after: 55,
      reference_type: 'flavour',
    });

    // 6. Read-only stock discrepancy diagnostic reports aligned (0) then detects simulated drift without modifying stock
    const discClean = await request(app)
      .get('/api/catalog/stock-discrepancies')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(discClean.status).toBe(200);
    expect(discClean.body.discrepancies.some((d: any) => d.product_id === vanilla.id)).toBe(false);

    await db.query('UPDATE flavours SET stock_units = 60 WHERE id = $1', [vanilla.flavour_id]);
    const discDrift = await request(app)
      .get('/api/catalog/stock-discrepancies')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(discDrift.status).toBe(200);
    const vDrift = discDrift.body.discrepancies.find((d: any) => d.product_id === vanilla.id);
    expect(vDrift).toMatchObject({
      product_stock_units: 55,
      flavour_stock_units: 60,
      difference: -5,
    });
  });
});
