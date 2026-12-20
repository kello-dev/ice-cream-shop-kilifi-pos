import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { runMigrations } from '../db/migrate.js';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { DbPool, setDb } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import {
  enqueueSyncOutbox,
  runHybridSync,
  saveHybridDeviceConfig,
  saveStaffOfflineAuthToken,
} from '../services/hybridSyncService.js';
import { signOfflineStaffAuthToken } from '../utils/offlineStaffAuth.js';
import { computeImageVersionHash } from '../utils/imageValidation.js';

const require = createRequire(import.meta.url);
const { createVerifiedSqliteBackup } = require('../../../desktop/backupManager.cjs');
const { createDesktopUpdater } = require('../../../desktop/updater.cjs');
const {
  resolveTargetProfileForInstaller,
  runNsisPreUpgradeBackup,
} = require('../../../desktop/nsisBackupRunner.cjs');

const VALID_PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);
const PNG_BYTES = Buffer.concat([VALID_PNG_HEADER, Buffer.alloc(16 * 1024, 0x55)]);
const PNG_DATA_URI = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const PNG_HASH = computeImageVersionHash(PNG_DATA_URI);

describe('Desktop v1.0.3 Pre-Upgrade SQLite Backup & Real-HTTP Sync Integration', () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('creates WAL-safe SQLite backup, passes PRAGMA integrity_check, and never overwrites existing backups', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-bak-test-'));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'kilifi-pos.sqlite');
    const backupDir = path.join(tmpDir, 'backups');

    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE sales (id TEXT PRIMARY KEY, total REAL NOT NULL);');
    db.prepare('INSERT INTO sales (id, total) VALUES (?, ?)').run('sale-1', 450.0);
    db.prepare('INSERT INTO sales (id, total) VALUES (?, ?)').run('sale-2', 800.0);

    const res1 = createVerifiedSqliteBackup({ dbPath, backupDir, label: 'pre-upgrade-v1.0.2' });
    expect(fs.existsSync(res1.backupPath)).toBe(true);
    expect(fs.existsSync(`${res1.backupPath}.sha256`)).toBe(true);
    expect(res1.sizeBytes).toBeGreaterThan(0);
    expect(res1.integrityCheck).toBe('ok');

    const verify1 = new DatabaseSync(res1.backupPath, { readOnly: true });
    const countRow = verify1.prepare('SELECT COUNT(*) AS c, SUM(total) AS s FROM sales').get();
    expect(countRow).toEqual({ c: 2, s: 1250 });
    verify1.close();

    // Second backup never overwrites first
    db.prepare('INSERT INTO sales (id, total) VALUES (?, ?)').run('sale-3', 300.0);
    const res2 = createVerifiedSqliteBackup({ dbPath, backupDir, label: 'pre-upgrade-v1.0.2' });
    expect(res2.backupPath).not.toBe(res1.backupPath);
    expect(fs.existsSync(res1.backupPath)).toBe(true);
    expect(fs.existsSync(res2.backupPath)).toBe(true);

    db.close();
  });

  it('aborts update installation if pre-upgrade backup creation or verification fails', async () => {
    let quitCalled = false;
    const mockAutoUpdater = {
      setFeedURL: () => {},
      on: () => {},
      checkForUpdates: async () => {},
      downloadUpdate: async () => {},
      quitAndInstall: () => {
        quitCalled = true;
      },
    };

    const updater = createDesktopUpdater({
      currentVersion: '1.0.2',
      isPackaged: true,
      autoUpdater: mockAutoUpdater,
      getBackendSafety: async () => ({
        activeShiftCount: 0,
        pendingOutboxCount: 0,
        failedOutboxCount: 0,
        syncInProgress: false,
      }),
      onBeforeInstall: async () => {
        createVerifiedSqliteBackup({
          dbPath: path.join(os.tmpdir(), 'does-not-exist-kilifi.sqlite'),
          backupDir: path.join(os.tmpdir(), 'kilifi-bak-fail'),
        });
      },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    // Simulate downloaded state via internal check/event or direct check:
    // Use mock event emitter on autoUpdater to reach downloaded state
    const handlers = new Map<string, (...args: any[]) => void>();
    const emitterUpdater = {
      setFeedURL: () => {},
      on: (ev: string, fn: (...args: any[]) => void) => handlers.set(ev, fn),
      checkForUpdates: async () => {
        handlers.get('update-available')?.({ version: '1.0.3' });
      },
      downloadUpdate: async () => {
        handlers.get('update-downloaded')?.({ version: '1.0.3' });
      },
      quitAndInstall: () => {
        quitCalled = true;
      },
    };

    const u2 = createDesktopUpdater({
      currentVersion: '1.0.2',
      isPackaged: true,
      autoUpdater: emitterUpdater,
      getBackendSafety: async () => ({
        activeShiftCount: 0,
        pendingOutboxCount: 0,
        failedOutboxCount: 0,
        syncInProgress: false,
      }),
      onBeforeInstall: async () => {
        createVerifiedSqliteBackup({
          dbPath: path.join(os.tmpdir(), 'does-not-exist-kilifi.sqlite'),
          backupDir: path.join(os.tmpdir(), 'kilifi-bak-fail'),
        });
      },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await u2.checkForUpdates({ manual: true });
    await u2.downloadUpdate();
    const result = await u2.installUpdate();
    expect(result.installed).toBe(false);
    expect(result.blocked).toBe(true);
    expect(result.blockers[0]).toMatch(/not found/i);
    expect(quitCalled).toBe(false);
    void updater;
  });

  it('runHybridSync uses imageMode=url & catalogHash against real HTTP central server, preserves images & offline sales idempotency in real SQLite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-v103-int-'));
    tempDirs.push(tmpDir);
    process.env.USE_EMBEDDED_PG = 'true';
    process.env.USE_EMBEDDED_SQLITE = 'false';
    process.env.HYBRID_LOCAL_MODE = 'false';
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test-v103-jwt-secret-that-is-at-least-64-characters-long-123456';

    const pgDb = await createEmbeddedPglitePool(path.join(tmpDir, 'pgdata'));
    setDb(pgDb);
    await seedDatabase();

    // Seed central product with data:image PNG, device COUNTER-1, and admin user
    const adminRow = (await pgDb.query<{ id: string }>("SELECT id FROM users WHERE username = 'admin'")).rows[0];
    const catRow = (await pgDb.query<{ id: string }>('SELECT id FROM categories LIMIT 1')).rows[0];
    const prodId = crypto.randomUUID();
    await pgDb.query(
      `INSERT INTO products (id, category_id, name, image_url, base_price, stock_units, is_active)
       VALUES ($1, $2, 'v1.0.3 Test Cup', $3, 250, 40, TRUE)`,
      [prodId, catRow.id, PNG_DATA_URI]
    );

    const deviceId = crypto.randomUUID();
    const deviceToken = 'device-token-v103-test-secret-value';
    const deviceTokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
    await pgDb.query(
      `INSERT INTO pos_devices (id, device_name, terminal_code, device_token_hash, enrolled_by, is_active)
       VALUES ($1, 'COUNTER-1 Test', 'COUNTER-1', $2, $3, TRUE)`,
      [deviceId, deviceTokenHash, adminRow.id]
    );
    await pgDb.query(
      `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at)
       VALUES ($1, $2, 'dummy', NOW() + INTERVAL '30 days')`,
      [deviceId, adminRow.id]
    );

    const centralApp = createApp();
    const centralServer = http.createServer(centralApp);
    await new Promise<void>((resolve) => centralServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (centralServer.address() as { port: number }).port;

    // Switch active DB to real temporary SQLite representing COUNTER-1
    const sqlitePath = path.join(tmpDir, 'counter1.sqlite');
    const sqliteDb: DbPool = await createEmbeddedSqlitePool(sqlitePath);
    await runMigrations(sqliteDb);

    // Track actual HTTP requests to central server
    const recordedUrls: string[] = [];
    const realHttpFetch: typeof fetch = async (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      const localUrl = `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
      recordedUrls.push(`${parsed.pathname}${parsed.search}`);

      // Temporarily point active DB to central PGlite while central Express handles the request
      setDb(pgDb);
      try {
        return await globalThis.fetch(localUrl, init);
      } finally {
        setDb(sqliteDb);
      }
    };

    try {
      setDb(sqliteDb);
      await saveHybridDeviceConfig({
        deviceId,
        deviceName: 'COUNTER-1 Test',
        terminalCode: 'COUNTER-1',
        deviceToken,
        remoteServerUrl: `http://127.0.0.1:${port}`,
        enrolledAt: new Date().toISOString(),
      });
      // Allow local test HTTP routing by calling with a non-loopback hostname mapped to 127.0.0.1
      await saveHybridDeviceConfig({
        deviceId,
        deviceName: 'COUNTER-1 Test',
        terminalCode: 'COUNTER-1',
        deviceToken,
        remoteServerUrl: 'https://central-pos.kilifi.local',
        enrolledAt: new Date().toISOString(),
      });

      const staffOfflineToken = signOfflineStaffAuthToken({
        userId: adminRow.id,
        deviceId,
        role: 'ADMIN',
        tokenVersion: 1,
        deviceToken,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });
      await saveStaffOfflineAuthToken(adminRow.id, staffOfflineToken);

      // 1. Initial sync fetches snapshot with imageMode=url and downloads PNG once
      const sync1 = await runHybridSync(realHttpFetch);
      expect(sync1.status).toBe('OK');
      expect(sync1.pulled).toBe(true);
      expect(recordedUrls.some((u) => u.includes('/api/sync/snapshot') && u.includes('imageMode=url'))).toBe(true);
      expect(recordedUrls.filter((u) => u.startsWith(`/api/public/products/${prodId}/image?v=${PNG_HASH}`)).length).toBe(1);

      const sqliteProd = (
        await sqliteDb.query<{ image_url: string }>('SELECT image_url FROM products WHERE id = $1', [prodId])
      ).rows[0];
      expect(sqliteProd.image_url).toBe(PNG_DATA_URI);

      const hashRow = (
        await sqliteDb.query<{ value: string }>("SELECT value FROM sync_state WHERE key = 'catalog_hash'")
      ).rows[0];
      expect(hashRow?.value).toBeTruthy();

      // 2. Second sync sends catalogHash and downloads ZERO images
      recordedUrls.length = 0;
      const sync2 = await runHybridSync(realHttpFetch);
      expect(sync2.status).toBe('OK');
      expect(recordedUrls.some((u) => u.includes('catalogHash='))).toBe(true);
      expect(recordedUrls.some((u) => u.includes('/image'))).toBe(false);

      // 3. Offline sale queued in outbox syncs cleanly and duplicate clientTxId is idempotent
      const clientTxId = crypto.randomUUID();
      await enqueueSyncOutbox(sqliteDb, 'SALE', clientTxId, {
        clientTxId,
        receiptNumber: 'KLF-V103-OFFLINE-1',
        terminalId: 'COUNTER-1',
        cashierId: adminRow.id,
        staffOfflineAuthToken: staffOfflineToken,
        items: [{ productId: prodId, quantity: 2, unitPrice: 250 }],
        paymentMethod: 'CASH',
        amountTendered: 500,
        soldAt: new Date().toISOString(),
      });

      const sync3 = await runHybridSync(realHttpFetch);
      expect(sync3.status).toBe('OK');
      expect(sync3.pushedCount).toBe(1);

      // Re-queue same clientTxId to prove idempotency
      await sqliteDb.query(
        `UPDATE sync_outbox SET status = 'PENDING' WHERE client_tx_id = $1`,
        [clientTxId]
      );
      const sync4 = await runHybridSync(realHttpFetch);
      expect(sync4.status).toBe('OK');

      setDb(pgDb);
      const centralSales = (
        await pgDb.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM sales WHERE client_tx_id = $1', [clientTxId])
      ).rows[0];
      expect(centralSales.c).toBe(1);
    } finally {
      centralServer.close();
      await sqliteDb.close();
      await pgDb.close();
    }
  });

  it('manual NSIS backup runner skips fresh installs with no existing SQLite database', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-nsis-fresh-'));
    tempDirs.push(tmpRoot);
    const appDataDir = path.join(tmpRoot, 'AppData');
    const flagFile = path.join(tmpRoot, 'done.flag');

    const result = runNsisPreUpgradeBackup({
      env: { APPDATA: appDataDir },
      argv: [`--app-data-dir=${appDataDir}`, `--flag-file=${flagFile}`],
    });

    expect(result.status).toBe('NO_EXISTING_DB');
    expect(fs.readFileSync(flagFile, 'utf8').trim()).toBe('NO_EXISTING_DB');
    expect(fs.existsSync(path.join(appDataDir, 'kilifi-pos-desktop', 'backups'))).toBe(false);
  });

  it('manual NSIS backup runner identifies shortcut/pointer profiles, creates WAL-safe verified backups, and supports rollback', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-nsis-upgrade-'));
    tempDirs.push(tmpRoot);

    const appDataDir = path.join(tmpRoot, 'AppData');
    const shortcutProfile = path.join(tmpRoot, 'KilifiPOS-Isolated-Profile');
    const pointerProfile = path.join(tmpRoot, 'KilifiPOS-Pointer-Profile');
    fs.mkdirSync(shortcutProfile, { recursive: true });
    fs.mkdirSync(pointerProfile, { recursive: true });

    // Seed shortcut-targeted WAL-mode SQLite DB
    const dbPath = path.join(shortcutProfile, 'kilifi-pos.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE device_identity (device_id TEXT PRIMARY KEY, terminal_code TEXT);');
    db.exec('CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, price REAL);');
    db.prepare('INSERT INTO device_identity (device_id, terminal_code) VALUES (?, ?)').run(
      'dev-manual-nsis-001',
      'COUNTER-ISO'
    );
    db.prepare('INSERT INTO products (id, name, price) VALUES (?, ?, ?)').run(1, 'Vanilla Cone', 180);
    // Leave an uncheckpointed WAL transaction before backup
    db.prepare('INSERT INTO products (id, name, price) VALUES (?, ?, ?)').run(2, 'Mango Cup', 250);
    db.close();

    // Seed active-profile.json pointing to pointerProfile as well
    const defaultProfile = path.join(appDataDir, 'kilifi-pos-desktop');
    fs.mkdirSync(defaultProfile, { recursive: true });
    fs.writeFileSync(path.join(pointerProfile, 'kilifi-pos.sqlite'), '');
    fs.writeFileSync(
      path.join(defaultProfile, 'active-profile.json'),
      JSON.stringify({ userDataDir: pointerProfile })
    );

    const savedArgsFile = path.join(tmpRoot, 'saved-shortcut-args.txt');
    fs.writeFileSync(savedArgsFile, `--user-data-dir="${shortcutProfile}"`, 'utf8');
    const flagFile = path.join(tmpRoot, 'backup.flag');

    // Shortcut --user-data-dir takes precedence over pointer
    const result1 = runNsisPreUpgradeBackup({
      env: { APPDATA: appDataDir },
      argv: [
        `--saved-shortcut-args-file=${savedArgsFile}`,
        `--app-data-dir=${appDataDir}`,
        `--flag-file=${flagFile}`,
      ],
    });
    expect(result1.status).toBe('BACKUP_OK');
    expect(result1.source).toBe('cli');
    expect(result1.profileDir).toBe(shortcutProfile);
    expect(result1.integrityCheck).toBe('ok');
    expect(result1.sizeBytes).toBeGreaterThan(0);
    expect(fs.existsSync(result1.backupPath)).toBe(true);
    expect(fs.existsSync(`${result1.backupPath}.sha256`)).toBe(true);
    expect(fs.readFileSync(flagFile, 'utf8')).toContain('BACKUP_OK:');

    // Second run never overwrites first backup
    const result2 = runNsisPreUpgradeBackup({
      env: { APPDATA: appDataDir },
      argv: [`--saved-shortcut-args-file=${savedArgsFile}`, `--app-data-dir=${appDataDir}`],
    });
    expect(result2.backupPath).not.toBe(result1.backupPath);
    expect(fs.existsSync(result1.backupPath)).toBe(true);
    expect(fs.existsSync(result2.backupPath)).toBe(true);

    // Without shortcut args, active-profile.json pointer resolves pointerProfile
    const pointerResolved = resolveTargetProfileForInstaller({
      env: { APPDATA: appDataDir },
      argv: [],
      appDataDir,
    });
    expect(pointerResolved).toEqual({ profileDir: pointerProfile, source: 'profile-pointer' });

    // Simulate post-upgrade mutation and verify rollback restores original DB & device identity
    const dbMut = new DatabaseSync(dbPath);
    dbMut.exec('UPDATE products SET price = 999 WHERE id = 1;');
    dbMut.close();

    fs.copyFileSync(result1.backupPath, dbPath);
    const dbRestored = new DatabaseSync(dbPath);
    const dev = dbRestored.prepare('SELECT device_id, terminal_code FROM device_identity').get() as {
      device_id: string;
      terminal_code: string;
    };
    const prods = dbRestored.prepare('SELECT id, name, price FROM products ORDER BY id').all() as Array<{
      id: number;
      name: string;
      price: number;
    }>;
    dbRestored.close();

    expect(dev).toEqual({ device_id: 'dev-manual-nsis-001', terminal_code: 'COUNTER-ISO' });
    expect(prods).toEqual([
      { id: 1, name: 'Vanilla Cone', price: 180 },
      { id: 2, name: 'Mango Cup', price: 250 },
    ]);
  });

  it('manual NSIS backup runner aborts cleanly when SQLite database is corrupt', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-nsis-corrupt-'));
    tempDirs.push(tmpRoot);

    const profileDir = path.join(tmpRoot, 'CorruptProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'kilifi-pos.sqlite'), 'not-a-valid-sqlite-database');

    expect(() =>
      runNsisPreUpgradeBackup({
        env: { KILIFI_USER_DATA_DIR: profileDir },
        argv: [],
      })
    ).toThrow();
  });

  it('installer.nsh enforces pre-upgrade backup in customInit and customInstall fallback with Abort on failure', () => {
    const nshPath = path.resolve(import.meta.dirname, '../../../desktop/build/installer.nsh');
    const nsh = fs.readFileSync(nshPath, 'utf8');
    expect(nsh).toContain('!macro customInit');
    expect(nsh).toContain('!macro customInstall');
    expect(nsh).toContain('backupManager.cjs');
    expect(nsh).toContain('profileResolver.cjs');
    expect(nsh).toContain('nsisBackupRunner.cjs');
    expect(nsh).toContain('--local-app-data-dir=$LOCALAPPDATA');
    expect(nsh).toContain('ELECTRON_RUN_AS_NODE');
    expect(nsh).toContain('preupgrade-backup-done.flag');
    expect(nsh).toContain('Abort');
  });

  it('backupManager configures PRAGMA busy_timeout and succeeds alongside an open WAL connection', () => {
    const managerPath = path.resolve(import.meta.dirname, '../../../desktop/backupManager.cjs');
    const managerSrc = fs.readFileSync(managerPath, 'utf8');
    expect(managerSrc).toContain('PRAGMA busy_timeout = 5000');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-wal-open-'));
    tempDirs.push(tmpRoot);
    const dbPath = path.join(tmpRoot, 'kilifi-pos.sqlite');
    const backupDir = path.join(tmpRoot, 'backups');

    const liveDb = new DatabaseSync(dbPath);
    try {
      liveDb.exec('PRAGMA journal_mode = WAL;');
      liveDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);');
      liveDb.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(1, 'Strawberry Scoop');

      const backup = createVerifiedSqliteBackup({ dbPath, backupDir, label: 'concurrent-wal' });
      expect(backup.integrityCheck).toBe('ok');
      expect(fs.existsSync(backup.backupPath)).toBe(true);
    } finally {
      liveDb.close();
    }
  });

  it('main.cjs stops local backend before pre-upgrade backup and restarts it if backup fails', () => {
    const mainPath = path.resolve(import.meta.dirname, '../../../desktop/main.cjs');
    const mainSrc = fs.readFileSync(mainPath, 'utf8');
    const hookStart = mainSrc.indexOf('onBeforeInstall: async () =>');
    const hookEnd = mainSrc.indexOf('function assertUpdaterIpcSender', hookStart);
    expect(hookStart).toBeGreaterThan(-1);
    expect(hookEnd).toBeGreaterThan(hookStart);

    const hookBody = mainSrc.slice(hookStart, hookEnd);
    const stopIdx = hookBody.indexOf('await stopLocalBackend()');
    const backupIdx = hookBody.indexOf('createVerifiedSqliteBackup(');
    const quittingTrueIdx = hookBody.indexOf('isQuitting = true');
    const restartIdx = hookBody.indexOf('await startLocalBackend()');

    expect(stopIdx).toBeGreaterThan(-1);
    expect(backupIdx).toBeGreaterThan(stopIdx);
    expect(quittingTrueIdx).toBeGreaterThan(backupIdx);
    expect(restartIdx).toBeGreaterThan(quittingTrueIdx);
  });

  it('manual-uninstall profile resolution refuses to guess when multiple SQLite profiles exist or pointer is broken', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-nsis-ambiguous-'));
    tempDirs.push(tmpRoot);
    const appDataDir = path.join(tmpRoot, 'AppData');
    const localAppDataDir = path.join(tmpRoot, 'LocalAppData');
    const defaultProfile = path.join(appDataDir, 'kilifi-pos-desktop');
    const prodLikeProfile = path.join(localAppDataDir, 'KilifiPOS-Production-Verification');
    fs.mkdirSync(defaultProfile, { recursive: true });
    fs.mkdirSync(prodLikeProfile, { recursive: true });

    const seedDb = (dir: string, label: string) => {
      const db = new DatabaseSync(path.join(dir, 'kilifi-pos.sqlite'));
      db.exec('CREATE TABLE meta (label TEXT);');
      db.prepare('INSERT INTO meta (label) VALUES (?)').run(label);
      db.close();
    };

    // Case 1: Both default and LocalAppData\KilifiPOS-* exist without shortcut or active-profile.json -> ABORT
    seedDb(defaultProfile, 'older-default');
    seedDb(prodLikeProfile, 'active-prod-like');

    expect(() =>
      runNsisPreUpgradeBackup({
        env: { APPDATA: appDataDir, LOCALAPPDATA: localAppDataDir },
        argv: [`--app-data-dir=${appDataDir}`, `--local-app-data-dir=${localAppDataDir}`],
      })
    ).toThrow(/AMBIGUOUS_PROFILE/);

    // Case 2: Malformed active-profile.json -> ABORT
    fs.writeFileSync(path.join(defaultProfile, 'active-profile.json'), '{broken-json');
    expect(() =>
      runNsisPreUpgradeBackup({
        env: { APPDATA: appDataDir, LOCALAPPDATA: localAppDataDir },
        argv: [`--app-data-dir=${appDataDir}`, `--local-app-data-dir=${localAppDataDir}`],
      })
    ).toThrow(/AMBIGUOUS_PROFILE/);

    // Case 3: Remove older default DB and broken pointer so only KilifiPOS-Production-Verification exists -> unambiguous BACKUP_OK
    fs.rmSync(path.join(defaultProfile, 'active-profile.json'));
    fs.rmSync(path.join(defaultProfile, 'kilifi-pos.sqlite'));

    const singleLocalResult = runNsisPreUpgradeBackup({
      env: { APPDATA: appDataDir, LOCALAPPDATA: localAppDataDir },
      argv: [`--app-data-dir=${appDataDir}`, `--local-app-data-dir=${localAppDataDir}`],
    });
    expect(singleLocalResult.status).toBe('BACKUP_OK');
    expect(singleLocalResult.profileDir).toBe(prodLikeProfile);
    expect(singleLocalResult.integrityCheck).toBe('ok');
  });
});
