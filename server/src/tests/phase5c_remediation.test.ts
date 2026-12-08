import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { DbPool, getDb, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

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

describe('Phase 5C Remediation: Fail-Closed Auth, Snapshot Device Validation & Verifier Safety', () => {
  let tmpDir: string;
  let centralDb: DbPool;
  let termDb: DbPool;
  let centralApp: ReturnType<typeof createApp>;
  let termApp: ReturnType<typeof createApp>;
  let centralAdminToken: string;
  let activeDevId: string;
  let activeDevTok: string;
  let revokedDevId: string;
  let origFetch: typeof fetch;

  async function withDb<T>(db: DbPool, hybrid: boolean, fn: () => Promise<T>): Promise<T> {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-p5c-rem-'));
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

    const regA = await request(centralApp)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${centralAdminToken}`)
      .send({ deviceName: 'Rem Active Dev', terminalCode: 'REM-A' });
    expect(regA.status).toBe(201);
    activeDevId = regA.body.deviceId;
    activeDevTok = regA.body.deviceToken;

    const regR = await request(centralApp)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${centralAdminToken}`)
      .send({ deviceName: 'Rem Revoked Dev', terminalCode: 'REM-R' });
    expect(regR.status).toBe(201);
    revokedDevId = regR.body.deviceId;

    const revRes = await request(centralApp)
      .post(`/api/sync/devices/${revokedDevId}/revoke`)
      .set('Authorization', `Bearer ${centralAdminToken}`)
      .send({});
    expect(revRes.status).toBe(200);

    process.env.HYBRID_LOCAL_MODE = 'true';
    process.env.USE_EMBEDDED_PG = 'false';
    process.env.USE_EMBEDDED_SQLITE = 'true';
    termDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'term.sqlite'));
    setDb(termDb);
    await seedDatabase(termDb);
    termApp = createApp();

    globalThis.fetch = makeSupertestFetch(centralApp, centralDb);
    const enrTerm = await withDb(termDb, true, () =>
      request(termApp).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'http://127.0.0.1:4099',
        username: 'admin',
        password: env.seedAdminPassword,
        deviceName: 'Rem Term',
        terminalCode: 'REM-T',
      })
    );
    expect(enrTerm.status).toBe(201);
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = origFetch;
    await termDb?.close();
    await centralDb?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Fix 1: rejects 400, 401, 403, 404, 429, and 418 from Central without local password fallback', async () => {
    for (const status of [400, 401, 403, 404, 429, 418]) {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: `Central status ${status}` }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch;

      // Even with the valid local password, non-200 Central status must NEVER fall back to local SQLite
      const res = await withDb(termDb, true, () =>
        request(termApp).post('/api/auth/login').send({
          username: 'admin',
          password: env.seedAdminPassword,
        })
      );
      expect(res.status).toBe(status);
      expect(res.body.centralRejected).toBe(true);
    }
  });

  it('Fix 2: GET /api/sync/snapshot enforces UUID format and revocation even with Admin JWT', async () => {
    const malformed = await withDb(centralDb, false, () =>
      request(centralApp)
        .get('/api/sync/snapshot')
        .set('x-device-id', 'not-a-uuid')
        .set('x-device-token', activeDevTok)
    );
    expect(malformed.status).toBe(403);

    const unknown = await withDb(centralDb, false, () =>
      request(centralApp)
        .get('/api/sync/snapshot')
        .set('x-device-id', '00000000-0000-4000-8000-000000000099')
        .set('x-device-token', activeDevTok)
    );
    expect(unknown.status).toBe(403);

    const revoked = await withDb(centralDb, false, () =>
      request(centralApp)
        .get('/api/sync/snapshot')
        .set('x-device-id', revokedDevId)
        .set('x-device-token', activeDevTok)
    );
    expect(revoked.status).toBe(403);

    const active = await withDb(centralDb, false, () =>
      request(centralApp)
        .get('/api/sync/snapshot')
        .set('x-device-id', activeDevId)
        .set('x-device-token', activeDevTok)
    );
    expect(active.status).toBe(200);

    // Valid Admin JWT + malformed device header -> 403
    const adminMalformed = await withDb(centralDb, false, () =>
      request(centralApp)
        .get('/api/sync/snapshot')
        .set('Authorization', `Bearer ${centralAdminToken}`)
        .set('x-device-id', 'not-a-uuid')
    );
    expect(adminMalformed.status).toBe(403);

    // Valid Admin JWT + revoked device header -> 403
    const adminRevoked = await withDb(centralDb, false, () =>
      request(centralApp)
        .get('/api/sync/snapshot')
        .set('Authorization', `Bearer ${centralAdminToken}`)
        .set('x-device-id', revokedDevId)
    );
    expect(adminRevoked.status).toBe(403);
  });

  it('Fix 3: handles malformed JSON, missing fields, invalid alg, invalid binding, and invalid hash format safely with 401', async () => {
    const origRow = await termDb.query<{ id: string; offline_verifier_hash: string }>(
      'SELECT id, offline_verifier_hash FROM device_offline_enrollments LIMIT 1'
    );
    const enrollId = origRow.rows[0].id;
    const savedVerifier = origRow.rows[0].offline_verifier_hash;

    const badVerifiers = [
      '{corrupt-json',
      JSON.stringify({ alg: 'pghash+hmac-v1' }),
      JSON.stringify({ alg: 'plaintext', hash: `${'a'.repeat(32)}:${'b'.repeat(128)}`, binding: 'c'.repeat(64) }),
      JSON.stringify({ alg: 'pghash+hmac-v1', hash: `${'a'.repeat(32)}:${'b'.repeat(128)}`, binding: '0'.repeat(64) }),
      JSON.stringify({ alg: 'pghash+hmac-v1', hash: 'not-scrypt-format', binding: 'c'.repeat(64) }),
    ];

    try {
      for (const bad of badVerifiers) {
        await termDb.query('UPDATE device_offline_enrollments SET offline_verifier_hash = $1 WHERE id = $2', [
          bad,
          enrollId,
        ]);
        const res = await withDb(termDb, true, () =>
          request(termApp).post('/api/hybrid/offline-login').send({
            username: 'admin',
            password: env.seedAdminPassword,
          })
        );
        expect(res.status).toBe(401);
        expect(JSON.stringify(res.body)).not.toContain('SyntaxError');
        expect(JSON.stringify(res.body)).not.toContain('corrupt-json');

        // Verifier must remain unmutated (not silently regenerated)
        const checkRow = await termDb.query<{ offline_verifier_hash: string }>(
          'SELECT offline_verifier_hash FROM device_offline_enrollments WHERE id = $1',
          [enrollId]
        );
        expect(checkRow.rows[0].offline_verifier_hash).toBe(bad);
      }
    } finally {
      await termDb.query('UPDATE device_offline_enrollments SET offline_verifier_hash = $1 WHERE id = $2', [
        savedVerifier,
        enrollId,
      ]);
    }
  });

  it('Part 3: GET /api/sync/snapshot uses REPEATABLE READ READ ONLY transaction on PostgreSQL/non-SQLite', async () => {
    const executedTxStatements: string[] = [];
    const origTransaction = centralDb.transaction.bind(centralDb);
    centralDb.transaction = (async (fn: any) =>
      origTransaction(async (tx: any) => {
        const wrappedTx = {
          ...tx,
          query: (sql: string, params?: any[]) => {
            executedTxStatements.push(sql);
            return tx.query(sql, params);
          },
        };
        return fn(wrappedTx);
      })) as typeof centralDb.transaction;

    try {
      const res = await withDb(centralDb, false, () =>
        request(centralApp)
          .get('/api/sync/snapshot')
          .set('x-device-id', activeDevId)
          .set('x-device-token', activeDevTok)
      );
      expect(res.status).toBe(200);
      expect(executedTxStatements[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      expect(Array.isArray(res.body.enrolledUsers)).toBe(true);
      expect(Array.isArray(res.body.deactivatedUserIds)).toBe(true);
    } finally {
      centralDb.transaction = origTransaction;
    }
  });

  it('Unenrolled hybrid terminal uses env.remoteServerUrl for Central-first login and upserts user locally', async () => {
    const savedRemoteUrl = env.remoteServerUrl;
    const origTermDeviceConfig = await termDb.query<{ value: any }>(
      `SELECT value FROM sync_state WHERE key = 'device_config'`
    );
    await termDb.query(`DELETE FROM sync_state WHERE key = 'device_config'`);
    const savedUsers = await termDb.query(`SELECT * FROM users WHERE username = 'admin'`);
    await termDb.query(`DELETE FROM users WHERE username = 'admin'`);

    env.remoteServerUrl = 'http://central.example.test';
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          token: 'central-jwt',
          user: {
            id: savedUsers.rows[0].id,
            username: 'admin',
            full_name: 'Central Admin',
            email: null,
            email_verified: false,
            role: 'ADMIN',
            is_active: true,
            can_manage_products: true,
            can_manage_inventory: true,
            can_authorize_discounts: true,
            can_manage_recipes: true,
            can_manage_suppliers_purchases: true,
            can_manage_shifts: true,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    try {
      const res = await withDb(termDb, true, () =>
        request(termApp).post('/api/auth/login').send({
          username: 'admin',
          password: env.seedAdminPassword,
        })
      );
      expect(res.status).toBe(200);
      expect(res.body.authMode).toBe('ONLINE');
      expect(res.body.user?.id).toBe(savedUsers.rows[0].id);

      const localCheck = await termDb.query<{ id: string }>(
        'SELECT id FROM users WHERE username = $1',
        ['admin']
      );
      expect(localCheck.rows[0]?.id).toBe(savedUsers.rows[0].id);
    } finally {
      env.remoteServerUrl = savedRemoteUrl;
      if (origTermDeviceConfig.rows[0]?.value) {
        await termDb.query(
          `INSERT INTO sync_state (key, value, updated_at) VALUES ('device_config', $1::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [JSON.stringify(origTermDeviceConfig.rows[0].value)]
        );
      }
    }
  });
});
