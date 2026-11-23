import { DbExecutor, getDb } from '../db/pool.js';

export interface AuditInput {
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  details?: Record<string, unknown> | null;
  terminalId?: string | null;
}

export async function recordAudit(input: AuditInput, db: DbExecutor = getDb()): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details, terminal_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [
      input.actorId ?? null,
      input.action,
      input.entityType,
      input.entityId ?? null,
      input.details ? JSON.stringify(input.details) : null,
      input.terminalId ?? null,
    ]
  );
}
