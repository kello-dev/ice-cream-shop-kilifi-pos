import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { createEmbeddedPglitePool } from '../db/pgliteAdapter.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { migratePgliteToSqliteIfNeeded } from '../db/pgliteToSqliteMigrator.js';
import { seedDatabase } from '../db/seed.js';

describe('PGlite to SQLite Automatic Safe Migrator', () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    for (const d of dirsToClean.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('migrates an existing PGlite database cleanly into SQLite without modifying PGlite files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-pg2sq-live-'));
    dirsToClean.push(tmpDir);
    const pgDir = path.join(tmpDir, 'pgdata');
    const sqlitePath = path.join(tmpDir, 'kilifi-pos.sqlite');

    // Create and populate legacy PGlite DB
    const pgDb = await createEmbeddedPglitePool(pgDir);
    await seedDatabase(pgDb);
    const outboxTxId = uuidv4();
    await pgDb.query(
      `INSERT INTO sync_outbox (entity_type, client_tx_id, payload_json, payload_hash, status)
       VALUES ('SALE', $1, $2::jsonb, $3, 'PENDING')`,
      [outboxTxId, JSON.stringify({ clientTxId: outboxTxId, total: 250 }), 'hash123']
    );
    await pgDb.query(
      `INSERT INTO sync_state (key, value) VALUES ('hybrid_device_config', $1::jsonb)`,
      [JSON.stringify({ deviceId: 'dev-1', terminalCode: 'WIN-01' })]
    );
    const pgUserCount = (await pgDb.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM users')).rows[0]
      .count;
    await pgDb.close();

    const pgVersionBefore = fs.readFileSync(path.join(pgDir, 'PG_VERSION'), 'utf8');

    // Migrate into fresh SQLite DB
    const sqliteDb = await createEmbeddedSqlitePool(sqlitePath);
    try {
      const result = await migratePgliteToSqliteIfNeeded({
        sqliteDb,
        pgliteDataDir: pgDir,
      });

      expect(result.status).toBe('migrated_from_pglite');
      const sqUsers = await sqliteDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM users');
      expect(Number(sqUsers.rows[0]?.count)).toBe(pgUserCount);

      const sqOutbox = await sqliteDb.query<{ client_tx_id: string; status: string }>(
        'SELECT client_tx_id, status FROM sync_outbox WHERE client_tx_id = $1',
        [outboxTxId]
      );
      expect(sqOutbox.rows[0]?.client_tx_id).toBe(outboxTxId);
      expect(sqOutbox.rows[0]?.status).toBe('PENDING');

      const sqState = await sqliteDb.query<{ value: any }>(
        `SELECT value FROM sync_state WHERE key = 'hybrid_device_config'`
      );
      expect(sqState.rows[0]?.value?.deviceId).toBe('dev-1');

      // Idempotent on second run
      const secondRun = await migratePgliteToSqliteIfNeeded({
        sqliteDb,
        pgliteDataDir: pgDir,
      });
      expect(secondRun.status).toBe('already_initialized');

      // Verify PGlite files remain untouched
      expect(fs.readFileSync(path.join(pgDir, 'PG_VERSION'), 'utf8')).toBe(pgVersionBefore);
    } finally {
      await sqliteDb.close();
    }
  });

  it('falls back to latest verified SHA-256 backup when PGlite is corrupted/unreadable', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-pg2sq-backup-'));
    dirsToClean.push(tmpDir);
    const pgDir = path.join(tmpDir, 'pgdata');
    const backupDir = path.join(tmpDir, 'backups');
    const sqlitePath = path.join(tmpDir, 'kilifi-pos.sqlite');

    fs.mkdirSync(pgDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    // Corrupt PGlite directory (has PG_VERSION but invalid/corrupt data)
    fs.writeFileSync(path.join(pgDir, 'PG_VERSION'), '16\n');
    fs.writeFileSync(path.join(pgDir, 'global'), 'corrupt-not-a-dir');

    const adminId = uuidv4();
    const backupPayload = {
      createdAt: new Date().toISOString(),
      tables: {
        users: [
          {
            id: adminId,
            username: 'admin',
            full_name: 'Backup Admin',
            role: 'ADMIN',
            password_hash: 'pwhash',
            is_active: true,
            email_verified: true,
            token_version: 1,
          },
        ],
      },
    };
    const rawJson = JSON.stringify(backupPayload);
    const sha = crypto.createHash('sha256').update(rawJson).digest('hex');
    const backupFile = path.join(backupDir, 'backup-2026-12-06.json');
    fs.writeFileSync(backupFile, rawJson);
    fs.writeFileSync(`${backupFile}.sha256`, sha);

    const sqliteDb = await createEmbeddedSqlitePool(sqlitePath);
    try {
      const res = await migratePgliteToSqliteIfNeeded({
        sqliteDb,
        pgliteDataDir: pgDir,
        backupDir,
      });

      expect(res.status).toBe('migrated_from_backup');
      const u = await sqliteDb.query<{ username: string }>('SELECT username FROM users WHERE id = $1', [adminId]);
      expect(u.rows[0]?.username).toBe('admin');
    } finally {
      await sqliteDb.close();
    }
  });

  it('halts with explicit LEGACY_PGLITE_RECOVERY_REQUIRED error when neither PGlite nor backup can recover', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-pg2sq-fail-'));
    dirsToClean.push(tmpDir);
    const pgDir = path.join(tmpDir, 'pgdata');
    const backupDir = path.join(tmpDir, 'backups');
    const sqlitePath = path.join(tmpDir, 'kilifi-pos.sqlite');

    fs.mkdirSync(pgDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(pgDir, 'PG_VERSION'), '16\n');
    fs.writeFileSync(path.join(pgDir, 'global'), 'corrupt-not-a-dir');

    const sqliteDb = await createEmbeddedSqlitePool(sqlitePath);
    try {
      await expect(
        migratePgliteToSqliteIfNeeded({
          sqliteDb,
          pgliteDataDir: pgDir,
          backupDir,
        })
      ).rejects.toThrow(/LEGACY_PGLITE_RECOVERY_REQUIRED/);
    } finally {
      await sqliteDb.close();
    }
  });

  it('safely initializes SQLite when legacy PGlite dir is positively proven incomplete and empty, preserving pgdata and configs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-pg2sq-incomplete-'));
    dirsToClean.push(tmpDir);
    const pgDir = path.join(tmpDir, 'pgdata');
    const sqlitePath = path.join(tmpDir, 'kilifi-pos.sqlite');
    const hybridCfgPath = path.join(tmpDir, 'hybrid-config.json');
    const standaloneCfgPath = path.join(tmpDir, 'standalone-config.json');

    // Simulate failed initdb: PG_VERSION=16, base/1 exists, global/ has 0 files, pg_wal/ has 0 files
    fs.mkdirSync(path.join(pgDir, 'base', '1'), { recursive: true });
    fs.mkdirSync(path.join(pgDir, 'global'), { recursive: true });
    fs.mkdirSync(path.join(pgDir, 'pg_wal'), { recursive: true });
    fs.writeFileSync(path.join(pgDir, 'PG_VERSION'), '16\n');
    fs.writeFileSync(hybridCfgPath, JSON.stringify({ deviceId: 'dev-keep' }));
    fs.writeFileSync(standaloneCfgPath, JSON.stringify({ installationId: 'inst-keep' }));

    const sqliteDb = await createEmbeddedSqlitePool(sqlitePath);
    try {
      const res = await migratePgliteToSqliteIfNeeded({
        sqliteDb,
        pgliteDataDir: pgDir,
      });
      expect(res.status).toBe('initialized_from_incomplete_empty_pglite');

      const diagRes = await sqliteDb.query<{ value: any }>(
        `SELECT value FROM sync_state WHERE key = 'migration_diagnostic'`
      );
      expect(diagRes.rows[0]?.value?.event).toBe('INCOMPLETE_EMPTY_PGLITE_DETECTED');
      expect(diagRes.rows[0]?.value?.legacyDataPreserved).toBe(true);

      // Verify pgdata & config files untouched
      expect(fs.readFileSync(path.join(pgDir, 'PG_VERSION'), 'utf8')).toBe('16\n');
      expect(JSON.parse(fs.readFileSync(hybridCfgPath, 'utf8')).deviceId).toBe('dev-keep');
      expect(JSON.parse(fs.readFileSync(standaloneCfgPath, 'utf8')).installationId).toBe('inst-keep');
    } finally {
      await sqliteDb.close();
    }
  });

  it('halts with LEGACY_PGLITE_RECOVERY_REQUIRED for populated/ambiguous PGlite dirs with user OIDs or global files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilifi-pg2sq-ambig-'));
    dirsToClean.push(tmpDir);
    const pgDir = path.join(tmpDir, 'pgdata');
    const sqlitePath = path.join(tmpDir, 'kilifi-pos.sqlite');

    fs.mkdirSync(path.join(pgDir, 'base', '16384'), { recursive: true });
    fs.mkdirSync(path.join(pgDir, 'global'), { recursive: true });
    fs.writeFileSync(path.join(pgDir, 'PG_VERSION'), '16\n');
    fs.writeFileSync(path.join(pgDir, 'global', 'pg_control'), 'corrupt-binary');

    const sqliteDb = await createEmbeddedSqlitePool(sqlitePath);
    try {
      await expect(
        migratePgliteToSqliteIfNeeded({
          sqliteDb,
          pgliteDataDir: pgDir,
        })
      ).rejects.toThrow(/LEGACY_PGLITE_RECOVERY_REQUIRED/);
    } finally {
      await sqliteDb.close();
    }
  });
});
