-- 015_product_stock_movements.sql
-- Auditable product-level stock movement ledger for purchases, sales, refunds,
-- manual stock adjustments, and purchase reversals.

CREATE TABLE IF NOT EXISTS product_stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  flavour_id UUID REFERENCES flavours(id) ON DELETE SET NULL,
  movement_type VARCHAR(32) NOT NULL
    CHECK (movement_type IN ('PURCHASE', 'PURCHASE_EDIT', 'PURCHASE_REVERSAL', 'SALE', 'REFUND', 'MANUAL_ADJUSTMENT')),
  quantity_delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  reference_type VARCHAR(40),
  reference_id UUID,
  idempotency_key TEXT UNIQUE,
  reason TEXT,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_product_stock_movements_product_created
  ON product_stock_movements(product_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_product_stock_movements_ref
  ON product_stock_movements(reference_type, reference_id);
