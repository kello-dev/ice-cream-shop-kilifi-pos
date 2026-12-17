import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { setDb } from '../db/pool.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { seedDatabase } from '../db/seed.js';
import { env } from '../config/env.js';

describe('Kilifi POS Enhancement: Recipes, Inventory, Costing, Shifts & Split Payments', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;

  let adminToken = '';
  let managerToken = '';
  let cashierToken = '';

  let supplierId = '';
  let creamIngredientId = '';
  let sugarIngredientId = '';
  let poId = '';
  let poItemCreamId = '';
  let poItemSugarId = '';
  let categoryId = '';
  let newProductId = '';
  let recipeId = '';
  let shiftId = '';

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
        username: 'mgr_limited',
        full_name: 'Limited Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_manage_recipes: false,
        can_manage_inventory: true,
        can_manage_suppliers_purchases: true,
        can_manage_shifts: true,
      });

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'cashier_shift',
        full_name: 'Shift Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });

    managerToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'mgr_limited', password: 'Password123!' })
    ).body.token;

    cashierToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'cashier_shift', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    categoryId = catRes.body.categories.find((c: any) => !c.requires_flavour).id;
  }, 30000);

  afterAll(async () => {
    await db.close();
  });

  it('creates suppliers, ingredients with unit conversion, POs (no stock increase), and receives goods', async () => {
    const supRes = await request(app)
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Kilifi Dairy Co.', phone: '254700111222' });
    expect(supRes.status).toBe(201);
    supplierId = supRes.body.supplier.id;

    // Cream: purchased in Litres (KSh 400/L), consumed in ml (conversion_factor = 1000 => KSh 0.40/ml)
    const creamRes = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'ING-CRM-01',
        name: 'Heavy Cream',
        category: 'Dairy',
        supplier_id: supplierId,
        purchase_unit: 'L',
        consumption_unit: 'ml',
        purchase_cost: 400,
        current_stock: 0,
        reorder_level: 500,
      });
    expect(creamRes.status).toBe(201);
    creamIngredientId = creamRes.body.ingredient.id;

    // Sugar: purchased in kg (KSh 200/kg), consumed in g (conversion_factor = 1000 => KSh 0.20/g)
    const sugarRes = await request(app)
      .post('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'ING-SUG-01',
        name: 'Cane Sugar',
        category: 'Dry',
        supplier_id: supplierId,
        purchase_unit: 'kg',
        consumption_unit: 'g',
        purchase_cost: 200,
        current_stock: 0,
        reorder_level: 200,
      });
    expect(sugarRes.status).toBe(201);
    sugarIngredientId = sugarRes.body.ingredient.id;

    // Create PO: 2 L cream + 1 kg sugar
    const poRes = await request(app)
      .post('/api/purchases/orders')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        supplierId,
        items: [
          { ingredientId: creamIngredientId, orderedQty: 2, unitCost: 400 },
          { ingredientId: sugarIngredientId, orderedQty: 1, unitCost: 200 },
        ],
      });
    expect(poRes.status).toBe(201);
    poId = poRes.body.order.id;

    // Stock must STILL be 0 after PO creation
    let ingList = await request(app)
      .get('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === creamIngredientId).current_stock).toBe(0);

    const ordersList = await request(app)
      .get('/api/purchases/orders')
      .set('Authorization', `Bearer ${adminToken}`);
    const poItems = ordersList.body.orders.find((o: any) => o.id === poId).items;
    poItemCreamId = poItems.find((i: any) => i.ingredient_id === creamIngredientId).id;
    poItemSugarId = poItems.find((i: any) => i.ingredient_id === sugarIngredientId).id;

    // Receive goods: 2 L cream (2000 ml) + 1 kg sugar (1000 g)
    const recRes = await request(app)
      .post(`/api/purchases/orders/${poId}/receive`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        receiptReference: 'GRN-001',
        items: [
          { purchaseOrderItemId: poItemCreamId, receivedQty: 2, unitCost: 400 },
          { purchaseOrderItemId: poItemSugarId, receivedQty: 1, unitCost: 200 },
        ],
      });
    expect(recRes.status).toBe(200);
    expect(recRes.body.status).toBe('RECEIVED');

    ingList = await request(app)
      .get('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === creamIngredientId).current_stock).toBe(2000);
    expect(ingList.body.ingredients.find((i: any) => i.id === sugarIngredientId).current_stock).toBe(1000);
  });

  it('creates new product + recipe with costing, enforces recipe permissions, versions edits, and duplicates', async () => {
    // Create new product (selling price KSh 500)
    const prodRes = await request(app)
      .post('/api/catalog/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        category_id: categoryId,
        name: 'Kilifi Signature Gelato',
        description: 'Rich coastal cream gelato',
        base_price: 500,
        is_active: true,
      });
    expect(prodRes.status).toBe(201);
    newProductId = prodRes.body.product.id;

    // Manager without can_manage_recipes is blocked
    const forbiddenRecipe = await request(app)
      .post('/api/recipes')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        name: 'Signature Gelato v1',
        productId: newProductId,
        servingsYield: 1,
        ingredients: [{ ingredientId: creamIngredientId, quantity: 100, unit: 'ml' }],
      });
    expect(forbiddenRecipe.status).toBe(403);

    // Admin creates recipe: 100 ml cream (40) + 25.5 g sugar (5.1) => total 45.10 / serving
    const recRes = await request(app)
      .post('/api/recipes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Signature Gelato Recipe',
        productId: newProductId,
        servingsYield: 1,
        instructions: 'Churn at -12C for 25 minutes.',
        ingredients: [
          { ingredientId: creamIngredientId, quantity: 100, unit: 'ml' },
          { ingredientId: sugarIngredientId, quantity: 25.5, unit: 'g' },
        ],
      });
    expect(recRes.status).toBe(201);
    expect(recRes.body.versionNumber).toBe(1);
    expect(recRes.body.costPerServing).toBeCloseTo(45.1, 2);
    recipeId = recRes.body.recipeId;

    // Duplicate recipe
    const dupRes = await request(app)
      .post(`/api/recipes/${recipeId}/duplicate`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(dupRes.status).toBe(201);
  });

  it('deducts recipe ingredients on completed sale, preserves historical recipe version on edit, and reverses on refund', async () => {
    // Open cashier shift with KSh 1000 float
    const openShiftRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ openingFloat: 1000, terminalId: 'T-1' });
    expect(openShiftRes.status).toBe(201);
    shiftId = openShiftRes.body.shift.id;

    // Sell 2x Kilifi Signature Gelato (Cash = 1000) -> deducts 200 ml cream & 51 g sugar
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: newProductId, quantity: 2 }],
        paymentMethod: 'CASH',
        amountTendered: 1000,
      });
    expect(saleRes.status).toBe(201);
    expect(saleRes.body.sale.shift_id).toBe(shiftId);
    const saleId = saleRes.body.sale.id;
    const v1Id = saleRes.body.items[0].recipe_version_id;
    expect(v1Id).toBeTruthy();

    let ingList = await request(app)
      .get('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === creamIngredientId).current_stock).toBe(1800);
    expect(ingList.body.ingredients.find((i: any) => i.id === sugarIngredientId).current_stock).toBe(949);

    // Edit recipe -> creates version 2 (150 ml cream = KSh 60)
    const editRec = await request(app)
      .put(`/api/recipes/${recipeId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Signature Gelato Recipe',
        productId: newProductId,
        servingsYield: 1,
        ingredients: [{ ingredientId: creamIngredientId, quantity: 150, unit: 'ml' }],
      });
    expect(editRec.status).toBe(200);
    expect(editRec.body.versionNumber).toBe(2);

    // Historical sale still retains version 1
    const histSale = await request(app)
      .get('/api/sales')
      .set('Authorization', `Bearer ${adminToken}`);
    const foundSale = histSale.body.sales.find((s: any) => s.id === saleId);
    expect(foundSale.items[0].recipe_version_id).toBe(v1Id);
    expect(Number(foundSale.items[0].recipe_cost_per_serving_snapshot)).toBeCloseTo(45.1, 2);

    // Refund sale -> restores 200 ml cream and 51 g sugar
    const refundRes = await request(app)
      .post(`/api/sales/${saleId}/refund`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Customer changed mind' });
    expect(refundRes.status).toBe(200);

    ingList = await request(app)
      .get('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === creamIngredientId).current_stock).toBe(2000);
    expect(ingList.body.ingredients.find((i: any) => i.id === sugarIngredientId).current_stock).toBe(1000);
  });

  it('handles split payments, waits for verification before deducting stock, and prevents duplicate offline deductions', async () => {
    // Split payment: 1x Kilifi Signature Gelato (KSh 500) paid by Cash 200 + M-Pesa 300
    const splitSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-1',
        items: [{ productId: newProductId, quantity: 1 }],
        payments: [
          { method: 'CASH', amount: 200, amountTendered: 200 },
          { method: 'MPESA', amount: 300, mpesaPhone: '254712345678' },
        ],
      });
    expect(splitSale.status).toBe(201);
    expect(splitSale.body.sale.status).toBe('PENDING_PAYMENT');
    expect(splitSale.body.payments).toHaveLength(2);

    // Stock must NOT be deducted yet while M-Pesa leg is PENDING
    let ingList = await request(app)
      .get('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === creamIngredientId).current_stock).toBe(2000);

    // Verify M-Pesa leg -> sale completes & deducts v2 recipe (150 ml cream)
    const mpesaLeg = splitSale.body.payments.find((p: any) => p.method === 'MPESA');
    const verifyRes = await request(app)
      .post(`/api/payments/${mpesaLeg.id}/verify`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ transactionReference: 'MPESA_SPLIT_001' });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.saleCompleted).toBe(true);

    ingList = await request(app)
      .get('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === creamIngredientId).current_stock).toBe(1850);

    // Offline sync idempotency: syncing the same clientTxId twice deducts stock only ONCE
    const offlineTxId = uuidv4();
    const syncBody = {
      transactions: [
        {
          clientTxId: offlineTxId,
          receiptNumber: 'KLF-OFF-RECIPE-1',
          terminalId: 'T-1',
          items: [{ productId: newProductId, quantity: 1, unitPrice: 500 }],
          paymentMethod: 'CASH',
          amountTendered: 500,
          soldAt: new Date().toISOString(),
        },
      ],
    };

    await request(app).post('/api/sync/transactions').set('Authorization', `Bearer ${cashierToken}`).send(syncBody);
    await request(app).post('/api/sync/transactions').set('Authorization', `Bearer ${cashierToken}`).send(syncBody);

    ingList = await request(app)
      .get('/api/ingredients')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ingList.body.ingredients.find((i: any) => i.id === creamIngredientId).current_stock).toBe(1700);
  });

  it('records wastage, stock adjustments, shift close/reconcile, and inventory analytics', async () => {
    // Wastage: 50 ml spoiled cream
    const wastRes = await request(app)
      .post(`/api/ingredients/${creamIngredientId}/wastage`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ wastageType: 'WASTAGE_SPOILED', quantity: 50, reason: 'Power outage batch' });
    expect(wastRes.status).toBe(200);
    expect(wastRes.body.balanceAfter).toBe(1650);

    // Stock count adjustment on sugar: 1000 -> 980 g
    const adjRes = await request(app)
      .post(`/api/ingredients/${sugarIngredientId}/adjust`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ newStockQuantity: 980, reason: 'Monthly physical count' });
    expect(adjRes.status).toBe(200);
    expect(adjRes.body.balanceAfter).toBe(980);

    // Shift cash payout (KSh 100) & close shift
    await request(app)
      .post(`/api/shifts/${shiftId}/cash-movement`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ type: 'PAYOUT', amount: 100, reason: 'Ice cubes purchase' });

    // Opening float 1000 + Cash sales (200 split + 500 offline = 700) - Payout 100 = Expected 1600
    const closeRes = await request(app)
      .post(`/api/shifts/${shiftId}/close`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ actualClosingCash: 1580, closingNotes: 'Short by 20' });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.shift.expected_closing_cash).toBe(1600);
    expect(closeRes.body.shift.cash_variance).toBe(-20);

    // SEC-02: Manager cannot bypass PENDING_ADMIN_APPROVAL via /reconcile
    const mgrRecShift = await request(app)
      .post(`/api/shifts/${shiftId}/reconcile`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ notes: 'Verified variance' });
    expect(mgrRecShift.status).toBe(403);

    const recShift = await request(app)
      .post(`/api/shifts/${shiftId}/reconcile`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ notes: 'Verified variance' });
    expect(recShift.status).toBe(200);

    // Inventory & Profitability report
    const repRes = await request(app)
      .get('/api/reports/inventory-analytics')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(repRes.status).toBe(200);
    expect(repRes.body.wastage).toHaveLength(1);
    expect(repRes.body.stockAdjustments.length).toBeGreaterThanOrEqual(1);
    expect(repRes.body.shiftReconciliation).toHaveLength(1);
    expect(repRes.body.recipeCostChanges.length).toBeGreaterThanOrEqual(2);
  });
});
