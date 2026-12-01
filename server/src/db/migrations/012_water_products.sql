-- 012_water_products.sql
-- Forward-only, idempotent migration adding standalone non-flavoured bottled water products
-- with unit-based (bottle) inventory tracking (no ice cream flavour or scoop conversion).

INSERT INTO categories (name, description, has_toppings_option, requires_flavour, sort_order)
VALUES (
  'Beverages & Water',
  'Chilled bottled water – unit-based bottle stock',
  FALSE,
  FALSE,
  6
)
ON CONFLICT (name) DO NOTHING;

INSERT INTO products (
  category_id,
  flavour_id,
  name,
  description,
  image_url,
  base_price,
  toppings_price,
  stock_units,
  low_stock_threshold,
  purchase_unit,
  consumption_unit,
  scoops_per_packet,
  is_active
)
SELECT
  c.id,
  NULL,
  v.name,
  v.description,
  v.image_url,
  v.base_price,
  NULL,
  100,
  15,
  'Bottle',
  'Bottle',
  1,
  TRUE
FROM categories c
CROSS JOIN (
  VALUES
    ('Water 500ml', '500 ml', '/images/products/water-500ml.svg', 50),
    ('Water 1.5L', '1.5 litres', '/images/products/water-1500ml.svg', 100)
) AS v(name, description, image_url, base_price)
WHERE c.name = 'Beverages & Water'
ON CONFLICT (category_id, name) DO NOTHING;
