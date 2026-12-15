-- 024_product_selling_options.sql
-- Additive, backward-compatible product-level selling options (Plain & With Toppings).

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS plain_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS toppings_enabled BOOLEAN NOT NULL DEFAULT FALSE;

-- Backfill existing products safely:
-- Products in categories with has_toppings_option=TRUE and a non-null toppings_price
-- preserve both Plain and With Toppings options automatically.
UPDATE products p
SET toppings_enabled = TRUE
FROM categories c
WHERE p.category_id = c.id
  AND p.toppings_price IS NOT NULL
  AND c.has_toppings_option = TRUE
  AND p.toppings_enabled = FALSE;
