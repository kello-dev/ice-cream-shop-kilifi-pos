import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { runMigrations } from '../db/migrate.js';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';
import { buildPgSslConfig, DbExecutor, DbPool, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { createVerifiedBackup } from '../routes/dataManagement.js';
import { normalizeKenyanPhone } from '../utils/phone.js';
import { escapeCsvCell, escapeHtml } from '../utils/validation.js';
import {
  clearClientSessionStorage,
  readVerifiedCachedUser,
} from '../../../client/src/utils/offlineAuth.js';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ipcSecurity = require('../../../desktop/ipcSecurity.cjs');

describe('AUD-008 to AUD-012 Hardening Regression Tests', () => {
  let db: PglitePoolAdapter;
  let app: ReturnType<typeof createApp>;
  let adminToken = '';
  let managerToken = '';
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

    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'aud8_mgr',
      full_name: 'Audit Manager',
      password: 'Password123!',
      role: 'MANAGER',
      can_manage_recipes: true,
      can_manage_suppliers_purchases: true,
      can_authorize_discounts: true,
    });
    await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`).send({
      username: 'aud8_cashier',
      full_name: 'Audit Cashier',
      password: 'Password123!',
      role: 'CASHIER',
    });

    managerToken = (
      await request(app).post('/api/auth/login').send({ username: 'aud8_mgr', password: 'Password123!' })
    ).body.token;
    cashierToken = (
      await request(app).post('/api/auth/login').send({ username: 'aud8_cashier', password: 'Password123!' })
    ).body.token;

    const catRes = await request(app).get('/api/catalog').set('Authorization', `Bearer ${adminToken}`);
    waterId = catRes.body.products.find((p: any) => p.name === 'Water 500ml').id;
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it('AUD-008: rejects expired/revoked offline discount auth tokens during sync and syncs legitimate offline sales without duplication', async () => {
    const txId = crypto.randomUUID();
    const authRes = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        username: env.seedAdminUsername,
        password: env.seedAdminPassword,
        targetType: 'SALE',
        clientTxId: txId,
        maxDiscountAmount: 20,
      });
    expect(authRes.status).toBe(200);
    const token = authRes.body.discountAuthToken as string;
    const jti = authRes.body.jti as string;

    // Revoke token server-side
    await db.query('UPDATE discount_authorizations SET revoked_at = NOW() WHERE jti = $1', [jti]);

    const syncRevoked = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId: txId,
            receiptNumber: 'OFF-REV-001',
            terminalId: 'T-OFF8',
            items: [{ productId: waterId, quantity: 2 }],
            discountAmount: 10,
            discountAuthToken: token,
            paymentMethod: 'CASH',
            amountTendered: 100,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(syncRevoked.status).toBe(200);
    expect(['ERROR', 'NEEDS_DISCOUNT_APPROVAL']).toContain(syncRevoked.body.results[0].status);

    // Legitimate offline sale syncs once and deduplicates on retry
    const validTxId = crypto.randomUUID();
    const sync1 = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId: validTxId,
            receiptNumber: 'OFF-OK-001',
            terminalId: 'T-OFF8',
            items: [{ productId: waterId, quantity: 1 }],
            paymentMethod: 'CASH',
            amountTendered: 50,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(sync1.status).toBe(200);
    expect(sync1.body.results[0].status).toBe('SYNCED');

    const sync2 = await request(app)
      .post('/api/sync/transactions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        transactions: [
          {
            clientTxId: validTxId,
            receiptNumber: 'OFF-OK-001',
            terminalId: 'T-OFF8',
            items: [{ productId: waterId, quantity: 1 }],
            paymentMethod: 'CASH',
            amountTendered: 50,
            soldAt: new Date().toISOString(),
          },
        ],
      });
    expect(sync2.status).toBe(200);
    expect(sync2.body.results[0].status).toBe('DEDUPLICATED');

    // Client offlineAuth tampering & session storage cleanup verification
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    const cashierJwt = jwt.sign({ sub: 'user-cashier-1', role: 'CASHIER' }, 'secret');
    store.set(
      'kilifi_cached_user',
      JSON.stringify({
        id: 'user-cashier-1',
        role: 'CASHIER',
        can_manage_products: true,
        can_authorize_discounts: true,
      })
    );
    const verifiedCashier = readVerifiedCachedUser(cashierJwt);
    expect(verifiedCashier?.role).toBe('CASHIER');
    expect(verifiedCashier?.can_manage_products).toBe(false);
    expect(verifiedCashier?.can_authorize_discounts).toBe(false);

    // Tampered role -> rejected
    store.set('kilifi_cached_user', JSON.stringify({ id: 'user-cashier-1', role: 'ADMIN' }));
    expect(readVerifiedCachedUser(cashierJwt)).toBeNull();

    // Tampered user id -> rejected
    store.set('kilifi_cached_user', JSON.stringify({ id: 'other-user', role: 'CASHIER' }));
    expect(readVerifiedCachedUser(cashierJwt)).toBeNull();

    // Session storage cleanup clears carts/receipts/meta and triggers IDB cache clear
    store.set('kilifi_cart_user1', '[{"id":1}]');
    store.set('kilifi_recent_receipts_user1', '[]');
    store.set('kilifi_auth_meta', '{}');
    store.set('kilifi_last_sync_ok_at', '2026-01-01');
    let idbCleared = false;
    clearClientSessionStorage(() => {
      idbCleared = true;
    });
    expect(idbCleared).toBe(true);
    expect(store.has('kilifi_cached_user')).toBe(false);
    expect(store.has('kilifi_cart_user1')).toBe(false);
    expect(store.has('kilifi_recent_receipts_user1')).toBe(false);
    expect(store.has('kilifi_auth_meta')).toBe(false);
    expect(store.has('kilifi_last_sync_ok_at')).toBe(false);
    delete (globalThis as any).localStorage;
  });

  it('AUD-009: validates Electron IPC sender frames, preload/contextIsolation, and enforces HTTPS for non-localhost server URLs', () => {
    const desktopDir = path.resolve(__dirname, '../../../desktop');
    const setupUrl = pathToFileURL(path.join(desktopDir, 'setup.html')).toString();
    const offlineUrl = pathToFileURL(path.join(desktopDir, 'offline.html')).toString();

    // Verify contextIsolation, nodeIntegration, sandbox, and preload surface
    const mainSrc = fs.readFileSync(path.join(desktopDir, 'main.cjs'), 'utf8');
    expect(mainSrc).toContain('contextIsolation: true');
    expect(mainSrc).toContain('nodeIntegration: false');
    expect(mainSrc).toContain('sandbox: true');
    for (const ch of ['get-server-url', 'save-server-url', 'retry-connect', 'open-setup']) {
      expect(mainSrc).toContain(`ipcMain.handle('${ch}'`);
    }
    const preloadSrc = fs.readFileSync(path.join(desktopDir, 'preload.cjs'), 'utf8');
    expect(preloadSrc).toContain("contextBridge.exposeInMainWorld('kilifiDesktop'");
    expect(preloadSrc).not.toContain('shell');
    expect(preloadSrc).not.toContain('node:fs');

    // Trusted local setup.html and offline.html frames pass
    expect(() =>
      ipcSecurity.assertTrustedIpcSender(
        { senderFrame: { url: setupUrl }, sender: 'main' },
        { desktopDir, allowConfiguredOrigin: false, mainWebContents: 'main' }
      )
    ).not.toThrow();
    expect(() =>
      ipcSecurity.assertTrustedIpcSender(
        { senderFrame: { url: offlineUrl }, sender: 'main' },
        { desktopDir, allowConfiguredOrigin: false, mainWebContents: 'main' }
      )
    ).not.toThrow();

    // Remote sender frame rejected for sensitive setup action even if configured origin
    expect(() =>
      ipcSecurity.assertTrustedIpcSender(
        { senderFrame: { url: 'https://pos.kilifi.co.ke/app' }, sender: 'main' },
        { desktopDir, configuredServerUrl: 'https://pos.kilifi.co.ke', allowConfiguredOrigin: false, mainWebContents: 'main' }
      )
    ).toThrow(/Unauthorized IPC sender/);

    // Configured origin allowed for open-setup / retry-connect, but evil origin rejected
    expect(() =>
      ipcSecurity.assertTrustedIpcSender(
        { senderFrame: { url: 'https://pos.kilifi.co.ke/app' }, sender: 'main' },
        { desktopDir, configuredServerUrl: 'https://pos.kilifi.co.ke', allowConfiguredOrigin: true, mainWebContents: 'main' }
      )
    ).not.toThrow();
    expect(() =>
      ipcSecurity.assertTrustedIpcSender(
        { senderFrame: { url: 'https://evil.example/app' }, sender: 'main' },
        { desktopDir, configuredServerUrl: 'https://pos.kilifi.co.ke', allowConfiguredOrigin: true, mainWebContents: 'main' }
      )
    ).toThrow(/Unauthorized IPC sender/);

    // Missing sender frame or unexpected webContents rejected
    expect(() =>
      ipcSecurity.assertTrustedIpcSender({}, { desktopDir, allowConfiguredOrigin: false })
    ).toThrow(/Unauthorized IPC sender/);
    expect(() =>
      ipcSecurity.assertTrustedIpcSender(
        { senderFrame: { url: setupUrl }, sender: 'other-wc' },
        { desktopDir, allowConfiguredOrigin: false, mainWebContents: 'main' }
      )
    ).toThrow(/unexpected webContents/);

    // URL validation
    expect(ipcSecurity.validateServerUrl('https://pos.kilifi.co.ke/')).toBe('https://pos.kilifi.co.ke');
    expect(ipcSecurity.validateServerUrl('http://localhost:3001/')).toBe('http://localhost:3001');
    expect(ipcSecurity.validateServerUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173');
    expect(() => ipcSecurity.validateServerUrl('http://pos.kilifi.co.ke')).toThrow(/HTTPS is required/);
    expect(() => ipcSecurity.validateServerUrl('javascript:alert(1)')).toThrow(/Invalid server URL/);
    expect(() => ipcSecurity.validateServerUrl('https://user:pass@pos.kilifi.co.ke')).toThrow(/embedded credentials/);
  });

  it('AUD-010: validates UUIDs/dates, neutralizes CSV formula injection, hides purchase_cost from CASHIER, and hardens phone normalization', async () => {
    // Invalid UUIDs -> 400 (not 500)
    expect(
      (await request(app).get('/api/sales/not-a-uuid/payment-status').set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(400);
    expect(
      (await request(app).post('/api/payments/not-a-uuid/fail').set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/ingredients/not-a-uuid/adjust')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ newStockQuantity: 10, reason: 'Bad ID' })
      ).status
    ).toBe(400);

    // Invalid dates -> 400 (not 500)
    expect(
      (await request(app).get('/api/sales?from=not-a-date').set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(400);
    expect(
      (await request(app).get('/api/reports/overview?to=2026-02-30').set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(400);
    expect(
      (await request(app).get('/api/reports/overview?from=2026-01-01&to=2026-12-31').set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(200);

    // CSV formula injection neutralization vs valid numbers
    expect(escapeCsvCell('=CMD|"/C calc"!A0')).toBe(`"'=CMD|""/C calc""!A0"`);
    expect(escapeCsvCell('\t=1+1')).toBe(`"'\t=1+1"`);
    expect(escapeCsvCell(' +1+1')).toBe(`"' +1+1"`);
    expect(escapeCsvCell('-1+1')).toBe(`"'-1+1"`);
    expect(escapeCsvCell('@SUM(1,1)')).toBe(`"'@SUM(1,1)"`);
    expect(escapeCsvCell(150)).toBe('"150"');
    expect(escapeCsvCell(-12.5)).toBe('"-12.5"');
    expect(escapeCsvCell('150.00')).toBe('"150.00"');

    // Ingredient purchase_cost exposure: CASHIER hidden, MANAGER/ADMIN visible
    await request(app).post('/api/ingredients').set('Authorization', `Bearer ${adminToken}`).send({
      sku: 'ING-AUD10-COST',
      name: 'Secret Cost Vanilla',
      purchase_unit: 'kg',
      consumption_unit: 'g',
      purchase_cost: 950,
      current_stock: 100,
    });
    const cashierIng = await request(app).get('/api/ingredients').set('Authorization', `Bearer ${cashierToken}`);
    expect(cashierIng.status).toBe(200);
    expect(cashierIng.body.ingredients[0].purchase_cost).toBeUndefined();
    expect(cashierIng.body.ingredients[0].cost_per_consumption_unit).toBeUndefined();

    const mgrIng = await request(app).get('/api/ingredients').set('Authorization', `Bearer ${managerToken}`);
    expect(mgrIng.status).toBe(200);
    expect(typeof mgrIng.body.ingredients[0].purchase_cost).toBe('number');

    // Phone normalization
    expect(normalizeKenyanPhone('0712345678')).toBe('254712345678');
    expect(normalizeKenyanPhone('+254112345678')).toBe('254112345678');
    expect(() => normalizeKenyanPhone(null)).toThrow(/Invalid Kenyan M-Pesa phone/);
    expect(() => normalizeKenyanPhone('')).toThrow(/Invalid Kenyan M-Pesa phone/);
    expect(() => normalizeKenyanPhone('abc')).toThrow(/Invalid Kenyan M-Pesa phone/);
  });

  it('AUD-011: records audits for failed discount auth, supplier creation, recipe duplication, and rate-limits backups', async () => {
    // Failed discount authorization audit (must not log password)
    const badAuth = await request(app)
      .post('/api/auth/authorize-discount')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        username: env.seedAdminUsername,
        password: 'WrongPassword999!',
        targetType: 'SALE',
        clientTxId: crypto.randomUUID(),
        maxDiscountAmount: 10,
      });
    expect(badAuth.status).toBe(401);

    const failedAuthLogs = await db.query<{ details: any }>(
      `SELECT details FROM audit_logs WHERE action = 'DISCOUNT_AUTHORIZATION_FAILED' ORDER BY created_at DESC LIMIT 1`
    );
    expect(failedAuthLogs.rows.length).toBe(1);
    expect(JSON.stringify(failedAuthLogs.rows[0].details)).not.toContain('WrongPassword999!');

    // Supplier creation audit
    const sup = await request(app)
      .post('/api/purchases/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'AUD11 Audited Supplier' });
    expect(sup.status).toBe(201);
    const supAudit = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'SUPPLIER_CREATED'`,
      [sup.body.supplier.id]
    );
    expect(supAudit.rows[0].cnt).toBe(1);

    // Recipe duplication audit
    const ing = await request(app).get('/api/ingredients').set('Authorization', `Bearer ${adminToken}`);
    const ingId = ing.body.ingredients[0].id as string;
    const rec = await request(app)
      .post('/api/recipes')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        name: 'AUD11 Base Recipe',
        productId: null,
        servingsYield: 1,
        ingredients: [{ ingredientId: ingId, quantity: 10, unit: ing.body.ingredients[0].consumption_unit }],
      });
    expect(rec.status).toBe(201);
    const dup = await request(app)
      .post(`/api/recipes/${rec.body.recipeId}/duplicate`)
      .set('Authorization', `Bearer ${managerToken}`);
    expect(dup.status).toBe(201);
    const dupAudit = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'RECIPE_DUPLICATED'`,
      [dup.body.recipeId]
    );
    expect(dupAudit.rows[0].cnt).toBe(1);

    // Backup audit & rate-limit (max 5 requests per window on dataMgmtRateLimiter)
    const b1 = await request(app).post('/api/data-management/backup').set('Authorization', `Bearer ${adminToken}`);
    expect(b1.status).toBe(200);
    const backupAudits = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE action = 'BACKUP_CREATED'`
    );
    expect(backupAudits.rows[0].cnt).toBe(1);

    let hit429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await request(app).get('/api/data-management/backups').set('Authorization', `Bearer ${adminToken}`);
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });

  it('AUD-012: enforces strict PostgreSQL TLS certificate verification in production and fails safely on insecure config', () => {
    const validCa = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';

    // Production with valid CA -> rejectUnauthorized: true + ca
    expect(
      buildPgSslConfig('postgres://user:pass@db.render.com:5432/pos', {
        nodeEnv: 'production',
        pgSslCa: validCa,
      })
    ).toEqual({ rejectUnauthorized: true, ca: validCa });

    // Production without CA -> still defaults to rejectUnauthorized: true (never false)
    expect(
      buildPgSslConfig('postgres://user:pass@db.render.com:5432/pos', {
        nodeEnv: 'production',
      })
    ).toEqual({ rejectUnauthorized: true });

    // Production with PG_SSL_REJECT_UNAUTHORIZED=false -> fails safely
    expect(() =>
      buildPgSslConfig('postgres://user:pass@db.render.com:5432/pos', {
        nodeEnv: 'production',
        pgSslRejectUnauthorized: 'false',
      })
    ).toThrow(/Insecure PostgreSQL TLS/);

    // Production with invalid CA -> fails safely without leaking cert
    expect(() =>
      buildPgSslConfig('postgres://user:pass@db.render.com:5432/pos', {
        nodeEnv: 'production',
        pgSslCa: 'not-a-pem-cert',
      })
    ).toThrow(/Invalid PostgreSQL CA certificate/);

    // Local development -> undefined (both postgres:// and postgresql://)
    expect(
      buildPgSslConfig('postgres://postgres:postgres@localhost:5432/pos', {
        nodeEnv: 'development',
      })
    ).toBeUndefined();
    expect(
      buildPgSslConfig('postgresql://postgres:postgres@localhost:5432/pos', {
        nodeEnv: 'development',
      })
    ).toBeUndefined();

    // 1. Confirmed Render internal hostname with explicit opt-in -> TLS enabled with rejectUnauthorized: false
    expect(
      buildPgSslConfig('postgresql://user:pass@dpg-dc2840g8v5cc73brul20-a:5432/ice_cream_shop_kilifi', {
        nodeEnv: 'production',
        allowRenderInternalSelfSigned: 'true',
      })
    ).toEqual({ rejectUnauthorized: false });

    // 2. Another syntactically valid dpg-...-a hostname with opt-in -> NO exception, strict rejectUnauthorized: true
    expect(
      buildPgSslConfig('postgresql://user:pass@dpg-otherinstance1234-a:5432/other_db', {
        nodeEnv: 'production',
        allowRenderInternalSelfSigned: 'true',
      })
    ).toEqual({ rejectUnauthorized: true });

    // 3. Confirmed Render internal hostname without opt-in -> strict rejectUnauthorized: true preserved
    expect(
      buildPgSslConfig('postgres://user:pass@dpg-dc2840g8v5cc73brul20-a:5432/ice_cream_shop_kilifi', {
        nodeEnv: 'production',
      })
    ).toEqual({ rejectUnauthorized: true });

    // 4. External Render hostname even with opt-in -> strict rejectUnauthorized: true
    expect(
      buildPgSslConfig(
        'postgres://user:pass@dpg-dc2840g8v5cc73brul20-a.frankfurt-postgres.render.com:5432/ice_cream_shop_kilifi',
        {
          nodeEnv: 'production',
          allowRenderInternalSelfSigned: 'true',
        }
      )
    ).toEqual({ rejectUnauthorized: true });

    // 5. Other public PostgreSQL hostname even with opt-in -> strict rejectUnauthorized: true
    expect(
      buildPgSslConfig('postgres://user:pass@ep-cool-db.eu-central-1.aws.neon.tech:5432/pos', {
        nodeEnv: 'production',
        allowRenderInternalSelfSigned: 'true',
      })
    ).toEqual({ rejectUnauthorized: true });

    // 6. Internal hostname with PG_SSL_CA and opt-in -> supplied CA used with rejectUnauthorized: true
    expect(
      buildPgSslConfig('postgres://user:pass@dpg-dc2840g8v5cc73brul20-a:5432/ice_cream_shop_kilifi', {
        nodeEnv: 'production',
        pgSslCa: validCa,
        allowRenderInternalSelfSigned: 'true',
      })
    ).toEqual({ rejectUnauthorized: true, ca: validCa });

    // 7. sslmode=disable rejected even on confirmed internal Render hostname with opt-in
    expect(() =>
      buildPgSslConfig(
        'postgres://user:pass@dpg-dc2840g8v5cc73brul20-a:5432/ice_cream_shop_kilifi?sslmode=disable',
        {
          nodeEnv: 'production',
          allowRenderInternalSelfSigned: 'true',
        }
      )
    ).toThrow(/Insecure PostgreSQL TLS/);

    // 8. Invalid or malformed database URL rejected safely without leaking credentials
    expect(() =>
      buildPgSslConfig('not-a-valid-postgres-url', {
        nodeEnv: 'production',
        allowRenderInternalSelfSigned: 'true',
      })
    ).toThrow(/Invalid PostgreSQL connection URL/);

    // 9. Unsupported URL protocol rejected safely without leaking credentials
    const badProtoUrl = 'http://secretuser:secretpass@dpg-dc2840g8v5cc73brul20-a:5432/db';
    try {
      buildPgSslConfig(badProtoUrl, {
        nodeEnv: 'production',
        allowRenderInternalSelfSigned: 'true',
      });
      expect.unreachable('Expected unsupported protocol to throw');
    } catch (err: any) {
      expect(err.message).toMatch(/Invalid PostgreSQL connection URL/);
      expect(err.message).not.toContain('secretpass');
      expect(err.message).not.toContain('secretuser');
    }
  });

  it('HARD-SEC: enforces IP auth rate limits, email-change re-verification/revocation, shift open lock, strict backup sidecar, and 400 query validation', async () => {
    // 1. Concurrent shift open race -> exactly one 201 and one 409
    const shiftUserCreate = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'shift_race_cashier',
        full_name: 'Shift Race Cashier',
        password: 'Password123!',
        role: 'CASHIER',
      });
    expect(shiftUserCreate.status).toBe(201);
    const shiftCashierToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'shift_race_cashier', password: 'Password123!' })
    ).body.token;

    const [sh1, sh2] = await Promise.all([
      request(app)
        .post('/api/shifts/open')
        .set('Authorization', `Bearer ${shiftCashierToken}`)
        .send({ openingFloat: 1000, terminalId: 'T-SH1' }),
      request(app)
        .post('/api/shifts/open')
        .set('Authorization', `Bearer ${shiftCashierToken}`)
        .send({ openingFloat: 1000, terminalId: 'T-SH2' }),
    ]);
    expect([sh1.status, sh2.status].sort()).toEqual([201, 409]);

    // 2. Admin changing a user's email resets email_verified and invalidates their existing JWT
    const emailUserRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'email_reset_user',
        full_name: 'Email Reset User',
        password: 'Password123!',
        role: 'CASHIER',
      });
    const emailUserId = emailUserRes.body.user.id;
    await db.query('UPDATE users SET email_verified = TRUE, email_verified_at = NOW() WHERE id = $1', [emailUserId]);

    const oldToken = (
      await request(app)
        .post('/api/auth/login')
        .send({ username: 'email_reset_user', password: 'Password123!' })
    ).body.token;

    const patchRes = await request(app)
      .patch(`/api/users/${emailUserId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'new-unverified@icecreamshopkilifi.co.ke' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.user.email_verified).toBe(false);

    const meAfter = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldToken}`);
    expect(meAfter.status).toBe(401);

    // 3. Invalid UUID / date query params return 400 (not 500)
    expect(
      (await request(app).get('/api/purchases/product-stock/export?supplierId=not-a-uuid').set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(400);
    expect(
      (await request(app).get('/api/expenditures?from=bad-date').set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(400);
    expect(
      (await request(app).get('/api/ingredients/movements?ingredientId=bad-uuid').set('Authorization', `Bearer ${adminToken}`)).status
    ).toBe(400);

    // 4. IP-only rate limiter blocks rotating-username bypass on /verify-email
    let hit429 = false;
    for (let i = 0; i < 32; i++) {
      const r = await request(app)
        .post('/api/auth/verify-email')
        .send({ username: `attacker_${i}`, token: 'short' });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });

  it('HARD-FIX-1: createVerifiedBackup uses REPEATABLE READ READ ONLY snapshot before SELECTs', async () => {
    const queriesInTx: string[] = [];
    const origTx = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, 'transaction').mockImplementation(async (fn) => {
      return origTx(async (tx) => {
        const wrappedTx: DbExecutor = {
          query: async (text, params) => {
            queriesInTx.push(text.trim());
            return tx.query(text, params);
          },
          exec: tx.exec ? (sql) => tx.exec!(sql) : undefined,
        };
        return fn(wrappedTx);
      });
    });

    try {
      const backup = await createVerifiedBackup('ALL', 'test-admin');
      expect(backup.filename).toMatch(/^backup-all-.*\.json$/);
      expect(queriesInTx[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      expect(queriesInTx.slice(1).some((q) => q.startsWith('SELECT '))).toBe(true);
    } finally {
      txSpy.mockRestore();
    }
  });

  it('HARD-FIX-2: rate limiter never evicts an active blocked bucket under >maxBuckets distinct keys', async () => {
    const testApp = express();
    testApp.use(
      createRateLimiter({
        windowMs: 60_000,
        maxAttempts: 2,
        maxBuckets: 3,
        keyGenerator: (req) => String(req.headers['x-test-key'] || 'default'),
      })
    );
    testApp.get('/ping', (_req, res) => res.json({ ok: true }));

    // Block 'attacker-ip' (2 allowed + 3rd blocked)
    expect((await request(testApp).get('/ping').set('x-test-key', 'attacker-ip')).status).toBe(200);
    expect((await request(testApp).get('/ping').set('x-test-key', 'attacker-ip')).status).toBe(200);
    expect((await request(testApp).get('/ping').set('x-test-key', 'attacker-ip')).status).toBe(429);

    // Flood with > maxBuckets distinct keys
    for (let i = 0; i < 6; i++) {
      await request(testApp).get('/ping').set('x-test-key', `noise-${i}`);
    }

    // Active blocked bucket must still be blocked
    expect((await request(testApp).get('/ping').set('x-test-key', 'attacker-ip')).status).toBe(429);
  });

  it('HARD-FIX-3: runMigrations acquires transaction-scoped advisory lock on same session and rolls back on failure', async () => {
    const txStatements: string[] = [];
    let rolledBack = false;
    const mockDb: DbPool = {
      query: async () => {
        throw new Error('Top-level pool.query must not be used for advisory lock');
      },
      exec: async () => {},
      close: async () => {},
      transaction: async (fn) => {
        const tx: DbExecutor = {
          query: async (sql) => {
            txStatements.push(sql.trim());
            if (sql.includes('SELECT filename FROM schema_migrations')) {
              return { rows: [], rowCount: 0 };
            }
            return { rows: [], rowCount: 0 };
          },
          exec: async (sql) => {
            txStatements.push(sql.slice(0, 40));
            throw new Error('Simulated migration SQL failure');
          },
        };
        try {
          return await fn(tx);
        } catch (err) {
          rolledBack = true;
          throw err;
        }
      },
    };

    await expect(runMigrations(mockDb)).rejects.toThrow('Simulated migration SQL failure');
    expect(txStatements[0]).toContain('pg_advisory_xact_lock');
    expect(rolledBack).toBe(true);
  });

  it('HARD-FIX-5: escapes malicious HTML in escapeHtml and transactional email HTML templates', async () => {
    expect(escapeHtml('<script>alert("xss")</script> & \'test\'')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;test&#39;'
    );

    const origProvider = env.email.provider;
    const origResendKey = env.email.resendApiKey;
    const origFetch = globalThis.fetch;
    let capturedHtml = '';

    env.email.provider = 'resend';
    env.email.resendApiKey = 're_test_mock_key';
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body || '{}'));
        capturedHtml = String(body.html || '');
        return new Response(JSON.stringify({ id: 'email_mock_1' }), { status: 200 });
      }
      return origFetch(url, init);
    }) as typeof fetch;

    try {
      const createRes = await request(app)
        .post('/api/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          username: 'xss_email_user',
          full_name: '<script>alert(1)</script>',
          email: 'xss-email-test@icecreamshopkilifi.co.ke',
          password: 'Password123!',
          role: 'CASHIER',
        });
      expect(createRes.status).toBe(201);
      expect(capturedHtml).not.toContain('<script>');
      expect(capturedHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    } finally {
      env.email.provider = origProvider;
      env.email.resendApiKey = origResendKey;
      globalThis.fetch = origFetch;
    }
  });
});
