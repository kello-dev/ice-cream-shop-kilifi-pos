import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { DbPool, getDb, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { runHybridSync, applySnapshotToLocalDb } from '../services/hybridSyncService.js';

function makeSupertestFetch(centralApp: ReturnType<typeof createApp>, centralDb: DbPool): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const prevDb = getDb();
    const prevHybrid = process.env.HYBRID_LOCAL_MODE;
    process.env.HYBRID_LOCAL_MODE = 'false';
    setDb(centralDb);
    try {
      const parsedUrl = new URL(typeof input === 'string' ? input : input.toString());
      const reqPath = parsedUrl.pathname + parsedUrl.search;
      const method = (init?.method || 'GET').toUpperCase();
      const headers = (init?.headers || {}) as Record<string, string>;
      let testReq = (request(centralApp) as any)[method.toLowerCase()](reqPath);
      for (const [k, v] of Object.entries(headers)) testReq = testReq.set(k, v);
      if (init?.body) testReq = testReq.send(JSON.parse(String(init.body)));
      const res = await testReq;
      return new Response(JSON.stringify(res.body), {
        status: res.status,
        headers: { 'Content-Type': 'application/json' },
      });
    } finally {
      setDb(prevDb);
      process.env.HYBRID_LOCAL_MODE = prevHybrid;
    }
  }) as typeof fetch;
}

describe('Phase 5C: Unified Central Staff Identity & Login Architecture', () => {
  let tmpDir: string;
  let centralDb: DbPool;
  let termADb: DbPool;
  let termBDb: DbPool;
  let centralApp: ReturnType<typeof createApp>;
  let termAApp: ReturnType<typeof createApp>;
  let termBApp: ReturnType<typeof createApp>;
  let centralAdminToken: string;
  let staffUserId: string;
  let devAId: string;
  let devBId: string;
  let origFetch: typeof fetch;

  async function withTerm<T>(db: DbPool, hybrid: boolean, fn: () => Promise<T>): Promise<T> {
    const prevDb = getDb();
    const prevHybrid = process.env.HYBRID_LOCAL_MODE;
    process.env.HYBRID_LOCAL_MODE = hybrid ? 'true' : 'false';
    setDb(db);
    try {
      return await fn();
    } finally {
      setDb(prevDb);
      process.env.HYBRID_LOCAL_MODE = prevHybrid;
    }
  }

  beforeAll(async () => {
    origFetch = globalThis.fetch;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-unified-id-'));
    process.env.HYBRID_LOCAL_MODE = 'false';
    process.env.USE_EMBEDDED_PG = 'true';
    process.env.USE_EMBEDDED_SQLITE = 'false';

    centralDb = await createEmbeddedPglitePool(path.join(tmpDir, 'central-pg'));
    setDb(centralDb);
    await seedDatabase(centralDb);
    centralApp = createApp();

    const adminLogin = await request(centralApp).post('/api/auth/login').send({
      username: 'admin',
      password: env.seedAdminPassword,
    });
    expect(adminLogin.status).toBe(200);
    centralAdminToken = adminLogin.body.token;

    const staffRes = await request(centralApp)
      .post('/api/users')
      .set('Authorization', `Bearer ${centralAdminToken}`)
      .send({
        username: 'shared_staff',
        full_name: 'Shared Staff',
        email: 'shared_staff@local.test',
        password: 'SharedStaff@2026!',
        role: 'CASHIER',
      });
    expect(staffRes.status).toBe(201);
    staffUserId = staffRes.body.user.id;

    // Initialize Terminal A and Terminal B SQLite DBs
    process.env.HYBRID_LOCAL_MODE = 'true';
    process.env.USE_EMBEDDED_PG = 'false';
    process.env.USE_EMBEDDED_SQLITE = 'true';
    termADb = await createEmbeddedSqlitePool(path.join(tmpDir, 'term-a.sqlite'));
    setDb(termADb);
    await seedDatabase(termADb);
    termAApp = createApp();

    termBDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'term-b.sqlite'));
    setDb(termBDb);
    await seedDatabase(termBDb);
    termBApp = createApp();

    // Enroll Terminal A and Terminal B against Central using supertest fetch
    globalThis.fetch = makeSupertestFetch(centralApp, centralDb);

    const enrA = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://127.0.0.1:4099',
        username: 'admin',
        password: env.seedAdminPassword,
        deviceName: 'Terminal A',
        terminalCode: 'UID-A',
      })
    );
    expect(enrA.status).toBe(201);
    devAId = enrA.body.deviceId;

    const enrB = await withTerm(termBDb, true, () =>
      request(termBApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://127.0.0.1:4099',
        username: 'admin',
        password: env.seedAdminPassword,
        deviceName: 'Terminal B',
        terminalCode: 'UID-B',
      })
    );
    expect(enrB.status).toBe(201);
    devBId = enrB.body.deviceId;
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = origFetch;
    await termADb?.close();
    await termBDb?.close();
    await centralDb?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1 & 7. same staff identity works on web and both desktop terminals online with identical UUID and no duplicates', async () => {
    globalThis.fetch = makeSupertestFetch(centralApp, centralDb);

    const webLogin = await withTerm(centralDb, false, () =>
      request(centralApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'SharedStaff@2026!',
      })
    );
    expect(webLogin.status).toBe(200);
    expect(webLogin.body.user.id).toBe(staffUserId);

    const deskALogin = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'SharedStaff@2026!',
        terminalId: 'UID-A',
      })
    );
    expect(deskALogin.status).toBe(200);
    expect(deskALogin.body.authMode).toBe('ONLINE');
    expect(deskALogin.body.offlineAuth).toBe(false);
    expect(deskALogin.body.user.id).toBe(staffUserId);

    const deskBLogin = await withTerm(termBDb, true, () =>
      request(termBApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'SharedStaff@2026!',
        terminalId: 'UID-B',
      })
    );
    expect(deskBLogin.status).toBe(200);
    expect(deskBLogin.body.user.id).toBe(staffUserId);

    const countA = await termADb.query<{ c: number }>('SELECT COUNT(*) AS c FROM users WHERE username = $1', ['shared_staff']);
    const countB = await termBDb.query<{ c: number }>('SELECT COUNT(*) AS c FROM users WHERE username = $1', ['shared_staff']);
    expect(Number(countA.rows[0].c)).toBe(1);
    expect(Number(countB.rows[0].c)).toBe(1);
  });

  it('2. incorrect online credentials are rejected with 401 without local fallback', async () => {
    globalThis.fetch = makeSupertestFetch(centralApp, centralDb);
    const badOnline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'WrongPassword!123',
      })
    );
    expect(badOnline.status).toBe(401);
    expect(badOnline.body.centralRejected).toBe(true);
  });

  it('3 & 4. offline login works with synchronized verifier and rejects incorrect offline credentials', async () => {
    const okOffline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'shared_staff',
        password: 'SharedStaff@2026!',
      })
    );
    expect(okOffline.status).toBe(200);
    expect(okOffline.body.offlineMode).toBe(true);
    expect(okOffline.body.user.id).toBe(staffUserId);

    const badOffline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'shared_staff',
        password: 'WrongOfflinePassword!',
      })
    );
    expect(badOffline.status).toBe(401);
  });

  it('Central 5xx returns CENTRAL_SERVER_ERROR and network timeout returns CENTRAL_UNREACHABLE', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'DB down' }), { status: 500 })) as typeof fetch;
    const res5xx = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'SharedStaff@2026!',
      })
    );
    expect(res5xx.status).toBe(503);
    expect(res5xx.body.code).toBe('CENTRAL_SERVER_ERROR');

    globalThis.fetch = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as typeof fetch;
    const resNet = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'SharedStaff@2026!',
      })
    );
    expect(resNet.status).toBe(503);
    expect(resNet.body.code).toBe('CENTRAL_UNREACHABLE');
  });

  it('5. Central password change immediately rejects old password online and invalidates old local verifier after sync', async () => {
    globalThis.fetch = makeSupertestFetch(centralApp, centralDb);

    // Admin changes shared_staff password on Central
    const updRes = await withTerm(centralDb, false, () =>
      request(centralApp)
        .patch(`/api/users/${staffUserId}`)
        .set('Authorization', `Bearer ${centralAdminToken}`)
        .send({ password: 'NewSharedStaff@2026!' })
    );
    expect(updRes.status).toBe(200);

    // Online login with old password on Desktop A immediately fails (401, no stale fallback)
    const oldOnline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'SharedStaff@2026!',
      })
    );
    expect(oldOnline.status).toBe(401);
    expect(oldOnline.body.centralRejected).toBe(true);

    // Sync Terminal A so new verifier propagates
    const syncA = await withTerm(termADb, true, () => runHybridSync(globalThis.fetch));
    expect(syncA.status).toBe('OK');
    expect(syncA.pulled).toBe(true);

    // Old password now fails offline too, and new password fails closed offline until an online login provisions a fresh terminal-local verifier
    const oldOffline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'shared_staff',
        password: 'SharedStaff@2026!',
      })
    );
    expect(oldOffline.status).toBe(401);

    const beforeOnlineOffline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'shared_staff',
        password: 'NewSharedStaff@2026!',
      })
    );
    expect(beforeOnlineOffline.status).toBe(401);

    // Online login with new password provisions fresh terminal-local scrypt verifier
    const newOnline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'NewSharedStaff@2026!',
      })
    );
    expect(newOnline.status).toBe(200);

    // New password now works offline
    const newOffline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'shared_staff',
        password: 'NewSharedStaff@2026!',
      })
    );
    expect(newOffline.status).toBe(200);
    expect(newOffline.body.user.id).toBe(staffUserId);
  });

  it('6. Central role change & deactivation propagate on sync without deleting history or local-only accounts', async () => {
    globalThis.fetch = makeSupertestFetch(centralApp, centralDb);

    // Create a local-only account on Terminal A to verify applySnapshotToLocalDb preserves it
    const localOnlyId = uuidv4();
    await termADb.query(
      `INSERT INTO users (id, username, full_name, password_hash, role, is_active)
       VALUES ($1, 'local_only_tech', 'Local Tech', 'salt:hash', 'CASHIER', TRUE)`,
      [localOnlyId]
    );

    // Role change: CASHIER -> MANAGER on Central
    const roleRes = await withTerm(centralDb, false, () =>
      request(centralApp)
        .patch(`/api/users/${staffUserId}`)
        .set('Authorization', `Bearer ${centralAdminToken}`)
        .send({ role: 'MANAGER' })
    );
    expect(roleRes.status).toBe(200);

    await withTerm(termADb, true, () => runHybridSync(globalThis.fetch));

    // Role change bumps token_version, requiring online login before offline role elevation takes effect
    const roleOnline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/auth/login').send({
        username: 'shared_staff',
        password: 'NewSharedStaff@2026!',
      })
    );
    expect(roleOnline.status).toBe(200);
    expect(roleOnline.body.user.role).toBe('MANAGER');

    const mgrOffline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'shared_staff',
        password: 'NewSharedStaff@2026!',
      })
    );
    expect(mgrOffline.status).toBe(200);
    expect(mgrOffline.body.user.role).toBe('MANAGER');

    // Deactivate shared_staff on Central
    const deactRes = await withTerm(centralDb, false, () =>
      request(centralApp)
        .patch(`/api/users/${staffUserId}`)
        .set('Authorization', `Bearer ${centralAdminToken}`)
        .send({ is_active: false })
    );
    expect(deactRes.status).toBe(200);

    await withTerm(termADb, true, () => runHybridSync(globalThis.fetch));

    const deactOffline = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'shared_staff',
        password: 'NewSharedStaff@2026!',
      })
    );
    expect(deactOffline.status).toBe(401);

    // User row preserved (not deleted) with is_active = false, and local-only account untouched
    const staffRow = await termADb.query<{ is_active: boolean }>('SELECT is_active FROM users WHERE id = $1', [staffUserId]);
    expect(staffRow.rows.length).toBe(1);
    expect(Boolean(staffRow.rows[0].is_active)).toBe(false);

    const localOnlyRow = await termADb.query<{ is_active: boolean }>('SELECT is_active FROM users WHERE id = $1', [localOnlyId]);
    expect(Boolean(localOnlyRow.rows[0].is_active)).toBe(true);
  });

  it('device-to-device credential isolation, expired enrollment, repeated sync, and device revocation', async () => {
    globalThis.fetch = makeSupertestFetch(centralApp, centralDb);

    // Terminal B's offline verifier is bound to Terminal B's deviceId; using it on Terminal A fails HMAC binding
    const bEnrollRow = await termBDb.query<{ offline_verifier_hash: string }>(
      'SELECT offline_verifier_hash FROM device_offline_enrollments LIMIT 1'
    );
    await termADb.query(
      'UPDATE device_offline_enrollments SET offline_verifier_hash = $1 WHERE device_id = $2',
      [bEnrollRow.rows[0].offline_verifier_hash, devAId]
    );
    const crossBindFail = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'admin',
        password: env.seedAdminPassword,
      })
    );
    expect(crossBindFail.status).toBe(401);

    // Repeated sync restores Terminal A's own valid verifier
    const resyncA = await withTerm(termADb, true, () => runHybridSync(globalThis.fetch));
    expect(resyncA.status).toBe('OK');

    // Expired enrollment fails offline login
    await termADb.query(
      `UPDATE device_offline_enrollments SET expires_at = '2020-01-01T00:00:00.000Z' WHERE device_id = $1`,
      [devAId]
    );
    const expiredFail = await withTerm(termADb, true, () =>
      request(termAApp).post('/api/hybrid/offline-login').send({
        username: 'admin',
        password: env.seedAdminPassword,
      })
    );
    expect(expiredFail.status).toBe(401);

    // Revoke Terminal B on Central -> sync returns REVOKED -> offline login rejected
    const revB = await withTerm(centralDb, false, () =>
      request(centralApp)
        .post(`/api/sync/devices/${devBId}/revoke`)
        .set('Authorization', `Bearer ${centralAdminToken}`)
        .send({})
    );
    expect(revB.status).toBe(200);
    const syncBRev = await withTerm(termBDb, true, () => runHybridSync(globalThis.fetch));
    expect(syncBRev.status).toBe('REVOKED');

    const revOfflineB = await withTerm(termBDb, true, () =>
      request(termBApp).post('/api/hybrid/offline-login').send({
        username: 'admin',
        password: env.seedAdminPassword,
      })
    );
    expect(revOfflineB.status).toBe(403);
  });
});
