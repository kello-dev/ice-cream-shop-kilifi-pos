-- Forward-only migration: Enforce single open shift per cashier and add hot-path indexes

-- 1. Prevent concurrent double-open shifts per cashier
CREATE UNIQUE INDEX IF NOT EXISTS idx_shifts_one_open_per_cashier
  ON shifts(cashier_id)
  WHERE status = 'OPEN';

-- 2. Indexes on hot query & reporting joins
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity_type_id
  ON audit_logs(entity_type, entity_id);

CREATE INDEX IF NOT EXISTS idx_sale_items_product_id
  ON sale_items(product_id);

CREATE INDEX IF NOT EXISTS idx_sales_shift_id
  ON sales(shift_id);

CREATE INDEX IF NOT EXISTS idx_in_house_settlements_sale_id
  ON in_house_settlements(sale_id);

CREATE INDEX IF NOT EXISTS idx_product_purchases_purchase_date
  ON product_purchases(purchase_date DESC);
