import { createApp } from './app.js';
import { env } from './config/env.js';
import { setDb } from './db/pool.js';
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
  app.listen(env.port, () => {
    console.log(`Ice Cream Shop Kilifi POS API listening on port ${env.port}`);
  });
}

bootstrap();
