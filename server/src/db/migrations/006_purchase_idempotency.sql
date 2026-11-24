-- 006_purchase_idempotency.sql
-- Prevent duplicate stock purchase submissions via optional client_purchase_id.

ALTER TABLE product_purchases
  ADD COLUMN IF NOT EXISTS client_purchase_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_product_purchases_client_id
  ON product_purchases(client_purchase_id)
  WHERE client_purchase_id IS NOT NULL;
