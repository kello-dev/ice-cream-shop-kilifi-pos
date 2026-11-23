import { PGlite } from '@electric-sql/pglite';
import { QueryResultRow } from 'pg';
import { DbExecutor, DbPool, QueryResult } from './pool.js';

export class PglitePoolAdapter implements DbPool {
  constructor(private pg: PGlite) {}

  async query<T extends QueryResultRow = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
    const res = await this.pg.query<T>(text, params);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  }

  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
  }

  async transaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (tx) => {
      return fn({
        query: async <R extends QueryResultRow = any>(text: string, params?: any[]) => {
          const res = await tx.query<R>(text, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        exec: async (sql: string) => {
          await tx.exec(sql);
        },
      });
    });
  }

  async close(): Promise<void> {
    await this.pg.close();
  }
}

export async function createEmbeddedPglitePool(dataDir = './.pglite-data'): Promise<DbPool> {
  const pg = new PGlite(dataDir);
  return new PglitePoolAdapter(pg);
}
