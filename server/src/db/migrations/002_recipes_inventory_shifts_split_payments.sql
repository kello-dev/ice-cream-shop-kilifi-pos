-- Ice Cream Shop Kilifi - Enhancement Migration 002:
-- Recipes, Versioning, Ingredient Inventory, Suppliers & Purchases, Wastage, Shifts, Split Payments

-- 1. Extend users with granular Manager permissions
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS can_manage_recipes BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS can_manage_suppliers_purchases BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS can_manage_shifts BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE users
SET can_manage_recipes = TRUE,
    can_manage_suppliers_purchases = TRUE,
    can_manage_shifts = TRUE
WHERE role = 'ADMIN';

-- 2. Extend products with description & image_url
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS image_url TEXT;

-- 3. Suppliers
CREATE TABLE IF NOT EXISTS suppliers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(140) NOT NULL UNIQUE,
  contact_person VARCHAR(120),
  phone VARCHAR(40),
  email VARCHAR(160),
  address TEXT,
  notes TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Ingredients Inventory
CREATE TABLE IF NOT EXISTS ingredients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sku VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL UNIQUE,
  description TEXT,
  category VARCHAR(64) NOT NULL DEFAULT 'General',
  supplier_id UUID REFERENCES suppliers(id) ON DELETE SET NULL,
  purchase_unit VARCHAR(32) NOT NULL,
  consumption_unit VARCHAR(32) NOT NULL,
  pack_size NUMERIC(12,4) NOT NULL DEFAULT 1 CHECK (pack_size > 0),
  conversion_factor NUMERIC(14,6) NOT NULL DEFAULT 1 CHECK (conversion_factor > 0),
  purchase_cost NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (purchase_cost >= 0),
  current_stock NUMERIC(14,4) NOT NULL DEFAULT 0,
  reorder_level NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  expiry_date DATE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Recipes & Versions
CREATE TABLE IF NOT EXISTS recipes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(140) NOT NULL,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  active_version_id UUID,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS recipe_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipe_id UUID NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  version_number INT NOT NULL,
  servings_yield NUMERIC(10,4) NOT NULL DEFAULT 1 CHECK (servings_yield > 0),
  instructions TEXT,
  total_recipe_cost NUMERIC(12,4) NOT NULL DEFAULT 0,
  cost_per_serving NUMERIC(12,4) NOT NULL DEFAULT 0,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (recipe_id, version_number)
);

CREATE TABLE IF NOT EXISTS recipe_version_ingredients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipe_version_id UUID NOT NULL REFERENCES recipe_versions(id) ON DELETE CASCADE,
  ingredient_id UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  quantity NUMERIC(12,4) NOT NULL CHECK (quantity > 0),
  unit VARCHAR(32) NOT NULL,
  unit_cost_snapshot NUMERIC(12,6) NOT NULL DEFAULT 0,
  line_cost NUMERIC(12,4) NOT NULL DEFAULT 0
);

-- 6. Purchase Orders & Goods Receipts
CREATE TABLE IF NOT EXISTS purchase_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  po_number VARCHAR(64) NOT NULL UNIQUE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  status VARCHAR(24) NOT NULL DEFAULT 'ORDERED'
    CHECK (status IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED')),
  notes TEXT,
  total_estimated_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_order_id UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  ingredient_id UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  ordered_qty NUMERIC(12,4) NOT NULL CHECK (ordered_qty > 0),
  received_qty NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  unit_cost NUMERIC(12,4) NOT NULL CHECK (unit_cost >= 0)
);

CREATE TABLE IF NOT EXISTS goods_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_order_id UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  receipt_reference VARCHAR(120),
  notes TEXT,
  received_by UUID REFERENCES users(id) ON DELETE SET NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Ingredient Stock Movements (Deductions, Reversals, Purchases, Wastage, Adjustments)
CREATE TABLE IF NOT EXISTS ingredient_stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ingredient_id UUID NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  movement_type VARCHAR(32) NOT NULL CHECK (
    movement_type IN (
      'PURCHASE_RECEIPT',
      'SALE_DEDUCTION',
      'SALE_REVERSAL',
      'WASTAGE_EXPIRED',
      'WASTAGE_SPOILED',
      'WASTAGE_PREP',
      'WASTAGE_DAMAGED',
      'STOCK_COUNT_ADJUSTMENT',
      'MANUAL_ADJUSTMENT'
    )
  ),
  quantity_delta NUMERIC(14,4) NOT NULL,
  unit_cost_snapshot NUMERIC(12,6) NOT NULL DEFAULT 0,
  balance_after NUMERIC(14,4) NOT NULL,
  reason TEXT,
  sale_id UUID REFERENCES sales(id) ON DELETE SET NULL,
  sale_item_id UUID REFERENCES sale_items(id) ON DELETE SET NULL,
  goods_receipt_id UUID REFERENCES goods_receipts(id) ON DELETE SET NULL,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  terminal_id VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Cashier Shifts & Cash Movements
CREATE TABLE IF NOT EXISTS shifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cashier_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  terminal_id VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'RECONCILED')),
  opening_float NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  actual_closing_cash NUMERIC(12,2),
  expected_closing_cash NUMERIC(12,2),
  cash_variance NUMERIC(12,2),
  closing_notes TEXT,
  reconciled_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reconciled_at TIMESTAMPTZ,
  reconciliation_notes TEXT
);

CREATE TABLE IF NOT EXISTS shift_cash_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id UUID NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  type VARCHAR(16) NOT NULL CHECK (type IN ('PAYOUT', 'WITHDRAWAL', 'FLOAT_TOPUP')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  reason TEXT NOT NULL,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Link sales & sale_items to shifts & recipe versions
ALTER TABLE sales
  ADD COLUMN IF NOT EXISTS shift_id UUID REFERENCES shifts(id) ON DELETE SET NULL;

ALTER TABLE sale_items
  ADD COLUMN IF NOT EXISTS recipe_version_id UUID REFERENCES recipe_versions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS recipe_cost_per_serving_snapshot NUMERIC(12,4);

CREATE INDEX IF NOT EXISTS idx_ingredients_sku ON ingredients(sku);
CREATE INDEX IF NOT EXISTS idx_recipes_product_id ON recipes(product_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_ingredient ON ingredient_stock_movements(ingredient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_sale ON ingredient_stock_movements(sale_id);
CREATE INDEX IF NOT EXISTS idx_shifts_cashier_status ON shifts(cashier_id, status);
