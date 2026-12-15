import type { Server } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { getDb, isSqliteDb, setDb } from './db/pool.js';
import { isSqliteSchemaAndSeedReady } from './db/sqliteSchema.js';
import { seedDatabase } from './db/seed.js';
import {
  isHybridLocalEnabled,
  recoverInterruptedOutbox,
  startHybridSyncLoop,
  stopHybridSyncLoop,
} from './services/hybridSyncService.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  useEmbeddedPg?: boolean;
  pgliteDataDir?: string;
  useEmbeddedSqlite?: boolean;
  sqliteDbPath?: string;
}

export interface RunningServer {
  server: Server;
  port: number;
  host: string;
  close: () => Promise<void>;
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const useEmbeddedPg = options.useEmbeddedPg ?? process.env.USE_EMBEDDED_PG === 'true';
  const useEmbeddedSqlite =
    options.useEmbeddedSqlite ??
    (!useEmbeddedPg &&
      (process.env.USE_EMBEDDED_SQLITE === 'true' ||
        (process.env.HYBRID_LOCAL_MODE === 'true' && process.env.USE_EMBEDDED_SQLITE !== 'false')));
  const pgliteDataDir = options.pgliteDataDir || process.env.PGLITE_DATA_DIR?.trim() || env.pgliteDataDir;
  const sqliteDbPath = options.sqliteDbPath || process.env.SQLITE_DB_PATH?.trim() || env.sqliteDbPath;
  const host = options.host || env.host;
  const requestedPort = options.port ?? env.port;

  if (useEmbeddedSqlite) {
    const { createEmbeddedSqlitePool } = await import('./db/sqliteAdapter.js');
    const { migratePgliteToSqliteIfNeeded } = await import('./db/pgliteToSqliteMigrator.js');
    const localDb = await createEmbeddedSqlitePool(sqliteDbPath);
    const migrationRes = await migratePgliteToSqliteIfNeeded({
      sqliteDb: localDb,
      pgliteDataDir,
      backupDir: process.env.BACKUP_DIR?.trim() || env.backupDir || undefined,
    });
    if (migrationRes.status === 'migrated_from_pglite' || migrationRes.status === 'migrated_from_backup') {
      console.log(`Migrated legacy data to SQLite (${migrationRes.status}) from ${migrationRes.sourcePath}`);
    }
    setDb(localDb);
    console.log(`Using embedded local SQLite database at ${sqliteDbPath}`);
  } else if (useEmbeddedPg) {
    const { createEmbeddedPglitePool } = await import('./db/pgliteAdapter.js');
    const localDb = await createEmbeddedPglitePool(pgliteDataDir);
    setDb(localDb);
    console.log(`Using embedded local PostgreSQL (PGlite) at ${pgliteDataDir}`);
  }

  const db = getDb();
  const isHybridLocal = process.env.HYBRID_LOCAL_MODE === 'true' || env.hybridLocalMode;
  if (isHybridLocal && isSqliteDb(db) && (await isSqliteSchemaAndSeedReady(db))) {
    console.log('SQLite schema and catalog already initialized; skipping redundant startup seed.');
  } else {
    await seedDatabase();
    console.log('Database migrated & seeded successfully.');
  }

  const app = createApp();
  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(requestedPort, host, () => resolve(srv));
    srv.on('error', reject);
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  console.log(`Ice Cream Shop Kilifi POS API listening on http://${host}:${boundPort}`);

  if (isHybridLocalEnabled()) {
    await recoverInterruptedOutbox().catch(() => 0);
    startHybridSyncLoop(60_000);
  }

  const close = async () => {
    stopHybridSyncLoop();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await getDb().close();
  };

  return { server, port: boundPort, host, close };
}
