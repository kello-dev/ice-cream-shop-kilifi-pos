import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { DbPool, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const {
  createDesktopUpdater,
  evaluateUpdateSafetyGate,
} = require(path.join(ROOT_DIR, 'desktop', 'updater.cjs'));
const {
  resolveDesktopUserDataDir,
} = require(path.join(ROOT_DIR, 'desktop', 'profileResolver.cjs'));
const {
  installSessionPermissionPolicy,
} = require(path.join(ROOT_DIR, 'desktop', 'ipcSecurity.cjs'));

class MockAutoUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowDowngrade = true;
  allowPrerelease = true;
  feedConfig: any = null;
  quitAndInstallCalls: Array<[boolean, boolean]> = [];
  nextCheckBehavior: () => Promise<void> = async () => {
    this.emit('checking-for-update');
    this.emit('update-not-available', { version: '1.0.0' });
  };
  nextDownloadBehavior: () => Promise<void> = async () => {
    this.emit('download-progress', {
      percent: 45.4,
      bytesPerSecond: 102400,
      transferred: 45000,
      total: 100000,
    });
    this.emit('update-downloaded', { version: '1.1.0', releaseNotes: 'Bug fixes & Milkshake labels' });
  };

  setFeedURL(cfg: any) {
    this.feedConfig = cfg;
  }
  async checkForUpdates() {
    return this.nextCheckBehavior();
  }
  async downloadUpdate() {
    return this.nextDownloadBehavior();
  }
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean) {
    this.quitAndInstallCalls.push([isSilent, isForceRunAfter]);
  }
}

describe('Desktop Auto-Update Controller & Security', () => {
  it('enforces safe autoUpdater defaults and GitHub Releases channel in packaged mode', () => {
    const mock = new MockAutoUpdater();
    const updater = createDesktopUpdater({
      currentVersion: '1.0.0',
      isPackaged: true,
      autoUpdater: mock,
      getBackendSafety: async () => ({
        activeShiftCount: 0,
        pendingOutboxCount: 0,
        failedOutboxCount: 0,
        syncInProgress: false,
      }),
    });

    expect(mock.autoDownload).toBe(false);
    expect(mock.autoInstallOnAppQuit).toBe(false);
    expect(mock.allowDowngrade).toBe(false);
    expect(mock.feedConfig).toEqual({
      provider: 'github',
      owner: 'kello-dev',
      repo: 'ice-cream-shop-kilifi-pos',
    });
    expect(updater.getState().supported).toBe(true);
    expect(updater.getState().channel).toBe('github-releases');
  });

  it('rejects non-loopback test feed URLs to prevent arbitrary update URL injection', () => {
    const mock = new MockAutoUpdater();
    expect(() =>
      createDesktopUpdater({
        currentVersion: '1.0.0',
        isPackaged: false,
        autoUpdater: mock,
        testFeedUrl: 'https://evil.example.com/updates',
        getBackendSafety: async () => ({}),
      })
    ).toThrow(/loopback/i);
  });

  it('handles up-to-date, update-available, download progress, interruption retry, and postpone', async () => {
    const mock = new MockAutoUpdater();
    const events: string[] = [];
    const updater = createDesktopUpdater({
      currentVersion: '1.0.0',
      isPackaged: true,
      autoUpdater: mock,
      onStatusChange: (s: any) => events.push(s.status),
      getBackendSafety: async () => ({
        activeShiftCount: 0,
        pendingOutboxCount: 0,
        failedOutboxCount: 0,
        syncInProgress: false,
      }),
    });

    // 1. No update available
    const st1 = await updater.checkForUpdates({ manual: true });
    expect(st1.status).toBe('up-to-date');

    // 2. Update available with release notes
    mock.nextCheckBehavior = async () => {
      mock.emit('checking-for-update');
      mock.emit('update-available', {
        version: '1.1.0',
        releaseNotes: '<p>Faster startup and Milkshake Small/Large labels</p>',
        releaseDate: '2026-12-15T12:00:00Z',
      });
    };
    const st2 = await updater.checkForUpdates({ manual: true });
    expect(st2.status).toBe('available');
    expect(st2.availableVersion).toBe('1.1.0');
    expect(st2.releaseNotes).toContain('Faster startup');

    // 3. Postpone update
    const stPostponed = updater.postponeUpdate();
    expect(stPostponed.postponedVersion).toBe('1.1.0');
    expect(mock.quitAndInstallCalls.length).toBe(0);

    // 4. Download interrupted -> friendly error, then retry succeeds
    mock.nextDownloadBehavior = async () => {
      mock.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    };
    const stErr = await updater.downloadUpdate();
    expect(stErr.status).toBe('error');
    expect(stErr.errorMessage).toContain('unreachable');

    mock.nextDownloadBehavior = async () => {
      mock.emit('download-progress', {
        percent: 50,
        bytesPerSecond: 50000,
        transferred: 500,
        total: 1000,
      });
      mock.emit('update-downloaded', { version: '1.1.0' });
    };
    const stDone = await updater.downloadUpdate();
    expect(stDone.status).toBe('downloaded');
    expect(events).toContain('downloading');
  });

  it('maps corrupted/sha512 update failures cleanly without crashing', async () => {
    const mock = new MockAutoUpdater();
    mock.nextCheckBehavior = async () => {
      mock.emit('checking-for-update');
      mock.emit('update-available', { version: '1.1.0' });
    };
    mock.nextDownloadBehavior = async () => {
      mock.emit('error', new Error('sha512 checksum mismatch on Ice-Cream-Shop-Kilifi-POS.exe'));
    };
    const updater = createDesktopUpdater({
      currentVersion: '1.0.0',
      isPackaged: true,
      autoUpdater: mock,
      getBackendSafety: async () => ({}),
    });

    await updater.checkForUpdates({ manual: true });
    const errState = await updater.downloadUpdate();
    expect(errState.status).toBe('error');
    expect(errState.errorMessage).toContain('integrity verification');
    expect(mock.quitAndInstallCalls.length).toBe(0);
  });

  it('blocks installation on active shift, unfinished cart, pending outbox, or active sync, and installs only when safe', async () => {
    const mock = new MockAutoUpdater();
    mock.nextCheckBehavior = async () => {
      mock.emit('update-available', { version: '1.1.0' });
    };
    let backendSafety: any = {
      activeShiftCount: 1,
      pendingOutboxCount: 2,
      failedOutboxCount: 1,
      syncInProgress: true,
    };
    let beforeInstallCalled = false;

    const updater = createDesktopUpdater({
      currentVersion: '1.0.0',
      isPackaged: true,
      autoUpdater: mock,
      getBackendSafety: async () => backendSafety,
      onBeforeInstall: async () => {
        beforeInstallCalled = true;
      },
    });

    await updater.checkForUpdates({ manual: true });
    await updater.downloadUpdate();

    // Blocked by backend + renderer conditions
    const blocked = await updater.installUpdate({
      unfinishedCartItems: 2,
      hasUnsavedChanges: true,
      indexedDbPendingCount: 1,
    });
    expect(blocked.installed).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.blockers.length).toBeGreaterThanOrEqual(5);
    expect(mock.quitAndInstallCalls.length).toBe(0);
    expect(beforeInstallCalled).toBe(false);

    // Clear all blockers -> installation proceeds
    backendSafety = {
      activeShiftCount: 0,
      pendingOutboxCount: 0,
      failedOutboxCount: 0,
      syncInProgress: false,
    };
    const allowed = await updater.installUpdate({
      unfinishedCartItems: 0,
      hasUnsavedChanges: false,
      indexedDbPendingCount: 0,
      isSyncing: false,
      hasActiveShift: false,
    });
    expect(allowed.installed).toBe(true);
    expect(allowed.blocked).toBe(false);
    expect(beforeInstallCalled).toBe(true);
    expect(mock.quitAndInstallCalls).toEqual([[false, true]]);
  });

  it('evaluates safety blockers accurately when backend is unreachable', () => {
    const blockers = evaluateUpdateSafetyGate({ unreachable: true }, {});
    expect(blockers.length).toBe(1);
    expect(blockers[0]).toContain('Unable to verify');
  });
});

describe('Local Backend /api/hybrid/update-safety & Preload Security', () => {
  let tmpDir: string;
  let sqliteDb: DbPool;
  let app: any;
  const origSecret = process.env.KILIFI_DESKTOP_SECRET;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilifi-updater-api-'));
    process.env.KILIFI_DESKTOP_SECRET = 'test-desktop-capability-secret-12345';
    sqliteDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'pos.sqlite'));
    setDb(sqliteDb);
    await seedDatabase(sqliteDb);
    app = createApp();
  });

  afterAll(async () => {
    if (origSecret === undefined) delete process.env.KILIFI_DESKTOP_SECRET;
    else process.env.KILIFI_DESKTOP_SECRET = origSecret;
    await sqliteDb.close?.();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('rejects /api/hybrid/update-safety without capability secret and reports open shifts & pending outbox', async () => {
    const unauth = await request(app).get('/api/hybrid/update-safety');
    expect(unauth.status).toBe(403);

    const clean = await request(app)
      .get('/api/hybrid/update-safety')
      .set('x-kilifi-desktop-secret', 'test-desktop-capability-secret-12345');
    expect(clean.status).toBe(200);
    expect(clean.body).toEqual({
      activeShiftCount: 0,
      pendingOutboxCount: 0,
      failedOutboxCount: 0,
      syncInProgress: false,
    });

    // Insert an open shift and a pending outbox row, verify both are detected
    const adminRes = await sqliteDb.query<{ id: string }>(
      "SELECT id FROM users WHERE username = 'admin' LIMIT 1"
    );
    const adminId = adminRes.rows[0].id;
    await sqliteDb.query(
      `INSERT INTO shifts (id, cashier_id, terminal_id, opening_float, status)
       VALUES ('shift-upd-test', $1, 'COUNTER-1', 1000, 'OPEN')`,
      [adminId]
    );
    await sqliteDb.query(
      `INSERT INTO sync_outbox (id, entity_type, client_tx_id, payload_json, payload_hash, status)
       VALUES ('outbox-upd-test', 'SALE', 'tx-upd-1', '{}', 'hash-upd-1', 'PENDING')`
    );

    const blocked = await request(app)
      .get('/api/hybrid/update-safety')
      .set('x-kilifi-desktop-secret', 'test-desktop-capability-secret-12345');
    expect(blocked.status).toBe(200);
    expect(blocked.body.activeShiftCount).toBe(1);
    expect(blocked.body.pendingOutboxCount).toBe(1);
  });

  it('does not expose arbitrary feed URL setters or Node APIs in preload.cjs', async () => {
    const preloadSrc = await fs.readFile(path.join(ROOT_DIR, 'desktop', 'preload.cjs'), 'utf8');
    expect(preloadSrc).not.toContain('setFeedURL');
    expect(preloadSrc).not.toContain('quitAndInstall');
    expect(preloadSrc).toContain('getUpdateState');
    expect(preloadSrc).toContain('installUpdate');
  });

  it('resolves userData consistently across CLI shortcut, updater restart, and env override without migrating', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kilifi-profile-resolve-'));
    const defaultDir = path.join(tmpRoot, 'default-appdata');
    const customDir = path.join(tmpRoot, 'KilifiPOS-Custom');
    const emptyDir = path.join(tmpRoot, 'Empty-New-Dir');
    await fs.mkdir(defaultDir, { recursive: true });
    await fs.mkdir(customDir, { recursive: true });
    await fs.mkdir(emptyDir, { recursive: true });
    await fs.writeFile(path.join(customDir, 'kilifi-pos.sqlite'), 'sqlite-placeholder');

    try {
      // 1. Passing --user-data-dir pointing to an existing SQLite profile persists active-profile.json
      const cliRes = resolveDesktopUserDataDir({
        env: {},
        argv: ['app.exe', `--user-data-dir=${customDir}`],
        defaultUserDataDir: defaultDir,
      });
      expect(cliRes).toEqual({ userDataDir: customDir, source: 'cli' });

      // 2. Subsequent launch without CLI args (e.g. Start Menu or quitAndInstall restart) resolves to customDir
      const restartRes = resolveDesktopUserDataDir({
        env: {},
        argv: ['app.exe'],
        defaultUserDataDir: defaultDir,
      });
      expect(restartRes).toEqual({
        userDataDir: customDir,
        source: 'profile-pointer',
        pointerStatus: 'valid',
      });

      // 3. Explicit KILIFI_USER_DATA_DIR overrides pointer
      const envRes = resolveDesktopUserDataDir({
        env: { KILIFI_USER_DATA_DIR: emptyDir },
        argv: ['app.exe'],
        defaultUserDataDir: defaultDir,
      });
      expect(envRes).toEqual({ userDataDir: emptyDir, source: 'env' });

      // 4. Passing --user-data-dir for a dir without kilifi-pos.sqlite does not overwrite pointer
      const freshDefault = path.join(tmpRoot, 'fresh-default');
      const noDbRes = resolveDesktopUserDataDir({
        env: {},
        argv: ['app.exe', `--user-data-dir=${emptyDir}`],
        defaultUserDataDir: freshDefault,
      });
      expect(noDbRes).toEqual({ userDataDir: emptyDir, source: 'cli' });
      const fallbackRes = resolveDesktopUserDataDir({
        env: {},
        argv: ['app.exe'],
        defaultUserDataDir: freshDefault,
      });
      expect(fallbackRes).toEqual({
        userDataDir: freshDefault,
        source: 'default',
        pointerStatus: 'none',
      });

      // 5. Malformed and stale pointers are safely ignored with explicit pointerStatus
      const malformedDefault = path.join(tmpRoot, 'malformed-default');
      await fs.mkdir(malformedDefault, { recursive: true });
      await fs.writeFile(path.join(malformedDefault, 'active-profile.json'), '{bad-json');
      const malformedRes = resolveDesktopUserDataDir({
        env: {},
        argv: ['app.exe'],
        defaultUserDataDir: malformedDefault,
      });
      expect(malformedRes).toEqual({
        userDataDir: malformedDefault,
        source: 'default',
        pointerStatus: 'malformed',
      });

      await fs.writeFile(
        path.join(malformedDefault, 'active-profile.json'),
        JSON.stringify({ userDataDir: path.join(tmpRoot, 'Deleted-Dir') })
      );
      const staleRes = resolveDesktopUserDataDir({
        env: {},
        argv: ['app.exe'],
        defaultUserDataDir: malformedDefault,
      });
      expect(staleRes).toEqual({
        userDataDir: malformedDefault,
        source: 'default',
        pointerStatus: 'missing-target',
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('configures NSIS installer.nsh shortcut preservation in desktop/package.json', async () => {
    const pkg = JSON.parse(
      await fs.readFile(path.join(ROOT_DIR, 'desktop', 'package.json'), 'utf8')
    );
    const nsh = await fs.readFile(
      path.join(ROOT_DIR, 'desktop', 'build', 'installer.nsh'),
      'utf8'
    );
    expect(pkg.build.nsis.include).toBe('build/installer.nsh');
    expect(pkg.build.files).toContain('profileResolver.cjs');
    expect(nsh).toContain('!macro customInit');
    expect(nsh).toContain('!macro customInstall');
    expect(nsh).toContain('--user-data-dir');
  });

  it('SEC-04: ignores KILIFI_TEST_UPDATE_FEED_URL in packaged production mode and preserves isolated test-feed mode', () => {
    const prevEnv = process.env.KILIFI_TEST_UPDATE_FEED_URL;
    process.env.KILIFI_TEST_UPDATE_FEED_URL = 'http://127.0.0.1:49999/updates';
    try {
      const prodMock = new MockAutoUpdater();
      const warnings: string[] = [];
      const prodUpdater = createDesktopUpdater({
        currentVersion: '1.0.2',
        isPackaged: true,
        autoUpdater: prodMock,
        getBackendSafety: async () => ({ activeShiftCount: 0, pendingOutboxCount: 0, failedOutboxCount: 0, syncInProgress: false }),
        logger: { warn: (msg: string) => warnings.push(msg), error: () => {} },
      });

      expect(prodUpdater.getState().channel).toBe('github-releases');
      expect((prodMock as any).forceDevUpdateConfig).toBeUndefined();
      expect(prodMock.feedConfig).toEqual({
        provider: 'github',
        owner: 'kello-dev',
        repo: 'ice-cream-shop-kilifi-pos',
      });
      expect(warnings.some((w) => w.includes('Ignoring KILIFI_TEST_UPDATE_FEED_URL'))).toBe(true);

      // Unpackaged dev mode retains isolated loopback test feed
      const devMock = new MockAutoUpdater();
      const devUpdater = createDesktopUpdater({
        currentVersion: '1.0.2',
        isPackaged: false,
        autoUpdater: devMock,
        getBackendSafety: async () => ({ activeShiftCount: 0, pendingOutboxCount: 0, failedOutboxCount: 0, syncInProgress: false }),
      });
      expect(devUpdater.getState().channel).toBe('isolated-loopback-test');
      expect((devMock as any).forceDevUpdateConfig).toBe(true);
      expect(devMock.feedConfig).toEqual({
        provider: 'generic',
        url: 'http://127.0.0.1:49999/updates',
      });

      // Packaged isolated acceptance mode (explicit allowTestFeedOverride: true) retains loopback feed
      const accMock = new MockAutoUpdater();
      const accUpdater = createDesktopUpdater({
        currentVersion: '1.0.2',
        isPackaged: true,
        allowTestFeedOverride: true,
        autoUpdater: accMock,
        getBackendSafety: async () => ({ activeShiftCount: 0, pendingOutboxCount: 0, failedOutboxCount: 0, syncInProgress: false }),
      });
      expect(accUpdater.getState().channel).toBe('isolated-loopback-test');
      expect((accMock as any).forceDevUpdateConfig).toBe(true);
    } finally {
      if (prevEnv === undefined) delete process.env.KILIFI_TEST_UPDATE_FEED_URL;
      else process.env.KILIFI_TEST_UPDATE_FEED_URL = prevEnv;
    }
  });

  it('installs fail-closed Electron session permission policy before createWindow in main.cjs', async () => {
    let requestHandler: ((wc: any, perm: string, cb: (allowed: boolean) => void) => void) | null = null;
    let checkHandler: ((wc: any, perm: string) => boolean) | null = null;
    const mockSession = {
      setPermissionRequestHandler: (fn: any) => { requestHandler = fn; },
      setPermissionCheckHandler: (fn: any) => { checkHandler = fn; },
    };

    installSessionPermissionPolicy(mockSession);
    expect(requestHandler).toBeTypeOf('function');
    expect(checkHandler).toBeTypeOf('function');

    for (const perm of ['media', 'camera', 'microphone', 'geolocation', 'notifications', 'clipboard-read', 'unknown-perm']) {
      let granted: boolean | null = null;
      requestHandler!({}, perm, (allowed) => { granted = allowed; });
      expect(granted).toBe(false);
      expect(checkHandler!({}, perm)).toBe(false);
    }

    const mainCjs = await fs.readFile(path.join(ROOT_DIR, 'desktop', 'main.cjs'), 'utf8');
    const permPos = mainCjs.indexOf('installSessionPermissionPolicy(session.defaultSession)');
    const createWinPos = mainCjs.indexOf('createWindow();');
    expect(permPos).toBeGreaterThan(-1);
    expect(createWinPos).toBeGreaterThan(permPos);
  });
});
