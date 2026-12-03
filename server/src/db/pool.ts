import { Pool, PoolClient, QueryResultRow } from 'pg';
import { env } from '../config/env.js';

export interface QueryResult<T extends QueryResultRow = any> {
  rows: T[];
  rowCount: number | null;
}

export interface DbExecutor {
  query<T extends QueryResultRow = any>(text: string, params?: any[]): Promise<QueryResult<T>>;
  exec?(sql: string): Promise<void>;
}

export interface DbPool extends DbExecutor {
  transaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  exec(sql: string): Promise<void>;
}

class PgPoolAdapter implements DbPool {
  private pool: Pool;

  constructor(connectionString: string) {
    const useSsl = env.nodeEnv === 'production' && !connectionString.includes('localhost');
    const sslCa = process.env.PG_SSL_CA?.replace(/\\n/g, '\n');
    const rejectUnauthorized =
      Boolean(sslCa) || process.env.PG_SSL_REJECT_UNAUTHORIZED === 'true';
    this.pool = new Pool({
      connectionString,
      max: Number(process.env.PG_POOL_MAX || 20),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      ssl: useSsl
        ? {
            rejectUnauthorized,
            ...(sslCa ? { ca: sslCa } : {}),
          }
        : undefined,
    });
  }

  async query<T extends QueryResultRow = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
    const res = await this.pool.query<T>(text, params);
    return { rows: res.rows, rowCount: res.rowCount };
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async transaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn({
        query: async <R extends QueryResultRow = any>(text: string, params?: any[]) => {
          const r = await client.query<R>(text, params);
          return { rows: r.rows, rowCount: r.rowCount };
        },
        exec: async (sql: string) => {
          await client.query(sql);
        },
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

let activePool: DbPool | null = null;

export function getDb(): DbPool {
  if (!activePool) {
    activePool = new PgPoolAdapter(env.databaseUrl);
  }
  return activePool;
}

export function setDb(customPool: DbPool): void {
  activePool = customPool;
}
