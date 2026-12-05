import { createApp } from './app.js';
import { env } from './config/env.js';
import { getDb, setDb } from './db/pool.js';
import { seedDatabase } from './db/seed.js';

async function bootstrap() {
  try {
    if (process.env.USE_EMBEDDED_PG === 'true') {
      const { createEmbeddedPglitePool } = await import('./db/pgliteAdapter.js');
      const localDb = await createEmbeddedPglitePool('./.pglite-data');
      setDb(localDb);
      console.log('Using embedded local PostgreSQL (PGlite) at ./.pglite-data');
    }

    await seedDatabase();
    console.log('Database migrated & seeded successfully.');
  } catch (err) {
    console.error('Database startup migration/seed error:', err);
    process.exit(1);
  }

  const app = createApp();
  const server = app.listen(env.port, () => {
    console.log(`Ice Cream Shop Kilifi POS API listening on port ${env.port}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);
    const forceTimer = setTimeout(() => {
      console.error('Forced shutdown after timeout.');
      process.exit(1);
    }, 10000);
    forceTimer.unref();

    server.close(() => {
      void getDb()
        .close()
        .catch((err) => console.error('Error closing DB pool during shutdown:', err))
        .finally(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        });
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Promise Rejection:', reason);
    shutdown('unhandledRejection');
  });
  process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
    shutdown('uncaughtException');
  });
}

bootstrap();
