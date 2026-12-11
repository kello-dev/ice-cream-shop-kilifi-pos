import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { QueryResultRow } from 'pg';
import { DbExecutor, DbPool, QueryResult } from './pool.js';
import { translatePgSqlToSqlite } from './sqlDialect.js';

const BOOLEAN_COLUMNS = new Set([
  'is_active',
  'email_verified',
  'has_toppings_option',
  'requires_flavour',
  'has_toppings',
  'created_offline',
  'in_house_settled',
  'can_manage_products',
  'can_manage_inventory',
  'can_authorize_discounts',
  'can_manage_recipes',
  'can_manage_suppliers_purchases',
  'can_manage_shifts',
  'order_was_bound',
  'in_stock',
]);

const JSON_COLUMNS = new Set([
  'value',
  'payload_json',
  'items',
  'assigned_items',
  'details',
  'raw_callback',
  'raw_payload',
  'metadata',
  'provider_payload',
]);

function normalizeParam(val: any): string | number | bigint | Uint8Array | null {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val) || (typeof val === 'object' && !(val instanceof Uint8Array))) {
    return JSON.stringify(val);
  }
  return val;
}

function hydrateRow<T = any>(rawRow: Record<string, any>): T {
  const row: Record<string, any> = {};
  for (const [k, v] of Object.entries(rawRow)) {
    if (BOOLEAN_COLUMNS.has(k) && (v === 0 || v === 1)) {
      row[k] = v === 1;
    } else if (JSON_COLUMNS.has(k) && typeof v === 'string') {
      try {
        row[k] = JSON.parse(v);
      } catch {
        row[k] = v;
      }
    } else {
      row[k] = v;
    }
  }
  return row as T;
}

function shouldReturnRows(sqliteSql: string): boolean {
  const upper = sqliteSql.trimStart().toUpperCase();
  return (
    upper.startsWith('SELECT') ||
    upper.startsWith('WITH') ||
    upper.startsWith('PRAGMA') ||
    /\bRETURNING\b/i.test(sqliteSql)
  );
}

export class SqlitePoolAdapter implements DbPool {
  public readonly dialect = 'sqlite' as const;
  private savepointSeq = 0;
  private txDepth = 0;
  private txMutex: Promise<void> = Promise.resolve();
  private txContext = new AsyncLocalStorage<boolean>();

  constructor(private db: DatabaseSync) {}

  private runQuery<T extends QueryResultRow = QueryResultRow>(text: string, params: any[] = []): QueryResult<T> {
    const sqliteSql = translatePgSqlToSqlite(text);
    const boundParams = params.map(normalizeParam);
    const stmt = this.db.prepare(sqliteSql);

    if (shouldReturnRows(sqliteSql)) {
      const rawRows = stmt.all(...boundParams) as Record<string, any>[];
      return {
        rows: rawRows.map((r) => hydrateRow<T>(r)),
        rowCount: rawRows.length,
      };
    }

    const res = stmt.run(...boundParams);
    return {
      rows: [],
      rowCount: Number(res.changes ?? 0),
    };
  }

  async query<T extends QueryResultRow = QueryResultRow>(text: string, params?: any[]): Promise<QueryResult<T>> {
    return this.runQuery<T>(text, params);
  }

  async exec(sql: string): Promise<void> {
    const sqliteSql = translatePgSqlToSqlite(sql);
    this.db.exec(sqliteSql);
  }

  async transaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T> {
    if (this.txContext.getStore()) {
      return this.runInTransaction(fn);
    }

    let release!: () => void;
    const prev = this.txMutex;
    this.txMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    try {
      return await this.txContext.run(true, () => this.runInTransaction(fn));
    } finally {
      release();
    }
  }

  private async runInTransaction<T>(fn: (client: DbExecutor) => Promise<T>): Promise<T> {
    const isOuter = this.txDepth === 0;
    const spName = `sp_${++this.savepointSeq}`;

    if (isOuter) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${spName}`);
    }
    this.txDepth += 1;

    const txExecutor: DbExecutor = {
      query: async <R extends QueryResultRow = QueryResultRow>(text: string, params?: any[]) =>
        this.runQuery<R>(text, params),
      exec: async (sql: string) => {
        const sqliteSql = translatePgSqlToSqlite(sql);
        this.db.exec(sqliteSql);
      },
    };

    try {
      const result = await fn(txExecutor);
      if (isOuter) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      }
      return result;
    } catch (err) {
      try {
        if (isOuter) {
          this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          this.db.exec(`RELEASE SAVEPOINT ${spName}`);
        }
      } catch {
        // ignore rollback cleanup error
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  async close(): Promise<void> {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // ignore if already closed or read-only
    }
    this.db.close();
  }
}

export function registerSqliteUdfs(db: DatabaseSync): void {
  db.function('gen_random_uuid', { deterministic: false }, () => crypto.randomUUID());
  db.function('NOW', { deterministic: false }, () => new Date().toISOString());
  db.function('GREATEST', { deterministic: true, varargs: true }, (...args: any[]) => {
    const nums = args.filter((a) => a !== null && a !== undefined).map(Number);
    return nums.length ? Math.max(...nums) : null;
  });
  db.function('LEAST', { deterministic: true, varargs: true }, (...args: any[]) => {
    const nums = args.filter((a) => a !== null && a !== undefined).map(Number);
    return nums.length ? Math.min(...nums) : null;
  });
  db.function('POWER', { deterministic: true }, (a: any, b: any) => Math.pow(Number(a), Number(b)));
}

export async function createEmbeddedSqlitePool(dbPath: string): Promise<DbPool> {
  const resolvedPath = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  registerSqliteUdfs(db);

  return new SqlitePoolAdapter(db);
}
