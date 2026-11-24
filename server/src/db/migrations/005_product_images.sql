-- 005_product_images.sql
-- Assign representative local product images to all seeded products without overwriting
-- any custom image already uploaded by an administrator.

UPDATE products p
SET image_url = m.image_url,
    updated_at = NOW()
FROM (
  VALUES
    ('Daily Happiness Dose', 'Vanilla', '/images/products/vanilla.jpg'),
    ('Daily Happiness Dose', 'Strawberry', '/images/products/strawberry.jpg'),
    ('Daily Happiness Dose', 'Chocolate', '/images/products/chocolate.jpg'),
    ('Exotics', 'Mango', '/images/products/mango.jpg'),
    ('Exotics', 'Banana', '/images/products/banana.jpg'),
    ('Exotics', 'Coconut', '/images/products/coconut.jpg'),
    ('Exotics', 'Peach Melba', '/images/products/peach-melba.jpg'),
    ('Exotics', 'Mint', '/images/products/mint.svg'),
    ('Exotics', 'Coffee', '/images/products/coffee.svg'),
    ('Exotics', 'Pistachio', '/images/products/pistachio.jpg'),
    ('Exotics', 'Blueberry', '/images/products/blueberry.jpg'),
    ('Exotics', 'Pinacolada', '/images/products/pinacolada.jpg'),
    ('Exotics', 'Caramel with nuts', '/images/products/caramel-with-nuts.jpg'),
    ('Exotics', 'Kulfi', '/images/products/kulfi.jpg'),
    ('Exotics', 'Hazelnut', '/images/products/hazelnut.svg'),
    ('Exotics', 'Biskoti', '/images/products/biskoti.svg'),
    ('Exotics', 'Vanilla chocoflakes', '/images/products/vanilla-chocoflakes.svg'),
    ('Exotics', 'Butter scotch', '/images/products/butter-scotch.svg'),
    ('Exotics', 'Salted caramel', '/images/products/salted-caramel.svg'),
    ('Exotics', 'Tutti fruity', '/images/products/tutti-fruity.svg'),
    ('Special desserts', 'Banana Split', '/images/products/banana-split.svg'),
    ('Special desserts', 'Sundae Twist', '/images/products/sundae-twist.svg'),
    ('Special desserts', 'Tutti Fruity', '/images/products/tutti-fruity-dessert.svg'),
    ('Special desserts', 'Big Sundae', '/images/products/big-sundae.svg'),
    ('Sorbets', 'Orange', '/images/products/orange.svg'),
    ('Sorbets', 'Lemon', '/images/products/lemon.svg'),
    ('Sorbets', 'Pineapple', '/images/products/pineapple.svg'),
    ('Milkshakes', 'Medium Milkshake', '/images/products/medium-milkshake.svg')
) AS m(category_name, product_name, image_url)
JOIN categories c ON c.name = m.category_name
WHERE p.category_id = c.id
  AND p.name = m.product_name
  AND (p.image_url IS NULL OR TRIM(p.image_url) = '');
