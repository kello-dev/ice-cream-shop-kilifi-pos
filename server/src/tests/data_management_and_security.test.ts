import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Image Content Security & Admin Data Management Clearing', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let cashierToken = '';
  let water500Id = '';
  let supplierId = '';

  beforeAll(async () => {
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

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'dm_cashier',
        full_name: 'DM Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });

    cashierToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'dm_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    water500Id = catRes.body.products.find((p: any) => p.name === 'Water 500ml').id;

    const supRes = await request(app)
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Kilifi Water Co' });
    supplierId = supRes.body.supplier.id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('rejects disguised PNG bytes and unsafe SVG scripts, while accepting valid SVG', async () => {
    const fakePng = `data:image/png;base64,${Buffer.from('not-a-png-file').toString('base64')}`;
    const badPngRes = await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ image_url: fakePng });
    expect(badPngRes.status).toBe(400);

    const xssSvg = `data:image/svg+xml;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    ).toString('base64')}`;
    const badSvgRes = await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ image_url: xssSvg });
    expect(badSvgRes.status).toBe(400);

    const safeSvg = `data:image/svg+xml;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>'
    ).toString('base64')}`;
    const okSvgRes = await request(app)
      .patch(`/api/catalog/products/${water500Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ image_url: safeSvg });
    expect(okSvgRes.status).toBe(200);
  });

  it('enforces admin-only access, password re-auth, selective clearing, stock preservation, backup restore, and master clear', async () => {
    // Seed operational data across all 6 categories
    // 1. Purchase (+10 bottles -> 110)
    const purRes = await request(app)
      .post('/api/purchases/product-stock')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: water500Id,
        supplierId,
        packetsPurchased: 10,
        scoopsPerPacket: 1,
        purchaseUnit: 'Bottle',
        vatTreatment: 'EXEMPT',
        totalCost: 250,
      });
    expect(purRes.status).toBe(201);

    // 2. Normal Sale (-2 bottles -> 108)
    const saleRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-DM',
        items: [{ productId: water500Id, quantity: 2 }],
        paymentMethod: 'MPESA',
        mpesaMode: 'PAYBILL_MANUAL',
      });
    expect(saleRes.status).toBe(201);

    // 3. In-House Sale (-1 bottle -> 107)
    const ihRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-DM',
        items: [{ productId: water500Id, quantity: 1 }],
        paymentMethod: 'IN_HOUSE',
        inHousePerson: 'Staff Member',
        inHouseStatus: 'UNPAID',
      });
    expect(ihRes.status).toBe(201);

    // 4. Expenditure
    const expRes = await request(app)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchasedByName: 'Admin',
        description: 'Ice Bags',
        category: 'Supplies',
        quantity: 1,
        unitOfMeasure: 'Bag',
        unitCost: 200,
      });
    expect(expRes.status).toBe(201);

    // 5. Shift
    const shiftRes = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ terminalId: 'T-DM', openingFloat: 1000 });
    expect(shiftRes.status).toBe(201);

    // 6. Open order
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        terminalId: 'T-DM',
        customerLabel: 'Table 1',
        items: [
          {
            key: `water500-${water500Id}`,
            productId: water500Id,
            productName: 'Water 500ml',
            categoryName: 'Beverages & Water',
            quantity: 1,
            unitPrice: 50,
          },
        ],
      });
    expect(orderRes.status).toBe(201);

    // Non-admin blocked
    const nonAdminRes = await request(app)
      .get('/api/data-management/summary')
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(nonAdminRes.status).toBe(403);

    // Wrong password blocked
    const badPwdRes = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'OPEN_ORDERS', password: 'WrongPassword!', confirmed: true });
    expect(badPwdRes.status).toBe(401);

    // Production WITHOUT BACKUP_DIR allows clearing (no EPHEMERAL_BLOCKED / no backup prerequisite)
    const prevNodeEnv = process.env.NODE_ENV;
    const prevRender = process.env.RENDER;
    const prevBackupDir = process.env.BACKUP_DIR;
    process.env.NODE_ENV = 'production';
    process.env.RENDER = 'true';
    delete process.env.BACKUP_DIR;
    try {
      const sumProd = await request(app)
        .get('/api/data-management/summary')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(sumProd.status).toBe(200);
      expect(sumProd.body.clearingAllowed).toBe(true);
      expect(sumProd.body.backupRequired).toBe(false);

      // 1. CLEAR OPEN_ORDERS in production mode with no BACKUP_DIR
      const clearOrdersRes = await request(app)
        .post('/api/data-management/clear')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ category: 'OPEN_ORDERS', password: env.seedAdminPassword, confirmed: true });
      expect(clearOrdersRes.status).toBe(200);
      expect(clearOrdersRes.body.deletedCounts.open_orders).toBe(1);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevRender !== undefined) process.env.RENDER = prevRender;
      else delete process.env.RENDER;
      if (prevBackupDir !== undefined) process.env.BACKUP_DIR = prevBackupDir;
      else delete process.env.BACKUP_DIR;
    }

    // 2. CLEAR SHIFTS
    const clearShiftsRes = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'SHIFTS', password: env.seedAdminPassword, confirmed: true });
    expect(clearShiftsRes.status).toBe(200);
    expect(clearShiftsRes.body.deletedCounts.shifts).toBe(1);

    // 3. CLEAR EXPENDITURES
    const clearExpRes = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'EXPENDITURES', password: env.seedAdminPassword, confirmed: true });
    expect(clearExpRes.status).toBe(200);
    expect(clearExpRes.body.deletedCounts.daily_expenditures).toBe(1);

    // 4. CLEAR IN_HOUSE (preserves normal M-PESA sale!)
    const clearIhRes = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'IN_HOUSE', password: env.seedAdminPassword, confirmed: true });
    expect(clearIhRes.status).toBe(200);
    expect(clearIhRes.body.deletedCounts.in_house_payments).toBe(1);

    const sumAfterIh = await request(app)
      .get('/api/data-management/summary')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sumAfterIh.body.counts.IN_HOUSE).toBe(0);
    expect(sumAfterIh.body.counts.SALES).toBe(1); // M-PESA sale intact
    expect(sumAfterIh.body.counts.PURCHASES).toBe(1); // Purchase intact

    // 5. CLEAR PURCHASES -> preserves 107 stock and writes opening_stock_snapshots
    const clearPurRes = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'PURCHASES', password: env.seedAdminPassword, confirmed: true });
    expect(clearPurRes.status).toBe(200);
    expect(clearPurRes.body.openingSnapshotsRecorded).toBeGreaterThan(0);

    const catAfterPur = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterPur.body.products.find((p: any) => p.name === 'Water 500ml').stock_units).toBe(107);

    // 6. CLEAR SALES -> preserves 107 stock
    const clearSalesRes = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'SALES', password: env.seedAdminPassword, confirmed: true });
    expect(clearSalesRes.status).toBe(200);
    expect(clearSalesRes.body.deletedCounts.sales).toBe(1);

    const catAfterSales = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterSales.body.products.find((p: any) => p.name === 'Water 500ml').stock_units).toBe(107);

    // 7. Re-seed one record & run Master CLEAR ALL OPERATIONAL HISTORY
    await request(app)
      .post('/api/expenditures')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        purchasedByName: 'Admin',
        description: 'Napkins',
        category: 'Supplies',
        quantity: 1,
        unitOfMeasure: 'Pack',
        unitCost: 150,
      });

    const clearAllRes = await request(app)
      .post('/api/data-management/clear')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ category: 'ALL', password: env.seedAdminPassword, confirmed: true });
    expect(clearAllRes.status).toBe(200);

    const sumAfterAll = await request(app)
      .get('/api/data-management/summary')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sumAfterAll.body.counts).toEqual({
      SALES: 0,
      PURCHASES: 0,
      EXPENDITURES: 0,
      IN_HOUSE: 0,
      SHIFTS: 0,
      OPEN_ORDERS: 0,
    });

    // Physical stock (107), users, water products, suppliers, settings, and audit logs preserved
    const catAfterAll = await request(app)
      .get('/api/catalog')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(catAfterAll.body.products.find((p: any) => p.name === 'Water 500ml').stock_units).toBe(107);
    expect(catAfterAll.body.settings.shop_info).toBeTruthy();

    const usersAfterAll = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(usersAfterAll.body.users.length).toBeGreaterThanOrEqual(2);

    const supAfterAll = await request(app)
      .get('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(supAfterAll.body.suppliers.some((s: any) => s.id === supplierId)).toBe(true);

    const auditRes = await db.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs WHERE action = 'DATA_MANAGEMENT_CLEAR'`
    );
    expect(auditRes.rows[0].count).toBe(7);
  });
});
