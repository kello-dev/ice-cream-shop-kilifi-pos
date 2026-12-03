-- Migration 019: Preserve consumed ORDER discount authorizations when open_orders rows are deleted

ALTER TABLE discount_authorizations
  ADD COLUMN IF NOT EXISTS order_was_bound BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE discount_authorizations
SET order_was_bound = TRUE
WHERE bound_order_id IS NOT NULL AND order_was_bound = FALSE;

DO $$
DECLARE
  c_name TEXT;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'discount_authorizations'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%consumed_at%'
    AND pg_get_constraintdef(oid) LIKE '%bound_order_id%'
  LIMIT 1;

  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE discount_authorizations DROP CONSTRAINT %I', c_name);
  END IF;
END $$;

ALTER TABLE discount_authorizations
  ADD CONSTRAINT chk_discount_auth_order_consumed
  CHECK (
    consumed_at IS NULL OR target_type = 'SALE' OR bound_order_id IS NOT NULL OR order_was_bound = TRUE
  );
