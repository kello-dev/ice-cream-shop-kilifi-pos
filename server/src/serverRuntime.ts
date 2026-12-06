import type { Server } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { getDb, setDb } from './db/pool.js';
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
}

export interface RunningServer {
  server: Server;
  port: number;
  host: string;
  close: () => Promise<void>;
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const useEmbeddedPg = options.useEmbeddedPg ?? process.env.USE_EMBEDDED_PG === 'true';
  const pgliteDataDir = options.pgliteDataDir || env.pgliteDataDir;
  const host = options.host || env.host;
  const requestedPort = options.port ?? env.port;

  if (useEmbeddedPg) {
    const { createEmbeddedPglitePool } = await import('./db/pgliteAdapter.js');
    const localDb = await createEmbeddedPglitePool(pgliteDataDir);
    setDb(localDb);
    console.log(`Using embedded local PostgreSQL (PGlite) at ${pgliteDataDir}`);
  }

  await seedDatabase();
  console.log('Database migrated & seeded successfully.');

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
