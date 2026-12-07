import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import {
  assertAcceptanceNetworkAllowed,
  createAcceptanceGuardedFetch,
  validateLoopbackOnlyUrl,
} from '../security/acceptanceNetworkPolicy.js';
import { runHybridSync, saveHybridDeviceConfig } from '../services/hybridSyncService.js';

const require = createRequire(import.meta.url);
const desktopPolicy = require(path.resolve(__dirname, '../../../desktop/networkPolicy.cjs'));

describe('Acceptance Build Hard Production Network Isolation', () => {
  const dirsToClean: string[] = [];
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    delete process.env.ACCEPTANCE_BLOCK_PRODUCTION_REMOTE;
    delete process.env.REMOTE_SERVER_URL;
    delete process.env.HYBRID_LOCAL_MODE;
    for (const d of dirsToClean.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('rejects production Render, other *.onrender.com, external HTTPS, public IPs, and alternative loopback encodings', () => {
    const blockedUrls = [
      'https://ice-cream-shop-kilifi-pos.onrender.com',
      'HTTPS://ICE-CREAM-SHOP-KILIFI-POS.ONRENDER.COM:443/api/sync/',
      'https://other-app.onrender.com',
      'https://example.com/api',
      'https://8.8.8.8',
      'http://1.1.1.1:8080',
      'http://127.0.0.2:4000',
      'http://0.0.0.0:4000',
      'http://[::1]:4000',
      'http://user:pass@127.0.0.1:4099',
    ];

    for (const url of blockedUrls) {
      expect(() => validateLoopbackOnlyUrl(url)).toThrow(/ACCEPTANCE_NETWORK_BLOCKED/);
      expect(() => desktopPolicy.validateLoopbackOnlyUrl(url)).toThrow(/ACCEPTANCE_NETWORK_BLOCKED/);
    }

    expect(validateLoopbackOnlyUrl('http://127.0.0.1:4099/')).toBe('http://127.0.0.1:4099');
    expect(validateLoopbackOnlyUrl('http://localhost:4099')).toBe('http://localhost:4099');
    expect(desktopPolicy.validateLoopbackOnlyUrl('http://127.0.0.1:4099/')).toBe('http://127.0.0.1:4099');
  });

  it('blocks redirects leaving loopback and blocks DNS rebinding on localhost', async () => {
    process.env.ACCEPTANCE_BLOCK_PRODUCTION_REMOTE = 'true';

    // 1. Redirect leaving loopback
    const calledUrls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input.toString();
      calledUrls.push(u);
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://ice-cream-shop-kilifi-pos.onrender.com/api/sync/snapshot' },
      });
    }) as typeof fetch;

    const guarded = createAcceptanceGuardedFetch(mockFetch);
    await expect(guarded('http://127.0.0.1:4099/api/test')).rejects.toThrow(/ACCEPTANCE_NETWORK_BLOCKED/);
    expect(calledUrls).toEqual(['http://127.0.0.1:4099/api/test']);

    // 2. DNS rebinding where localhost resolves to a public IP
    const fakeLookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as any;
    await expect(assertAcceptanceNetworkAllowed('http://localhost:4099', fakeLookup)).rejects.toThrow(
      /ACCEPTANCE_NETWORK_BLOCKED/
    );
    await expect(desktopPolicy.verifyLoopbackDestination('http://localhost:4099', fakeLookup)).rejects.toThrow(
      /ACCEPTANCE_NETWORK_BLOCKED/
    );
  });

  it('blocks /api/hybrid/enroll, runHybridSync, and REMOTE_SERVER_URL env bypass with zero production requests', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-net-iso-'));
    dirsToClean.push(tmpDir);
    const dbPath = path.join(tmpDir, 'kilifi-pos.sqlite');

    process.env.HYBRID_LOCAL_MODE = 'true';
    process.env.ACCEPTANCE_BLOCK_PRODUCTION_REMOTE = 'true';
    process.env.REMOTE_SERVER_URL = 'https://ice-cream-shop-kilifi-pos.onrender.com';

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const db = await createEmbeddedSqlitePool(dbPath);
    try {
      setDb(db);
      await seedDatabase(db);
      const app = createApp();

      // Env var REMOTE_SERVER_URL=onrender.com must be sanitized to null in /api/hybrid/status
      const statusRes = await request(app).get('/api/hybrid/status');
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.remoteServerUrl).toBeNull();

      // Enrollment against production Render URL must return 403 and make 0 fetch calls
      const enrollRes = await request(app).post('/api/hybrid/enroll').send({
        remoteServerUrl: 'https://ice-cream-shop-kilifi-pos.onrender.com',
        deviceName: 'Test Device',
        terminalCode: 'TEST-01',
        username: 'admin',
        password: 'Password123!',
      });
      expect(enrollRes.status).toBe(403);
      expect(enrollRes.body.error).toContain('ACCEPTANCE_NETWORK_BLOCKED');
      expect(fetchCalls).toBe(0);

      // Manually tampered sync_state pointing to Render must be blocked in runHybridSync with 0 fetch calls
      await saveHybridDeviceConfig({
        deviceId: '00000000-0000-4000-8000-000000000001',
        deviceName: 'Tampered Device',
        terminalCode: 'T-01',
        deviceToken: 'tok-123',
        remoteServerUrl: 'https://ice-cream-shop-kilifi-pos.onrender.com',
        enrolledAt: new Date().toISOString(),
        revoked: false,
      });

      const syncRes = await runHybridSync(globalThis.fetch);
      expect(syncRes.status).toBe('ERROR');
      expect(syncRes.error).toContain('ACCEPTANCE_NETWORK_BLOCKED');
      expect(fetchCalls).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('preserves normal production networking behavior when ACCEPTANCE_BLOCK_PRODUCTION_REMOTE is unset', async () => {
    delete process.env.ACCEPTANCE_BLOCK_PRODUCTION_REMOTE;
    const allowed = await assertAcceptanceNetworkAllowed('https://ice-cream-shop-kilifi-pos.onrender.com/');
    expect(allowed).toBe('https://ice-cream-shop-kilifi-pos.onrender.com');
  });
});
