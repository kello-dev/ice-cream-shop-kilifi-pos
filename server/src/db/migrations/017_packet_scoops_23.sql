-- 017_packet_scoops_23.sql
-- Idempotent migration setting confirmed conversion of 23 scoops per 4L packet
-- for scoop-based categories (Daily Happiness Dose, Exotics, Sorbets)
-- without modifying stock_units, prices, or product names.

UPDATE products p
SET scoops_per_packet = 23,
    updated_at = NOW()
FROM categories c
WHERE c.id = p.category_id
  AND c.name IN ('Daily Happiness Dose', 'Exotics', 'Sorbets')
  AND p.scoops_per_packet IS DISTINCT FROM 23;
