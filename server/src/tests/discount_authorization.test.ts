import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('FIND-001: Discount Authorization, Order Binding, Offline Sync & Idempotency', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let adminId = '';
  let managerToken = '';
  let managerId = '';
  let plainManagerToken = '';
  let cashier1Token = '';
  let cashier1Id = '';
  let cashier2Token = '';
  let waterId = '';

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: env.seedAdminUsername, password: env.seedAdminPassword });
    adminToken = adminLogin.body.token;
    adminId = adminLogin.body.user.id;

    const mgrRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'disc_mgr',
        full_name: 'Discount Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_authorize_discounts: true,
      });
    managerId = mgrRes.body.user.id;

    const plainMgrRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'plain_mgr',
        full_name: 'Plain Manager',
        password: 'Password123!',
        role: 'MANAGER',
        can_authorize_discounts: false,
      });
    expect(plainMgrRes.status).toBe(201);

    const c1Res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'disc_c1',
        full_name: 'Discount Cashier 1',
        password: 'Password123!',
        role: 'CASHIER',
      });
    cashier1Id = c1Res.body.user.id;

    await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'disc_c2',
        full_name: 'Discount Cashier 2',
        password: 'Password123!',
        role: 'CASHIER',
      });

    managerToken = (
      await request(app).post('/api/auth/login').send({ username: 'disc_mgr', password: 'Password123!' })
    ).body.token;
    plainManagerToken = (
      await request(app).post('/api/auth/login').send({ username: 'plain_mgr', password: 'Password123!' })
    ).body.token;
    cashier1Token = (
      await request(app).post('/api/auth/login').send({ username: 'disc_c1', password: 'Password123!' })
    ).body.token;
    cashier2Token = (
      await request(app).post('/api/auth/login').send({ username: 'disc_c2', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    const water = catRes.body.products.find((p: any) => p.name === 'Water 500ml');
    waterId = water.id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('blocks raw Admin UUID without token, forged/replayed/wrong-cashier/over-limit/expired/revoked tokens, and preserves unused token on rollback', async () => {
    const txA = crypto.randomUUID();
    const txB = crypto.randomUUID();

    // 1. Raw Admin UUID without discountAuthToken -> 403
    const bypassRes = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthorizedBy: adminId,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(bypassRes.status).toBe(403);

    // 2. Plain manager without can_authorize_discounts cannot self-authorize or issue tokens -> 403
    const plainMgrSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${plainManagerToken}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(plainMgrSale.status).toBe(403);

    // 3. Issue valid SALE token bound to txA & cashier1
    const authRes = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        username: 'disc_mgr',
        password: 'Password123!',
        targetType: 'SALE',
        clientTxId: txA,
        maxDiscountAmount: 25,
      });
    expect(authRes.status).toBe(200);
    const tokenA = authRes.body.discountAuthToken as string;
    const jtiA = authRes.body.jti as string;

    // Wrong cashier -> 403
    const wrongCashier = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: tokenA,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(wrongCashier.status).toBe(403);

    // Wrong clientTxId -> 403
    const wrongTx = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txB,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: tokenA,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(wrongTx.status).toBe(403);

    // Exceeds approved maxDiscountAmount -> 403
    const overLimit = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 30,
        discountAuthToken: tokenA,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(overLimit.status).toBe(403);

    // Forged / tampered token & standard login JWT -> 403
    const forged = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: adminToken,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(forged.status).toBe(403);

    // Transaction failure mid-sale (insufficient cash tendered) -> rolls back consumed_at
    const failedTx = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: tokenA,
        paymentMethod: 'CASH',
        amountTendered: 10,
      });
    expect(failedTx.status).toBe(400);

    const rowBeforeCommit = await db.query(
      'SELECT consumed_at FROM discount_authorizations WHERE jti = $1',
      [jtiA]
    );
    expect(rowBeforeCommit.rows[0].consumed_at).toBeNull();

    // Valid retry with sufficient cash -> 201
    const okSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: tokenA,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(okSale.status).toBe(201);
    expect(okSale.body.sale.discount_authorized_by).toBe(managerId);

    // Same clientTxId + identical payload -> 200 deduplicated (even though token is consumed)
    const idempOk = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: tokenA,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(idempOk.status).toBe(200);
    expect(idempOk.body.deduplicated).toBe(true);

    // Same clientTxId + modified payload -> 409
    const idempMod = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 3 }],
        discountAmount: 20,
        discountAuthToken: tokenA,
        paymentMethod: 'CASH',
        amountTendered: 150,
      });
    expect(idempMod.status).toBe(409);

    // Same clientTxId by different cashier -> 409
    const idempCrossCashier = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier2Token}`)
      .send({
        clientTxId: txA,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(idempCrossCashier.status).toBe(409);

    // Expired token -> 403
    const txExp = crypto.randomUUID();
    const expAuth = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        username: 'disc_mgr',
        password: 'Password123!',
        targetType: 'SALE',
        clientTxId: txExp,
        maxDiscountAmount: 15,
      });
    await db.query(`UPDATE discount_authorizations SET expires_at = NOW() - INTERVAL '1 minute' WHERE jti = $1`, [
      expAuth.body.jti,
    ]);
    const expSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txExp,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 1 }],
        discountAmount: 15,
        discountAuthToken: expAuth.body.discountAuthToken,
        paymentMethod: 'CASH',
        amountTendered: 50,
      });
    expect(expSale.status).toBe(403);

    // Authorizer loses permission after issuance -> 403
    const txRev = crypto.randomUUID();
    const revAuth = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        username: 'disc_mgr',
        password: 'Password123!',
        targetType: 'SALE',
        clientTxId: txRev,
        maxDiscountAmount: 15,
      });
    await db.query(`UPDATE users SET can_authorize_discounts = FALSE WHERE id = $1`, [managerId]);
    const strippedSale = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: txRev,
        terminalId: 'T-DISC',
        items: [{ productId: waterId, quantity: 1 }],
        discountAmount: 15,
        discountAuthToken: revAuth.body.discountAuthToken,
        paymentMethod: 'CASH',
        amountTendered: 50,
      });
    expect(strippedSale.status).toBe(403);
    await db.query(`UPDATE users SET can_authorize_discounts = TRUE WHERE id = $1`, [managerId]);
  });

  it('enforces strict SALE vs ORDER mutual exclusion, order binding, replacement/revocation, and concurrent checkout', async () => {
    const orderAId = crypto.randomUUID();
    const orderBId = crypto.randomUUID();
    const saleTxId = crypto.randomUUID();

    // Direct SALE token cannot create or complete an open order
    const saleAuth = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        username: env.seedAdminUsername,
        password: env.seedAdminPassword,
        targetType: 'SALE',
        clientTxId: saleTxId,
        maxDiscountAmount: 20,
      });
    const orderWithSaleToken = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        id: orderAId,
        terminalId: 'T-ORD',
        items: [
          {
            key: `w-${waterId}`,
            productId: waterId,
            productName: 'Water 500ml',
            categoryName: 'Beverages & Water',
            quantity: 2,
            unitPrice: 50,
          },
        ],
        discountAmount: 20,
        discountAuthToken: saleAuth.body.discountAuthToken,
      });
    expect(orderWithSaleToken.status).toBe(403);

    // ORDER token for orderAId cannot be used on a direct sale
    const ordAuthA = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        username: env.seedAdminUsername,
        password: env.seedAdminPassword,
        targetType: 'ORDER',
        orderId: orderAId,
        maxDiscountAmount: 20,
      });
    const directWithOrderToken = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: crypto.randomUUID(),
        terminalId: 'T-ORD',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: ordAuthA.body.discountAuthToken,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(directWithOrderToken.status).toBe(403);

    // Create Order A with ordAuthA
    const createOrdA = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        id: orderAId,
        terminalId: 'T-ORD',
        items: [
          {
            key: `w-${waterId}`,
            productId: waterId,
            productName: 'Water 500ml',
            categoryName: 'Beverages & Water',
            quantity: 2,
            unitPrice: 50,
          },
        ],
        discountAmount: 20,
        discountAuthToken: ordAuthA.body.discountAuthToken,
      });
    expect(createOrdA.status).toBe(201);
    expect(createOrdA.body.order.discount_authorization_jti).toBe(ordAuthA.body.jti);

    // Order A bound token cannot complete Order B
    const createOrdB = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        id: orderBId,
        terminalId: 'T-ORD',
        items: [
          {
            key: `w-${waterId}`,
            productId: waterId,
            productName: 'Water 500ml',
            categoryName: 'Beverages & Water',
            quantity: 2,
            unitPrice: 50,
          },
        ],
        discountAmount: 0,
      });
    expect(createOrdB.status).toBe(201);
    const completeBWithA = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: crypto.randomUUID(),
        openOrderId: orderBId,
        terminalId: 'T-ORD',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        discountAuthToken: ordAuthA.body.discountAuthToken,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(completeBWithA.status).toBe(403);

    // Fresh ORDER token during checkout revokes replaced jti and handles concurrent checkout safely
    const freshOrdAuthA = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        username: env.seedAdminUsername,
        password: env.seedAdminPassword,
        targetType: 'ORDER',
        orderId: orderAId,
        maxDiscountAmount: 25,
      });
    const [chk1, chk2] = await Promise.all([
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          clientTxId: crypto.randomUUID(),
          openOrderId: orderAId,
          terminalId: 'T-ORD',
          items: [{ productId: waterId, quantity: 2 }],
          discountAmount: 25,
          discountAuthToken: freshOrdAuthA.body.discountAuthToken,
          paymentMethod: 'CASH',
          amountTendered: 100,
        }),
      request(app)
        .post('/api/sales')
        .set('Authorization', `Bearer ${cashier1Token}`)
        .send({
          clientTxId: crypto.randomUUID(),
          openOrderId: orderAId,
          terminalId: 'T-ORD',
          items: [{ productId: waterId, quantity: 2 }],
          discountAmount: 25,
          discountAuthToken: freshOrdAuthA.body.discountAuthToken,
          paymentMethod: 'CASH',
          amountTendered: 100,
        }),
    ]);
    const statuses = [chk1.status, chk2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const oldAuthState = await db.query(
      'SELECT revoked_at FROM discount_authorizations WHERE jti = $1',
      [ordAuthA.body.jti]
    );
    expect(oldAuthState.rows[0].revoked_at).not.toBeNull();
  });

  it('enforces offline creator identity, supervisor approval without cashier substitution, token_version revocation, and legacy payload_hash NULL checks', async () => {
    const offlineTxId = crypto.randomUUID();
    const expiredCreatorToken = jwt.sign({ sub: cashier1Id, role: 'CASHIER', tv: 1 }, env.jwtSecret, {
      expiresIn: -10,
    });

    // 1. Expired creatorAuthToken -> REAUTH_REQUIRED
    const expSync = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        transactions: [
          {
            clientTxId: offlineTxId,
            receiptNumber: `OFF-${Date.now()}`,
            terminalId: 'T-OFF',
            cashierId: cashier1Id,
            creatorAuthToken: expiredCreatorToken,
            items: [{ productId: waterId, quantity: 1 }],
            paymentMethod: 'CASH',
            amountTendered: 50,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(expSync.status).toBe(200);
    expect(expSync.body.results[0].status).toBe('REAUTH_REQUIRED');

    // 2. Manager syncing Cashier's offline discounted sale without approval -> NEEDS_DISCOUNT_APPROVAL (Manager NOT substituted)
    const noApprovalSync = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        transactions: [
          {
            clientTxId: offlineTxId,
            receiptNumber: `OFF-DISC-${Date.now()}`,
            terminalId: 'T-OFF',
            cashierId: cashier1Id,
            creatorAuthToken: cashier1Token,
            items: [{ productId: waterId, quantity: 2 }],
            discountAmount: 20,
            paymentMethod: 'CASH',
            amountTendered: 100,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(noApprovalSync.status).toBe(200);
    expect(noApprovalSync.body.results[0].status).toBe('NEEDS_DISCOUNT_APPROVAL');

    // 3. Supervisor approves queued sale for cashier1Id + offlineTxId, then Manager syncs -> SYNCED with cashier_id = cashier1Id
    const supApprove = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        username: 'disc_mgr',
        password: 'Password123!',
        targetType: 'SALE',
        clientTxId: offlineTxId,
        cashierId: cashier1Id,
        maxDiscountAmount: 20,
      });
    expect(supApprove.status).toBe(200);

    const approvedSync = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        transactions: [
          {
            clientTxId: offlineTxId,
            receiptNumber: `OFF-DISC-${Date.now()}`,
            terminalId: 'T-OFF',
            cashierId: cashier1Id,
            creatorAuthToken: cashier1Token,
            discountAmount: 20,
            discountAuthToken: supApprove.body.discountAuthToken,
            items: [{ productId: waterId, quantity: 2 }],
            paymentMethod: 'CASH',
            amountTendered: 100,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(approvedSync.status).toBe(200);
    expect(approvedSync.body.results[0].status).toBe('SYNCED');

    const syncedRow = await db.query(
      'SELECT cashier_id, discount_authorized_by FROM sales WHERE client_tx_id = $1',
      [offlineTxId]
    );
    expect(syncedRow.rows[0].cashier_id).toBe(cashier1Id);
    expect(syncedRow.rows[0].discount_authorized_by).toBe(managerId);

    // 4. Legacy sale (payload_hash IS NULL): identical retry -> DEDUPLICATED; modified retry -> 409
    await db.query('UPDATE sales SET payload_hash = NULL WHERE client_tx_id = $1', [offlineTxId]);
    const legacyMatch = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: offlineTxId,
        terminalId: 'T-OFF',
        items: [{ productId: waterId, quantity: 2 }],
        discountAmount: 20,
        paymentMethod: 'CASH',
        amountTendered: 100,
      });
    expect(legacyMatch.status).toBe(200);
    expect(legacyMatch.body.deduplicated).toBe(true);

    const legacyModified = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${cashier1Token}`)
      .send({
        clientTxId: offlineTxId,
        terminalId: 'T-OFF',
        items: [{ productId: waterId, quantity: 3 }],
        discountAmount: 20,
        paymentMethod: 'CASH',
        amountTendered: 150,
      });
    expect(legacyModified.status).toBe(409);

    // 5. Stripping manager's can_authorize_discounts bumps token_version and blocks stale JWT on sync
    const oldMgrToken = managerToken;
    const stripRes = await request(app)
      .patch(`/api/users/${managerId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ can_authorize_discounts: false });
    expect(stripRes.status).toBe(200);

    const staleCheck = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldMgrToken}`);
    expect(staleCheck.status).toBe(401);
  });
});
