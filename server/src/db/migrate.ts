import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DbPool, getDb, isSqliteDb } from './pool.js';
import { runSqliteMigrations } from './sqliteSchema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

const MIGRATION_ADVISORY_LOCK_ID = 84729103;

export async function runMigrations(db: DbPool = getDb()): Promise<string[]> {
  if (isSqliteDb(db)) {
    await runSqliteMigrations(db);
    return [];
  }

  const files = (await fs.readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied: string[] = [];

  return db.transaction(async (tx) => {
    try {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
    } catch {
      // Fallback if an adapter/engine does not support advisory locks
    }

    // Ensure schema_migrations exists before querying it
    await tx.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename VARCHAR(120) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const existing = await tx.query<{ filename: string }>('SELECT filename FROM schema_migrations');
    const existingSet = new Set(existing.rows.map((r) => r.filename));
    const skipSet = new Set(
      (process.env.SKIP_MIGRATIONS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    );

    for (const file of files) {
      if (existingSet.has(file) || skipSet.has(file)) continue;
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf-8');
      if (tx.exec) {
        await tx.exec(sql);
      } else {
        await tx.query(sql);
      }
      await tx.query('INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING', [file]);
      applied.push(file);
    }

    return applied;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMigrations()
    .then((applied) => {
      console.log('Migrations complete:', applied.length ? applied : 'up to date');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
