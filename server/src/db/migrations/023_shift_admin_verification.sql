-- 023_shift_admin_verification.sql
-- Additive, backward-compatible schema support for Admin shift verification and approval.

DO $$
DECLARE
  con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  WHERE t.relname = 'shifts'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%status%'
    AND pg_get_constraintdef(c.oid) NOT LIKE '%PENDING_ADMIN_APPROVAL%';

  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE shifts DROP CONSTRAINT %I', con_name);
  END IF;
END $$;

ALTER TABLE shifts
  ALTER COLUMN status TYPE VARCHAR(32);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'shifts'
      AND c.conname = 'shifts_status_check'
  ) THEN
    ALTER TABLE shifts
      ADD CONSTRAINT shifts_status_check
      CHECK (status IN ('OPEN', 'PENDING_ADMIN_APPROVAL', 'CLOSED', 'RECONCILED', 'REJECTED'));
  END IF;
END $$;

ALTER TABLE shifts
  ADD COLUMN IF NOT EXISTS approval_status VARCHAR(32),
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS approval_notes TEXT,
  ADD COLUMN IF NOT EXISTS rejected_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS cash_sales_total NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS cash_refunds_total NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS cash_movements_net NUMERIC(12,2);

CREATE INDEX IF NOT EXISTS idx_shifts_status_opened ON shifts(status, opened_at DESC);
