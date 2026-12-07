import { DbExecutor, isSqliteDb } from '../db/pool.js';

export const MPESA_REF_REGEX = /^[A-Z0-9][A-Z0-9_-]{4,63}$/;

export function normalizeAndValidateMpesaRef(raw: string): string | null {
  const normalized = raw.trim().toUpperCase();
  if (!MPESA_REF_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

export async function lockMpesaRef(tx: DbExecutor, normalizedRef: string): Promise<void> {
  if (isSqliteDb()) return;
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [normalizedRef]);
}

export async function isMpesaRefUsed(
  tx: DbExecutor,
  normalizedRef: string,
  excludePaymentId: string | null = null
): Promise<boolean> {
  const payDup = await tx.query(
    `SELECT id FROM payments
     WHERE (UPPER(TRIM(COALESCE(mpesa_receipt_number, ''))) = $1
            OR UPPER(TRIM(COALESCE(transaction_reference, ''))) = $1)
       AND ($2::uuid IS NULL OR id != $2)
     LIMIT 1`,
    [normalizedRef, excludePaymentId]
  );
  if (payDup.rows[0]) return true;

  const ihDup = await tx.query(
    `SELECT id FROM in_house_settlements
     WHERE UPPER(TRIM(COALESCE(transaction_reference, ''))) = $1
     LIMIT 1`,
    [normalizedRef]
  );
  return Boolean(ihDup.rows[0]);
}
