-- 011_split_allocations_and_offline_sync.sql
-- Forward-only, idempotent migration for multi-customer split allocations and offline payment idempotency

-- 1. Prevent duplicate payment portion creation during offline/split sync
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS client_payment_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_client_payment_id_unique
  ON payments(client_payment_id)
  WHERE client_payment_id IS NOT NULL;

-- 2. Parent sale -> multi-customer split allocations (Equal, Custom, Item-based)
CREATE TABLE IF NOT EXISTS sale_split_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id UUID NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  client_allocation_id UUID,
  split_mode VARCHAR(24) NOT NULL CHECK (split_mode IN ('EQUAL', 'CUSTOM', 'ITEM_BASED')),
  customer_label VARCHAR(120) NOT NULL,
  allocated_amount NUMERIC(12,2) NOT NULL CHECK (allocated_amount > 0),
  paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PARTIAL', 'PAID', 'REFUNDED')),
  assigned_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sale_split_allocations_sale
  ON sale_split_allocations(sale_id, created_at ASC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sale_split_allocations_client_id
  ON sale_split_allocations(client_allocation_id)
  WHERE client_allocation_id IS NOT NULL;
