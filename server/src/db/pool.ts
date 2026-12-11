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
  dialect?: 'postgres' | 'sqlite';
  transaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  exec(sql: string): Promise<void>;
}

export function isSqliteDb(db: DbPool = getDb()): boolean {
  return db.dialect === 'sqlite';
}

export interface PgSslConfigOptions {
  nodeEnv?: string;
  pgSslCa?: string;
  pgSslRejectUnauthorized?: string;
  allowRenderInternalSelfSigned?: string;
}

const RENDER_INTERNAL_POSTGRES_HOST = 'dpg-dc2840g8v5cc73brul20-a';

function parseDatabaseUrl(connectionString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('Invalid PostgreSQL connection URL.');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('Invalid PostgreSQL connection URL.');
  }
  return parsed;
}

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

export function isRenderInternalPostgresHost(hostname: string): boolean {
  return hostname.toLowerCase() === RENDER_INTERNAL_POSTGRES_HOST;
}

export function buildPgSslConfig(
  connectionString: string,
  options: PgSslConfigOptions = {}
): { rejectUnauthorized: boolean; ca?: string } | undefined {
  const nodeEnv = options.nodeEnv ?? env.nodeEnv;
  const rawCa = options.pgSslCa ?? process.env.PG_SSL_CA;
  const rawReject = options.pgSslRejectUnauthorized ?? process.env.PG_SSL_REJECT_UNAUTHORIZED;
  const rawAllowRenderInternal =
    options.allowRenderInternalSelfSigned ?? process.env.PG_SSL_ALLOW_RENDER_INTERNAL_SELF_SIGNED;

  const parsedUrl = parseDatabaseUrl(connectionString);
  const isLocal = isLocalHostname(parsedUrl.hostname);

  if (nodeEnv !== 'production') {
    if (rawCa && rawCa.trim()) {
      const normalizedCa = rawCa.replace(/\\n/g, '\n').trim();
      if (!normalizedCa.includes('-----BEGIN CERTIFICATE-----') || !normalizedCa.includes('-----END CERTIFICATE-----')) {
        throw new Error('Invalid PostgreSQL CA certificate configuration.');
      }
      return { rejectUnauthorized: true, ca: normalizedCa };
    }
    return undefined;
  }

  // Production non-local connections must verify server certificates
  if (isLocal) {
    return undefined;
  }

  if (rawReject === 'false') {
    throw new Error(
      'Insecure PostgreSQL TLS configuration: PG_SSL_REJECT_UNAUTHORIZED=false is not permitted in production.'
    );
  }

  const sslMode = parsedUrl.searchParams.get('sslmode')?.toLowerCase();
  if (sslMode === 'disable' || sslMode === 'no-verify' || sslMode === 'allow' || sslMode === 'prefer') {
    throw new Error(
      `Insecure PostgreSQL TLS configuration: sslmode=${sslMode} is not permitted in production.`
    );
  }

  if (rawCa !== undefined) {
    const normalizedCa = rawCa.replace(/\\n/g, '\n').trim();
    if (
      !normalizedCa ||
      !normalizedCa.includes('-----BEGIN CERTIFICATE-----') ||
      !normalizedCa.includes('-----END CERTIFICATE-----')
    ) {
      throw new Error('Invalid PostgreSQL CA certificate configuration.');
    }
    return { rejectUnauthorized: true, ca: normalizedCa };
  }

  if (rawAllowRenderInternal === 'true' && isRenderInternalPostgresHost(parsedUrl.hostname)) {
    return { rejectUnauthorized: false };
  }

  return { rejectUnauthorized: true };
}

class PgPoolAdapter implements DbPool {
  private pool: Pool;

  constructor(connectionString: string) {
    const ssl = buildPgSslConfig(connectionString);
    this.pool = new Pool({
      connectionString,
      max: Number(process.env.PG_POOL_MAX || 20),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      ssl,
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
