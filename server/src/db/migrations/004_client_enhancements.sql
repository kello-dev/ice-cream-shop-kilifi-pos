-- Ice Cream Shop Kilifi - Forward-Only Migration 004:
-- 1. Product Packet-to-Scoop Conversion & Product Purchases
-- 2. IN_HOUSE Payment Method & Settlement Tracking
-- 3. Multiple Open Orders / Order Queue Management

-- 1. Extend products with configurable packet-to-scoop conversion
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS purchase_unit VARCHAR(32) NOT NULL DEFAULT 'Packet',
  ADD COLUMN IF NOT EXISTS consumption_unit VARCHAR(32) NOT NULL DEFAULT 'Scoop',
  ADD COLUMN IF NOT EXISTS scoops_per_packet NUMERIC(12,4) NOT NULL DEFAULT 1 CHECK (scoops_per_packet > 0),
  ADD COLUMN IF NOT EXISTS last_purchase_cost NUMERIC(12,4) DEFAULT 0;

CREATE TABLE IF NOT EXISTS product_purchases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  supplier_id UUID REFERENCES suppliers(id) ON DELETE SET NULL,
  packets_purchased NUMERIC(12,4) NOT NULL CHECK (packets_purchased > 0),
  scoops_per_packet_snapshot NUMERIC(12,4) NOT NULL CHECK (scoops_per_packet_snapshot > 0),
  total_scoops_received INT NOT NULL CHECK (total_scoops_received > 0),
  total_cost NUMERIC(12,2) NOT NULL CHECK (total_cost >= 0),
  cost_per_scoop NUMERIC(12,4) NOT NULL CHECK (cost_per_scoop >= 0),
  purchase_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes TEXT,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_product_purchases_product ON product_purchases(product_id, purchase_date DESC);

-- 2. Extend payments.method to support IN_HOUSE and track person & settlement
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check;
ALTER TABLE payments
  ADD CONSTRAINT payments_method_check
  CHECK (method IN ('CASH', 'MPESA', 'CARD', 'IN_HOUSE'));

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS in_house_person VARCHAR(140),
  ADD COLUMN IF NOT EXISTS in_house_settled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS in_house_settled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS in_house_settled_method VARCHAR(16),
  ADD COLUMN IF NOT EXISTS in_house_settled_by UUID REFERENCES users(id) ON DELETE SET NULL;

-- 3. Multiple Open Orders / Order Queue
CREATE TABLE IF NOT EXISTS open_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_reference VARCHAR(64) NOT NULL UNIQUE,
  customer_label VARCHAR(120),
  terminal_id VARCHAR(64) NOT NULL,
  cashier_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status VARCHAR(16) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'HELD', 'COMPLETED', 'CANCELLED')),
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  subtotal NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  discount_reason TEXT,
  discount_authorized_by UUID REFERENCES users(id) ON DELETE SET NULL,
  total_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  completed_sale_id UUID REFERENCES sales(id) ON DELETE SET NULL,
  cancelled_by UUID REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason TEXT,
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_open_orders_status ON open_orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_open_orders_cashier ON open_orders(cashier_id, status);
