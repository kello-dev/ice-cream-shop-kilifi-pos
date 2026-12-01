-- 013_opening_stock_snapshots.sql
-- Stores opening-stock snapshots recorded before clearing purchase/operational history
-- so physical stock quantities are preserved and auditable.

CREATE TABLE IF NOT EXISTS opening_stock_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_reason TEXT NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  stock_units INTEGER NOT NULL,
  purchase_unit TEXT,
  consumption_unit TEXT,
  scoops_per_packet NUMERIC(12,4),
  recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_opening_stock_snapshots_recorded_at
  ON opening_stock_snapshots(recorded_at DESC);
