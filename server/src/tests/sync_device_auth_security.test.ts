import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { DbPool, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';

describe('Sync Device-Token Authentication Security', () => {
  let tmpDir: string;
  let db: DbPool;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let devAId: string;
  let devAToken: string;
  let devBId: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-sync-auth-sec-'));
    process.env.HYBRID_LOCAL_MODE = 'false';
    process.env.USE_EMBEDDED_PG = 'true';
    process.env.USE_EMBEDDED_SQLITE = 'false';

    db = await createEmbeddedPglitePool(path.join(tmpDir, 'pgdata'));
    setDb(db);
    await seedDatabase(db);
    app = createApp();

    const loginRes = await request(app).post('/api/auth/login').send({
      username: 'admin',
      password: env.seedAdminPassword,
    });
    expect(loginRes.status).toBe(200);
    adminToken = loginRes.body.token;

    const regA = await request(app)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ deviceName: 'Sec Test Dev A', terminalCode: 'SEC-A' });
    expect(regA.status).toBe(201);
    devAId = regA.body.deviceId;
    devAToken = regA.body.deviceToken;

    const regB = await request(app)
      .post('/api/sync/devices/enroll')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ deviceName: 'Sec Test Dev B', terminalCode: 'SEC-B' });
    expect(regB.status).toBe(201);
    devBId = regB.body.deviceId;
  });

  afterAll(async () => {
    await db?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. accepts valid UUID + valid device token', async () => {
    const res = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', devAId)
      .set('x-device-token', devAToken);
    expect(res.status).toBe(200);
  });

  it('2. rejects malformed non-UUID x-device-id with 403 without executing DB query and keeps server healthy', async () => {
    const querySpy = vi.spyOn(db, 'query');
    const badRes = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', 'not-a-uuid')
      .set('x-device-token', devAToken);

    expect(badRes.status).toBe(403);
    expect(badRes.body.code).toBe('DEVICE_UNAUTHORIZED');
    expect(querySpy).not.toHaveBeenCalled();
    querySpy.mockRestore();

    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);

    const nextValid = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', devAId)
      .set('x-device-token', devAToken);
    expect(nextValid.status).toBe(200);
  });

  it('3. rejects empty x-device-id with 403 without DB query', async () => {
    const querySpy = vi.spyOn(db, 'query');
    const res = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', '   ')
      .set('x-device-token', devAToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('DEVICE_UNAUTHORIZED');
    expect(querySpy).not.toHaveBeenCalled();
    querySpy.mockRestore();
  });

  it('4. rejects missing x-device-id (token only -> 403, neither -> 401)', async () => {
    const tokenOnly = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-token', devAToken);
    expect(tokenOnly.status).toBe(403);
    expect(tokenOnly.body.code).toBe('DEVICE_UNAUTHORIZED');

    const neither = await request(app).get('/api/sync/snapshot');
    expect(neither.status).toBe(401);
  });

  it('5. rejects unknown valid-format UUID with 403', async () => {
    const res = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', '00000000-0000-4000-8000-000000000099')
      .set('x-device-token', devAToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('DEVICE_REVOKED');
  });

  it('6. rejects incorrect device token with 403', async () => {
    const res = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', devAId)
      .set('x-device-token', 'incorrect-device-token');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('DEVICE_UNAUTHORIZED');
  });

  it('7. rejects cross-device token impersonation (Device A token presented as Device B)', async () => {
    const res = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', devBId)
      .set('x-device-token', devAToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('DEVICE_UNAUTHORIZED');
  });

  it('8. rejects revoked device credentials with 403', async () => {
    const revRes = await request(app)
      .post(`/api/sync/devices/${devBId}/revoke`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(revRes.status).toBe(200);

    const postRev = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', devBId)
      .set('x-device-token', devAToken);
    expect(postRev.status).toBe(403);
    expect(postRev.body.code).toBe('DEVICE_REVOKED');
  });

  it('9. rejects malformed JWT safely with 401', async () => {
    const res = await request(app)
      .get('/api/sync/snapshot')
      .set('Authorization', 'Bearer not.a.valid.jwt');
    expect(res.status).toBe(401);
  });

  it('10. handles unexpected database lookup failure safely without leaking SQL details', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const querySpy = vi.spyOn(db, 'query').mockRejectedValueOnce(new Error('PG internal socket failure 22P02'));

    const res = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', devAId)
      .set('x-device-token', devAToken);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Authentication service temporarily unavailable.' });
    expect(JSON.stringify(res.body)).not.toContain('22P02');
    expect(JSON.stringify(res.body)).not.toContain('socket');

    querySpy.mockRestore();
    consoleSpy.mockRestore();

    const recoveryRes = await request(app)
      .get('/api/sync/snapshot')
      .set('x-device-id', devAId)
      .set('x-device-token', devAToken);
    expect(recoveryRes.status).toBe(200);
  });
});
