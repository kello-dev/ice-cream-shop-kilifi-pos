import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { QueryResultRow } from 'pg';
import { DbExecutor, DbPool, QueryResult } from './pool.js';

interface DbOwnerRecord {
  pid: number;
  startedAt: string;
  dataDir: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

function isPgliteSyntheticPidFile(pidContent: string): boolean {
  const lines = pidContent.split(/\r?\n/);
  const firstLine = (lines[0] || '').trim();
  const secondLine = (lines[1] || '').trim();
  return (firstLine === '-42' || firstLine === '0') && secondLine === '/tmp/pglite/base';
}

function acquireHybridDbOwnership(dataDir: string): string {
  const resolvedDir = path.resolve(dataDir);
  const parentDir = path.dirname(resolvedDir);
  fs.mkdirSync(parentDir, { recursive: true });
  fs.mkdirSync(resolvedDir, { recursive: true });

  const ownerPath = path.join(parentDir, `.kilifi-${path.basename(resolvedDir)}-owner.json`);
  const postmasterPidPath = path.join(resolvedDir, 'postmaster.pid');

  if (fs.existsSync(ownerPath)) {
    let owner: DbOwnerRecord | null = null;
    try {
      owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as DbOwnerRecord;
    } catch {
      throw new Error(
        'Local database owner lockfile is unreadable. Close any running Ice Cream Shop Kilifi POS instance and try again.'
      );
    }

    if (owner && typeof owner.pid === 'number' && owner.pid !== process.pid) {
      if (isPidAlive(owner.pid)) {
        throw new Error(
          `Local database is currently in use by another active POS process (PID ${owner.pid}).`
        );
      }
      console.warn(
        `[pglite] Detected stale POS owner lockfile (PID ${owner.pid} is no longer running). Recovering lock.`
      );
      fs.rmSync(ownerPath, { force: true });
    }
  }

  if (fs.existsSync(postmasterPidPath)) {
    const rawPid = fs.readFileSync(postmasterPidPath, 'utf8');
    if (!isPgliteSyntheticPidFile(rawPid)) {
      throw new Error(
        'Refusing automatic recovery: postmaster.pid does not match PGlite format and may belong to another PostgreSQL instance.'
      );
    }
    console.warn(
      '[pglite] Removing stale PGlite postmaster.pid after verifying no active POS owner process is running.'
    );
    fs.rmSync(postmasterPidPath, { force: true });
  }

  const record: DbOwnerRecord = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    dataDir: resolvedDir,
  };
  fs.writeFileSync(ownerPath, JSON.stringify(record, null, 2), { encoding: 'utf8', flag: 'wx' });
  return ownerPath;
}

export class PglitePoolAdapter implements DbPool {
  constructor(
    private pg: PGlite,
    private ownerLockPath: string | null = null
  ) {}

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
    try {
      await this.pg.close();
    } finally {
      if (this.ownerLockPath) {
        try {
          fs.rmSync(this.ownerLockPath, { force: true });
        } catch {
          // ignore cleanup error
        }
      }
    }
  }
}

export async function createEmbeddedPglitePool(dataDir = './.pglite-data'): Promise<DbPool> {
  const isHybridLocal = process.env.HYBRID_LOCAL_MODE === 'true';
  const ownerLockPath = isHybridLocal ? acquireHybridDbOwnership(dataDir) : null;
  try {
    const pg = new PGlite(dataDir);
    await pg.waitReady;
    return new PglitePoolAdapter(pg, ownerLockPath);
  } catch (err) {
    if (ownerLockPath) {
      try {
        fs.rmSync(ownerLockPath, { force: true });
      } catch {
        // ignore
      }
    }
    throw err;
  }
}
