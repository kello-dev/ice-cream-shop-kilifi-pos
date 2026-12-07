import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DbPool } from './pool.js';
import { runSqliteMigrations } from './sqliteSchema.js';

export const MIGRATION_TABLES_ORDER = [
  'users',
  'email_tokens',
  'terminals',
  'categories',
  'flavours',
  'products',
  'suppliers',
  'ingredients',
  'recipes',
  'recipe_versions',
  'recipe_version_ingredients',
  'shifts',
  'shift_cash_movements',
  'sales',
  'sale_items',
  'payments',
  'unmatched_mpesa_payments',
  'in_house_settlements',
  'sale_split_allocations',
  'open_orders',
  'discount_authorizations',
  'product_purchases',
  'product_stock_movements',
  'purchase_orders',
  'purchase_order_items',
  'goods_receipts',
  'ingredient_stock_movements',
  'daily_expenditures',
  'opening_stock_snapshots',
  'settings',
  'audit_logs',
  'pos_devices',
  'device_offline_enrollments',
  'stock_discrepancies',
  'sync_outbox',
  'sync_state',
] as const;

export interface PgliteMigrationOptions {
  sqliteDb: DbPool;
  pgliteDataDir: string;
  backupDir?: string;
}

export interface PgliteMigrationResult {
  status:
    | 'already_initialized'
    | 'no_legacy_pglite'
    | 'initialized_from_incomplete_empty_pglite'
    | 'migrated_from_pglite'
    | 'migrated_from_backup';
  sourcePath?: string;
  diagnostic?: string;
  tableCounts: Record<string, number>;
}

export interface LegacyPgliteInspection {
  incompleteEmpty: boolean;
  reason: string;
  evidence: {
    globalFileCount: number;
    walFileCount: number;
    userDbOids: string[];
  };
}

export function inspectLegacyPgliteState(pgliteDataDir: string): LegacyPgliteInspection {
  const globalDir = path.join(pgliteDataDir, 'global');
  const walDir = path.join(pgliteDataDir, 'pg_wal');
  const baseDir = path.join(pgliteDataDir, 'base');

  const globalFileCount =
    fs.existsSync(globalDir) && fs.statSync(globalDir).isDirectory()
      ? fs.readdirSync(globalDir, { withFileTypes: true }).filter((e) => e.isFile()).length
      : -1;

  const walFileCount =
    fs.existsSync(walDir) && fs.statSync(walDir).isDirectory()
      ? fs.readdirSync(walDir, { withFileTypes: true }).filter((e) => e.isFile()).length
      : 0;

  const baseEntries =
    fs.existsSync(baseDir) && fs.statSync(baseDir).isDirectory()
      ? fs.readdirSync(baseDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
      : [];

  // PostgreSQL template1 is OID 1; any other numeric OID (e.g. 16384+) indicates a user/postgres database
  const userDbOids = baseEntries.filter((name) => name !== '1' && name !== 'pgsql_tmp');

  const incompleteEmpty = globalFileCount === 0 && walFileCount === 0 && userDbOids.length === 0;
  const reason = incompleteEmpty
    ? 'PG_VERSION exists, but global/ has 0 files, pg_wal/ has 0 WAL segments, and base/ has no user database OIDs (incomplete initdb before any data was created).'
    : `Directory has cluster/database artifacts (globalFiles=${globalFileCount}, walFiles=${walFileCount}, userDbOids=[${userDbOids.join(', ')}]).`;

  return {
    incompleteEmpty,
    reason,
    evidence: { globalFileCount, walFileCount, userDbOids },
  };
}

function serializeValueForSqlite(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

async function exportFromPglite(pgliteDataDir: string): Promise<Record<string, Record<string, unknown>[]>> {
  const { createEmbeddedPglitePool } = await import('./pgliteAdapter.js');
  const pgPool = await createEmbeddedPglitePool(pgliteDataDir);
  try {
    const exported: Record<string, Record<string, unknown>[]> = {};
    for (const tableName of MIGRATION_TABLES_ORDER) {
      const existsRes = await pgPool.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = $1
         ) AS exists`,
        [tableName]
      );
      if (!existsRes.rows[0]?.exists) {
        exported[tableName] = [];
        continue;
      }
      const rowsRes = await pgPool.query<Record<string, unknown>>(`SELECT * FROM ${tableName}`);
      exported[tableName] = rowsRes.rows;
    }
    return exported;
  } finally {
    await pgPool.close().catch(() => {});
  }
}

function findLatestVerifiedBackup(backupDir: string): {
  filePath: string;
  tables: Record<string, Record<string, unknown>[]>;
} | null {
  if (!backupDir || !fs.existsSync(backupDir)) return null;

  const candidates = fs
    .readdirSync(backupDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const fullPath = path.join(backupDir, f);
      return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const candidate of candidates) {
    const shaPath = `${candidate.fullPath}.sha256`;
    if (!fs.existsSync(shaPath)) continue;
    try {
      const raw = fs.readFileSync(candidate.fullPath, 'utf8');
      const expectedSha = fs.readFileSync(shaPath, 'utf8').trim().toLowerCase();
      const actualSha = crypto.createHash('sha256').update(raw).digest('hex').toLowerCase();
      if (!expectedSha || actualSha !== expectedSha) continue;

      const parsed = JSON.parse(raw) as { tables?: Record<string, unknown> };
      if (!parsed || typeof parsed !== 'object' || !parsed.tables || typeof parsed.tables !== 'object') {
        continue;
      }

      const tables: Record<string, Record<string, unknown>[]> = {};
      for (const [k, v] of Object.entries(parsed.tables)) {
        if (Array.isArray(v)) {
          tables[k] = v as Record<string, unknown>[];
        }
      }
      return { filePath: candidate.fullPath, tables };
    } catch {
      continue;
    }
  }

  return null;
}

async function importTablesIntoSqlite(
  sqliteDb: DbPool,
  tables: Record<string, Record<string, unknown>[]>
): Promise<Record<string, number>> {
  await runSqliteMigrations(sqliteDb);

  const importedCounts: Record<string, number> = {};

  await sqliteDb.transaction(async (tx) => {
    await tx.query('PRAGMA defer_foreign_keys = ON');

    for (const tableName of MIGRATION_TABLES_ORDER) {
      const rows = tables[tableName] || [];
      importedCounts[tableName] = rows.length;
      if (rows.length === 0) continue;

      const pragmaRes = await tx.query<{ name: string }>(`PRAGMA table_info(${tableName})`);
      const validColumns = new Set(pragmaRes.rows.map((r) => r.name));

      for (const row of rows) {
        const cols = Object.keys(row).filter((col) => validColumns.has(col));
        if (cols.length === 0) continue;

        const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
        const colSql = cols.map((c) => `"${c}"`).join(', ');
        const values = cols.map((c) => serializeValueForSqlite(row[c]));

        await tx.query(
          `INSERT OR REPLACE INTO ${tableName} (${colSql}) VALUES (${placeholders})`,
          values
        );
      }
    }

    // Verify imported row counts before committing
    for (const tableName of MIGRATION_TABLES_ORDER) {
      const expected = importedCounts[tableName] ?? 0;
      const countRes = await tx.query<{ count: number }>(`SELECT COUNT(*) AS count FROM ${tableName}`);
      const actual = Number(countRes.rows[0]?.count ?? 0);
      if (actual < expected) {
        throw new Error(
          `SQLite migration count verification failed for ${tableName}: expected >= ${expected}, got ${actual}`
        );
      }
    }
  });

  return importedCounts;
}

export async function migratePgliteToSqliteIfNeeded(
  options: PgliteMigrationOptions
): Promise<PgliteMigrationResult> {
  const { sqliteDb, pgliteDataDir, backupDir } = options;

  // Check if SQLite already has an initialized users table
  const masterRes = await sqliteDb.query<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'`
  );
  if (masterRes.rows.length > 0) {
    return { status: 'already_initialized', tableCounts: {} };
  }

  const pgVersionPath = path.join(pgliteDataDir, 'PG_VERSION');
  if (!pgliteDataDir || !fs.existsSync(pgVersionPath)) {
    return { status: 'no_legacy_pglite', tableCounts: {} };
  }

  const inspection = inspectLegacyPgliteState(pgliteDataDir);

  // If PGlite directory is positively proven to be an incomplete empty initdb (0 global files, 0 WAL, 0 user DB OIDs),
  // check if a verified backup exists first; otherwise safely initialize SQLite while preserving pgdata untouched.
  if (inspection.incompleteEmpty) {
    if (backupDir) {
      const backup = findLatestVerifiedBackup(backupDir);
      if (backup) {
        try {
          await runSqliteMigrations(sqliteDb);
          const { restoreVerifiedBackupFromFile } = await import('../routes/dataManagement.js');
          const restored = await restoreVerifiedBackupFromFile(sqliteDb, backup.filePath);
          return {
            status: 'migrated_from_backup',
            sourcePath: backup.filePath,
            tableCounts: restored.restoredCounts,
          };
        } catch {
          // If backup was incomplete/incompatible, fall through to clean init since pgdata itself had no data
        }
      }
    }

    await runSqliteMigrations(sqliteDb);
    const diagPayload = {
      event: 'INCOMPLETE_EMPTY_PGLITE_DETECTED',
      pgliteDataDir,
      reason: inspection.reason,
      evidence: inspection.evidence,
      legacyDataPreserved: true,
      detectedAt: new Date().toISOString(),
    };
    await sqliteDb.query(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('migration_diagnostic', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
      [JSON.stringify(diagPayload)]
    );
    console.warn(`[SQLite Migration] ${inspection.reason} Initialized clean SQLite DB; legacy pgdata preserved.`);
    return {
      status: 'initialized_from_incomplete_empty_pglite',
      sourcePath: pgliteDataDir,
      diagnostic: inspection.reason,
      tableCounts: {},
    };
  }

  // Attempt 1: Read-only export directly from legacy PGlite
  let pgliteError: unknown = null;
  try {
    const exported = await exportFromPglite(pgliteDataDir);
    const tableCounts = await importTablesIntoSqlite(sqliteDb, exported);
    return {
      status: 'migrated_from_pglite',
      sourcePath: pgliteDataDir,
      tableCounts,
    };
  } catch (err) {
    pgliteError = err;
  }

  // Attempt 2: Fallback to latest verified SHA-256 self-contained JSON backup
  let backupErrorMsg = '';
  if (backupDir) {
    const backup = findLatestVerifiedBackup(backupDir);
    if (backup) {
      try {
        await runSqliteMigrations(sqliteDb);
        const { restoreVerifiedBackupFromFile } = await import('../routes/dataManagement.js');
        const restored = await restoreVerifiedBackupFromFile(sqliteDb, backup.filePath);
        return {
          status: 'migrated_from_backup',
          sourcePath: backup.filePath,
          tableCounts: restored.restoredCounts,
        };
      } catch (bkErr: any) {
        backupErrorMsg = bkErr?.message || String(bkErr);
      }
    }
  }

  const pgliteMsg = pgliteError instanceof Error ? pgliteError.message : String(pgliteError);
  throw new Error(
    `LEGACY_PGLITE_RECOVERY_REQUIRED: Legacy PGlite database detected at "${pgliteDataDir}" (${inspection.reason}), ` +
      `automatic export failed (${pgliteMsg}), and ${
        backupErrorMsg
          ? `verified backup restoration failed (${backupErrorMsg})`
          : `no verified SHA-256 backup was found${backupDir ? ` in "${backupDir}"` : ''}`
      }. Existing PGlite data was left untouched.`
  );
}
