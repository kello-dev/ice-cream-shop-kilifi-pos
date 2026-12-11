import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { DbPool, setDb } from '../db/pool.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { runMigrations } from '../db/migrate.js';
import { seedDatabase } from '../db/seed.js';
import {
  createSsrfGuardedFetch,
  isPrivateOrSpecialUseIp,
  validateAndResolveRemoteHost,
  validateRemoteCentralUrl,
} from '../security/remoteUrlPolicy.js';
import { saveHybridDeviceConfig } from '../services/hybridSyncService.js';
import { decryptRecoveryToken, encryptRecoveryToken } from '../utils/activationCodes.js';
import { createVerifiedBackup } from '../routes/dataManagement.js';
import { resolveWindowsInstallerState } from '../../../client/src/utils/windowsInstaller.js';

describe('Phase 0 Security Remediation: Hybrid Enrollment Capability, SSRF & Secrets Protection', () => {
  let tmpDir: string;
  let termDb: DbPool;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-hybrid-sec-'));
    process.env.USE_EMBEDDED_PG = 'false';
    process.env.USE_EMBEDDED_SQLITE = 'true';
    process.env.HYBRID_LOCAL_MODE = 'true';
    process.env.SQLITE_DB_PATH = path.join(tmpDir, 'kilifi-pos.sqlite');
    process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test-hybrid-jwt-secret-that-is-at-least-64-characters-long-1234567';
    process.env.ACCEPTANCE_BLOCK_PRODUCTION_REMOTE = 'false';

    termDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'kilifi-pos.sqlite'));
    setDb(termDb);
    await runMigrations();
    await seedDatabase();
    app = createApp();
  });

  afterAll(async () => {
    delete process.env.KILIFI_DESKTOP_SECRET;
    process.env.NODE_ENV = 'test';
    await termDb?.close().catch(() => {});
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp cleanup handle
    }
  });

  it('T8 & T16: enforces KILIFI_DESKTOP_SECRET capability header and fails closed in production when missing', async () => {
    process.env.KILIFI_DESKTOP_SECRET = 'secret-desktop-capability-123';
    const noHeader = await request(app).post('/api/hybrid/enroll').send({
      remoteServerUrl: 'https://ice-cream-shop-kilifi-pos.onrender.com',
      deviceName: 'Test',
      terminalCode: 'T1',
      username: 'admin',
      password: 'x',
    });
    expect(noHeader.status).toBe(403);
    expect(noHeader.body.code).toBe('DESKTOP_CAPABILITY_REQUIRED');

    const noHeaderAct = await request(app).post('/api/hybrid/activate').send({
      activationCode: 'ABCD-EFGH-JKLM-NPQR',
    });
    expect(noHeaderAct.status).toBe(403);

    // Production fail-closed when KILIFI_DESKTOP_SECRET is absent
    delete process.env.KILIFI_DESKTOP_SECRET;
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const prodUnconfigured = await request(app).post('/api/hybrid/enroll').send({});
    expect(prodUnconfigured.status).toBe(503);
    expect(prodUnconfigured.body.code).toBe('DESKTOP_CAPABILITY_UNCONFIGURED');
    process.env.NODE_ENV = prevNodeEnv;
  });

  it('T10 & T17: blocks SSRF private/metadata IPs, IPv4-mapped IPv6, mixed DNS answers, and HTTP redirects', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_LOCAL_HTTP_CENTRAL = 'false';
    try {
      expect(() => validateRemoteCentralUrl('http://169.254.169.254/latest/meta-data')).toThrow(/REMOTE_URL_BLOCKED/);
      expect(() => validateRemoteCentralUrl('http://10.0.0.1:4000')).toThrow(/REMOTE_URL_BLOCKED/);
      expect(() => validateRemoteCentralUrl('https://169.254.169.254')).toThrow(/REMOTE_URL_BLOCKED/);
      expect(() => validateRemoteCentralUrl('https://[::1]:4000')).toThrow(/REMOTE_URL_BLOCKED/);
      expect(() => validateRemoteCentralUrl('https://[::ffff:127.0.0.1]:4000')).toThrow(/REMOTE_URL_BLOCKED/);
      expect(() => validateRemoteCentralUrl('http://example.com')).toThrow(/HTTPS is required/);
      expect(() => validateRemoteCentralUrl('https://user:pass@example.com')).toThrow(/Embedded credentials/);

      expect(isPrivateOrSpecialUseIp('::ffff:169.254.169.254', false)).toBe(true);
      expect(isPrivateOrSpecialUseIp('93.184.216.34', false)).toBe(false);

      // Mixed public + private DNS answer must be rejected
      await expect(
        validateAndResolveRemoteHost('https://mixed.example.com', async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ])
      ).rejects.toThrow(/REMOTE_URL_BLOCKED/);

      // Redirects must be rejected
      const guardedRedirectFetch = createSsrfGuardedFetch(
        (async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1:4000' } })) as any,
        async () => [{ address: '93.184.216.34', family: 4 }]
      );
      await expect(guardedRedirectFetch('https://valid.example.com/api/auth/login')).rejects.toThrow(
        /redirects are not permitted/
      );

      // Valid Render URL resolves cleanly
      expect(validateRemoteCentralUrl('https://ice-cream-shop-kilifi-pos.onrender.com/')).toBe(
        'https://ice-cream-shop-kilifi-pos.onrender.com'
      );
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      delete process.env.ALLOW_LOCAL_HTTP_CENTRAL;
    }
  });

  it('T9: blocks re-enrollment on already-enrolled or revoked terminal', async () => {
    process.env.KILIFI_DESKTOP_SECRET = 'secret-cap-t9';
    await saveHybridDeviceConfig({
      deviceId: crypto.randomUUID(),
      deviceName: 'COUNTER-1',
      terminalCode: 'COUNTER-1',
      deviceToken: 'tok-' + crypto.randomBytes(16).toString('hex'),
      remoteServerUrl: 'https://ice-cream-shop-kilifi-pos.onrender.com',
      enrolledAt: new Date().toISOString(),
      revoked: false,
    });

    const alreadyRes = await request(app)
      .post('/api/hybrid/enroll')
      .set('x-kilifi-desktop-secret', 'secret-cap-t9')
      .send({
        remoteServerUrl: 'https://ice-cream-shop-kilifi-pos.onrender.com',
        deviceName: 'HIJACK',
        terminalCode: 'HIJACK',
        username: 'admin',
        password: 'password',
      });
    expect(alreadyRes.status).toBe(409);
    expect(alreadyRes.body.code).toBe('ALREADY_ENROLLED');
  });

  it('FIND-HIGH-08, FIND-MED-17 & FIND-LOW-06: redacts secrets from backups, validates GCM IV/tag, and blocks // URLs', async () => {
    const backup = await createVerifiedBackup('ALL', crypto.randomUUID());
    const raw = JSON.parse(fs.readFileSync(backup.filePath, 'utf8'));
    for (const u of raw.tables.users) {
      expect(u.password_hash).toBeUndefined();
    }
    for (const d of raw.tables.pos_devices) {
      expect(d.device_token_hash).toBeUndefined();
    }
    expect(raw.tables.sync_state.some((s: any) => s.key === 'device_config')).toBe(false);

    process.env.ACTIVATION_RECOVERY_KEY = crypto.randomBytes(32).toString('hex');
    const ctx = { codeId: 'c1', deviceId: 'd1', requestId: 'r1' };
    const ct = encryptRecoveryToken('tok-secret', ctx);
    expect(decryptRecoveryToken(ct, ctx)).toBe('tok-secret');
    expect(() => decryptRecoveryToken('v1:00:00:00', ctx)).toThrow(/cryptographic parameters/);
    delete process.env.ACTIVATION_RECOVERY_KEY;

    expect(resolveWindowsInstallerState('//evil.com/setup.exe').available).toBe(false);
    expect(resolveWindowsInstallerState('/downloads/setup.exe').available).toBe(true);
  });

  it('T22: native node:http/https SSRF transport ignores HTTP_PROXY/HTTPS_PROXY, pins DNS, and rejects 3xx redirects & mixed DNS', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };

    const origHttpProxy = process.env.HTTP_PROXY;
    const origHttpsProxy = process.env.HTTPS_PROXY;
    const origAllowLocal = process.env.ALLOW_LOCAL_HTTP_CENTRAL;
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
    process.env.ALLOW_LOCAL_HTTP_CENTRAL = 'true';

    try {
      const guardedFetch = createSsrfGuardedFetch(undefined, async () => [
        { address: '127.0.0.1', family: 4 },
      ]);

      // Proxy env vars are ignored; pinned DNS connects directly to local server
      const okRes = await guardedFetch(`http://localhost:${addr.port}/ok`);
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true });

      // 3xx redirect is rejected without following
      await expect(guardedFetch(`http://localhost:${addr.port}/redirect`)).rejects.toThrow(
        /HTTP redirects are not permitted/
      );

      // Mixed public + private DNS response is rejected
      await expect(
        validateAndResolveRemoteHost('https://mixed-dns.example.com', async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ])
      ).rejects.toThrow(/REMOTE_URL_BLOCKED/);
    } finally {
      if (origHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = origHttpProxy;
      if (origHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = origHttpsProxy;
      if (origAllowLocal === undefined) delete process.env.ALLOW_LOCAL_HTTP_CENTRAL;
      else process.env.ALLOW_LOCAL_HTTP_CENTRAL = origAllowLocal;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
