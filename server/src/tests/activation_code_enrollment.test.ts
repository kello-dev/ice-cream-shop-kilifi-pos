import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { runMigrations } from '../db/migrate.js';
import { DbExecutor, DbPool, QueryResult, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { hashActivationCode, normalizeActivationCode } from '../utils/activationCodes.js';

function createPglitePool(pg: PGlite): DbPool {
  const exec = (target: { query: PGlite['query']; exec: PGlite['exec'] }) => ({
    query: async <T = any>(text: string, params?: any[]): Promise<QueryResult<T>> => {
      const res = await target.query<T>(text, params);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
    exec: async (sql: string) => {
      await target.exec(sql);
    },
  });
  return {
    ...exec(pg),
    transaction: async <T>(fn: (client: DbExecutor) => Promise<T>) =>
      pg.transaction((tx) => fn(exec(tx as any))),
    close: async () => {
      await pg.close();
    },
  };
}

async function withDb<T>(db: DbPool, hybridLocal: boolean, fn: () => Promise<T>): Promise<T> {
  const prevHybrid = process.env.HYBRID_LOCAL_MODE;
  process.env.HYBRID_LOCAL_MODE = hybridLocal ? 'true' : 'false';
  setDb(db);
  try {
    return await fn();
  } finally {
    if (prevHybrid === undefined) delete process.env.HYBRID_LOCAL_MODE;
    else process.env.HYBRID_LOCAL_MODE = prevHybrid;
  }
}

describe('Phase A-D: Activation-Code Customer Self-Registration & Recovery', () => {
  let tmpDir: string;
  let centralDb: DbPool;
  let centralApp: ReturnType<typeof createApp>;
  let centralServer: http.Server;
  let centralBaseUrl: string;
  let adminToken: string;
  let cashierToken: string;
  let savedRecoveryKey: string | undefined;

  beforeAll(async () => {
    savedRecoveryKey = process.env.ACTIVATION_RECOVERY_KEY;
    process.env.ACTIVATION_RECOVERY_KEY = crypto.randomBytes(32).toString('hex');

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-act-test-'));
    const pg = new PGlite();
    centralDb = createPglitePool(pg);
    await withDb(centralDb, false, async () => {
      await runMigrations(centralDb);
      await seedDatabase(centralDb);
    });
    centralApp = createApp();
    centralServer = http.createServer((req, res) => {
      void withDb(
        centralDb,
        false,
        () =>
          new Promise<void>((resolve) => {
            res.once('finish', resolve);
            res.once('close', resolve);
            centralApp(req, res);
          })
      );
    });
    await new Promise<void>((resolve) => centralServer.listen(0, '127.0.0.1', resolve));
    const addr = centralServer.address() as AddressInfo;
    centralBaseUrl = `http://127.0.0.1:${addr.port}`;

    const adminLogin = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/auth/login').send({
        username: 'admin',
        password: env.seedAdminPassword,
      })
    );
    adminToken = adminLogin.body.token;

    const createCashier = await withDb(centralDb, false, () =>
      request(centralApp)
        .post('/api/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          username: 'act_cashier',
          full_name: 'Activation Cashier',
          password: 'CashierPass@2026!',
          role: 'CASHIER',
        })
    );
    expect(createCashier.status).toBe(201);

    const cashierLogin = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/auth/login').send({
        username: 'act_cashier',
        password: 'CashierPass@2026!',
      })
    );
    cashierToken = cashierLogin.body.token;
  }, 60_000);

  afterAll(async () => {
    if (savedRecoveryKey === undefined) delete process.env.ACTIVATION_RECOVERY_KEY;
    else process.env.ACTIVATION_RECOVERY_KEY = savedRecoveryKey;
    if (centralServer?.listening) {
      await new Promise<void>((resolve) => centralServer.close(() => resolve()));
    }
    await centralDb?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces ADMIN role, stores hash only, hides plaintext on list, and revokes unused codes', async () => {
    const unauth = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/sync/activation-codes').send({ deviceName: 'Counter X' })
    );
    expect(unauth.status).toBe(401);

    const forbidden = await withDb(centralDb, false, () =>
      request(centralApp)
        .post('/api/sync/activation-codes')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ deviceName: 'Counter X' })
    );
    expect(forbidden.status).toBe(403);

    const gen = await withDb(centralDb, false, () =>
      request(centralApp)
        .post('/api/sync/activation-codes')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ deviceName: 'Garden Kiosk', terminalCode: 'KIOSK-1', expiresInMinutes: 30 })
    );
    expect(gen.status).toBe(201);
    expect(gen.body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);

    const norm = normalizeActivationCode(gen.body.code)!;
    const expectedHash = hashActivationCode(norm);

    const dbRow = await centralDb.query<{ code_hash: string }>(
      'SELECT code_hash FROM pos_activation_codes WHERE id = $1',
      [gen.body.id]
    );
    expect(dbRow.rows[0].code_hash).toBe(expectedHash);

    const listRes = await withDb(centralDb, false, () =>
      request(centralApp).get('/api/sync/activation-codes').set('Authorization', `Bearer ${adminToken}`)
    );
    expect(listRes.status).toBe(200);
    const listed = listRes.body.codes.find((c: any) => c.id === gen.body.id);
    expect(listed).toBeTruthy();
    expect(listed.status).toBe('ACTIVE');
    expect(listed.code).toBeUndefined();
    expect(listed.code_hash).toBeUndefined();

    const revRes = await withDb(centralDb, false, () =>
      request(centralApp)
        .post(`/api/sync/activation-codes/${gen.body.id}/revoke`)
        .set('Authorization', `Bearer ${adminToken}`)
    );
    expect(revRes.status).toBe(200);

    const useRevoked = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/sync/devices/activate').send({
        activationCode: gen.body.code,
        deviceId: crypto.randomUUID(),
        activationRequestId: crypto.randomBytes(24).toString('hex'),
      })
    );
    expect(useRevoked.status).toBe(400);
    expect(useRevoked.body.code).toBe('ACTIVATION_CODE_REVOKED');
  });

  it('rejects expired codes, prevents concurrent/second-device reuse, and rate-limits brute force', async () => {
    const genExp = await withDb(centralDb, false, () =>
      request(centralApp)
        .post('/api/sync/activation-codes')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ deviceName: 'Expired Term', terminalCode: 'EXP-1', expiresInMinutes: 15 })
    );
    await centralDb.query(`UPDATE pos_activation_codes SET expires_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [
      genExp.body.id,
    ]);
    const expUse = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/sync/devices/activate').send({
        activationCode: genExp.body.code,
        deviceId: crypto.randomUUID(),
        activationRequestId: crypto.randomBytes(24).toString('hex'),
      })
    );
    expect(expUse.status).toBe(400);
    expect(expUse.body.code).toBe('ACTIVATION_CODE_EXPIRED');

    // Concurrent race protection
    const genRace = await withDb(centralDb, false, () =>
      request(centralApp)
        .post('/api/sync/activation-codes')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ deviceName: 'Race Term', terminalCode: 'RACE-1' })
    );
    const [r1, r2] = await withDb(centralDb, false, () =>
      Promise.all([
        request(centralApp).post('/api/sync/devices/activate').send({
          activationCode: genRace.body.code,
          deviceId: crypto.randomUUID(),
          activationRequestId: crypto.randomBytes(24).toString('hex'),
        }),
        request(centralApp).post('/api/sync/devices/activate').send({
          activationCode: genRace.body.code,
          deviceId: crypto.randomUUID(),
          activationRequestId: crypto.randomBytes(24).toString('hex'),
        }),
      ])
    );
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);

    // Rate-limit brute-force attempts on same code
    const bruteCode = 'AAAA-BBBB-CCCC-DDDD';
    let lastStatus = 0;
    for (let i = 0; i < 7; i++) {
      const br = await withDb(centralDb, false, () =>
        request(centralApp).post('/api/sync/devices/activate').send({
          activationCode: bruteCode,
          deviceId: crypto.randomUUID(),
          activationRequestId: crypto.randomBytes(24).toString('hex'),
        })
      );
      lastStatus = br.status;
    }
    expect(lastStatus).toBe(429);
  });

  it('supports idempotent same-device recovery across restarts without rotating tokens, blocks other devices', async () => {
    const gen = await withDb(centralDb, false, () =>
      request(centralApp)
        .post('/api/sync/activation-codes')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ deviceName: 'Recovery Counter', terminalCode: 'REC-1' })
    );
    const devId = crypto.randomUUID();
    const reqId = crypto.randomBytes(24).toString('hex');

    const first = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/sync/devices/activate').send({
        activationCode: gen.body.code,
        deviceId: devId,
        activationRequestId: reqId,
      })
    );
    expect(first.status).toBe(201);
    expect(first.body.recovered).toBe(false);

    // Same device + same requestId recovers exact same token without rotation
    const retry = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/sync/devices/activate').send({
        activationCode: gen.body.code,
        deviceId: devId,
        activationRequestId: reqId,
      })
    );
    expect(retry.status).toBe(200);
    expect(retry.body.recovered).toBe(true);
    expect(retry.body.deviceToken).toBe(first.body.deviceToken);

    // Different device or different requestId cannot recover
    const otherDev = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/sync/devices/activate').send({
        activationCode: gen.body.code,
        deviceId: crypto.randomUUID(),
        activationRequestId: reqId,
      })
    );
    expect(otherDev.status).toBe(409);

    const otherReq = await withDb(centralDb, false, () =>
      request(centralApp).post('/api/sync/devices/activate').send({
        activationCode: gen.body.code,
        deviceId: devId,
        activationRequestId: crypto.randomBytes(24).toString('hex'),
      })
    );
    expect(otherReq.status).toBe(409);
  });

  it('completes SQLite desktop activation E2E: offline fail-closed, activation, snapshot sync, Central-first & offline login, and duplicate block', async () => {
    const termDbPath = path.join(tmpDir, 'term-sqlite.db');
    const termDb = await createEmbeddedSqlitePool(termDbPath);
    const termDeviceId = crypto.randomUUID();
    const termApp = createApp();

    const prevDevId = process.env.DEVICE_ID;
    const prevRemote = env.remoteServerUrl;
    const origFetch = globalThis.fetch;
    process.env.DEVICE_ID = termDeviceId;
    env.remoteServerUrl = centralBaseUrl;

    // Preserve termDb activePool across in-process HTTP calls to centralServer
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      try {
        return await origFetch(input, init);
      } finally {
        setDb(termDb);
        process.env.HYBRID_LOCAL_MODE = 'true';
      }
    }) as typeof fetch;

    try {
      await withDb(termDb, true, async () => {
        await runMigrations(termDb);
      });

      // Unenrolled status
      const stBefore = await withDb(termDb, true, () => request(termApp).get('/api/hybrid/status'));
      expect(stBefore.status).toBe(200);
      expect(stBefore.body.enrolled).toBe(false);
      expect(stBefore.body.dbEngine).toBe('sqlite');

      // Central unreachable fails safely without creating local enrollment
      env.remoteServerUrl = 'http://127.0.0.1:1';
      const unreachRes = await withDb(termDb, true, () =>
        request(termApp).post('/api/hybrid/activate').send({
          activationCode: '1234-5678-9ABC-DEFG',
        })
      );
      expect(unreachRes.status).toBe(503);
      expect(unreachRes.body.code).toBe('CENTRAL_UNREACHABLE');
      env.remoteServerUrl = centralBaseUrl;

      // Admin generates activation code
      const gen = await withDb(centralDb, false, () =>
        request(centralApp)
          .post('/api/sync/activation-codes')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ deviceName: 'Customer SQLite Terminal', terminalCode: 'CUST-1' })
      );
      expect(gen.status).toBe(201);

      // Activate SQLite terminal
      const actRes = await withDb(termDb, true, () =>
        request(termApp).post('/api/hybrid/activate').send({
          activationCode: gen.body.code,
        })
      );
      expect(actRes.status).toBe(201);
      expect(actRes.body.success).toBe(true);
      expect(actRes.body.synced).toBe(true);
      expect(actRes.body.terminalCode).toBe('CUST-1');

      const stAfter = await withDb(termDb, true, () => request(termApp).get('/api/hybrid/status'));
      expect(stAfter.body.enrolled).toBe(true);
      expect(stAfter.body.deviceId).toBe(termDeviceId);
      expect(stAfter.body.hasLocalUsers).toBe(true);

      // Already enrolled cannot re-activate
      const reAct = await withDb(termDb, true, () =>
        request(termApp).post('/api/hybrid/activate').send({
          activationCode: gen.body.code,
        })
      );
      expect(reAct.status).toBe(409);
      expect(reAct.body.code).toBe('ALREADY_ENROLLED');

      // Central-first online login works
      const onlineLogin = await withDb(termDb, true, () =>
        request(termApp).post('/api/auth/login').send({
          username: 'act_cashier',
          password: 'CashierPass@2026!',
        })
      );
      expect(onlineLogin.status, JSON.stringify(onlineLogin.body)).toBe(200);
      expect(onlineLogin.body.authMode).toBe('ONLINE');

      // Wrong password rejected without local fallback
      const wrongLogin = await withDb(termDb, true, () =>
        request(termApp).post('/api/auth/login').send({
          username: 'act_cashier',
          password: 'WrongPassword!',
        })
      );
      expect(wrongLogin.status).toBe(401);
      expect(wrongLogin.body.centralRejected).toBe(true);

      // Offline login works using synchronized device-bound verifier
      const offlineLogin = await withDb(termDb, true, () =>
        request(termApp).post('/api/hybrid/offline-login').send({
          username: 'act_cashier',
          password: 'CashierPass@2026!',
        })
      );
      expect(offlineLogin.status).toBe(200);
      expect(offlineLogin.body.offlineMode).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      env.remoteServerUrl = prevRemote;
      if (prevDevId === undefined) delete process.env.DEVICE_ID;
      else process.env.DEVICE_ID = prevDevId;
      await termDb.close();
    }
  }, 60_000);
});
