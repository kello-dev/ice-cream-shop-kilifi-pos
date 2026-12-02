-- 016_product_units_serving.sql
-- Idempotent migration setting unit 'Serving' (1:1) for Medium Milkshake and Special desserts
-- without modifying stock_units, base_price, toppings_price, or product names.

UPDATE products p
SET purchase_unit = 'Serving',
    consumption_unit = 'Serving',
    scoops_per_packet = 1,
    updated_at = NOW()
FROM categories c
WHERE c.id = p.category_id
  AND c.name IN ('Milkshakes', 'Special desserts')
  AND (
    p.purchase_unit IS DISTINCT FROM 'Serving'
    OR p.consumption_unit IS DISTINCT FROM 'Serving'
    OR p.scoops_per_packet IS DISTINCT FROM 1
  );
