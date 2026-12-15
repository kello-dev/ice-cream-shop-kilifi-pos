import { fileURLToPath } from 'node:url';
import { env } from '../config/env.js';
import { hashPassword } from '../utils/password.js';
import { DbPool, getDb } from './pool.js';
import { runMigrations } from './migrate.js';

const DAILY_FLAVOURS = ['Vanilla', 'Strawberry', 'Chocolate'];

const EXOTIC_FLAVOURS = [
  'Mango',
  'Banana',
  'Coconut',
  'Peach Melba',
  'Mint',
  'Coffee',
  'Pistachio',
  'Blueberry',
  'Pinacolada',
  'Caramel with nuts',
  'Kulfi',
  'Hazelnut',
  'Biskoti',
  'Vanilla chocoflakes',
  'Butter scotch',
  'Salted caramel',
  'Tutti fruity',
];

const SORBET_FLAVOURS = ['Orange', 'Lemon', 'Pineapple'];

const SPECIAL_DESSERTS = [
  { name: 'Banana Split', price: 500 },
  { name: 'Sundae Twist', price: 550 },
  { name: 'Tutti Fruity', price: 500 },
  { name: 'Big Sundae', price: 1000 },
];

export async function seedDatabase(db: DbPool = getDb()): Promise<void> {
  await runMigrations(db);

  const isHybridLocal = process.env.HYBRID_LOCAL_MODE === 'true' || env.hybridLocalMode;

  await db.transaction(async (tx) => {
    // 1. Seed initial Admin user in central server mode only.
    // Hybrid local desktop nodes obtain authorized accounts via central device enrollment & sync.
    if (!isHybridLocal) {
      const adminHash = await hashPassword(env.seedAdminPassword);
      await tx.query(
        `INSERT INTO users (
          username, full_name, email, email_verified, email_verified_at, password_hash, role, is_active,
          can_manage_products, can_manage_inventory, can_authorize_discounts
        ) VALUES ($1, $2, $3, TRUE, NOW(), $4, 'ADMIN', TRUE, TRUE, TRUE, TRUE)
        ON CONFLICT (username) DO NOTHING`,
        [env.seedAdminUsername, env.seedAdminName, 'admin@icecreamshopkilifi.co.ke', adminHash]
      );
    }

    // 2. Seed default shop settings
    await tx.query(
      `INSERT INTO settings (key, value) VALUES
        ('shop_info', $1::jsonb),
        ('tax_config', $2::jsonb)
      ON CONFLICT (key) DO NOTHING`,
      [
        JSON.stringify({
          name: 'Ice Cream Shop Kilifi',
          tagline: 'Scoops of Happiness, Sweet Memories.',
          currency: 'KSh',
          address: 'Kilifi, Kenya',
          phone: '',
        }),
        JSON.stringify({
          rate: 0,
          inclusive: true,
          label: 'VAT',
        }),
      ]
    );

    if (isHybridLocal) {
      return;
    }

    // 3. Seed Categories
    const categoriesData = [
      {
        name: 'Daily Happiness Dose',
        description: 'Classic everyday favourites – Plain KSh 150 / With Toppings KSh 250',
        hasToppings: true,
        requiresFlavour: true,
        sortOrder: 1,
      },
      {
        name: 'Exotics',
        description: 'Signature exotic scoops – Plain KSh 200 / With Toppings KSh 300',
        hasToppings: true,
        requiresFlavour: true,
        sortOrder: 2,
      },
      {
        name: 'Special desserts',
        description: 'Crafted sundaes and signature bowls',
        hasToppings: false,
        requiresFlavour: false,
        sortOrder: 3,
      },
      {
        name: 'Sorbets',
        description: 'Refreshing fruit sorbets – Plain KSh 200 / With Toppings KSh 300',
        hasToppings: true,
        requiresFlavour: true,
        sortOrder: 4,
      },
      {
        name: 'Milkshakes',
        description: 'Creamy medium milkshakes in any menu flavour – KSh 450',
        hasToppings: false,
        requiresFlavour: true,
        sortOrder: 5,
      },
      {
        name: 'Beverages & Water',
        description: 'Chilled bottled water – unit-based bottle stock',
        hasToppings: false,
        requiresFlavour: false,
        sortOrder: 6,
      },
    ];

    const categoryIds: Record<string, string> = {};
    for (const cat of categoriesData) {
      const res = await tx.query<{ id: string }>(
        `INSERT INTO categories (name, description, has_toppings_option, requires_flavour, sort_order)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (name) DO UPDATE SET
           description = EXCLUDED.description,
           has_toppings_option = EXCLUDED.has_toppings_option,
           requires_flavour = EXCLUDED.requires_flavour,
           sort_order = EXCLUDED.sort_order
         RETURNING id`,
        [cat.name, cat.description, cat.hasToppings, cat.requiresFlavour, cat.sortOrder]
      );
      categoryIds[cat.name] = res.rows[0].id;
    }

    // 4. Seed All Flavours
    const allFlavours = [...DAILY_FLAVOURS, ...EXOTIC_FLAVOURS, ...SORBET_FLAVOURS];
    const flavourIds: Record<string, string> = {};
    for (const name of allFlavours) {
      const res = await tx.query<{ id: string }>(
        `INSERT INTO flavours (name)
         VALUES ($1)
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [name]
      );
      flavourIds[name] = res.rows[0].id;
    }

    // 5. Seed Products per Category (exact menu items & prices)
    const PRODUCT_IMAGES: Record<string, string> = {
      'Daily Happiness Dose:Vanilla': '/images/products/vanilla.jpg',
      'Daily Happiness Dose:Strawberry': '/images/products/strawberry.jpg',
      'Daily Happiness Dose:Chocolate': '/images/products/chocolate.jpg',
      'Exotics:Mango': '/images/products/mango.jpg',
      'Exotics:Banana': '/images/products/banana.jpg',
      'Exotics:Coconut': '/images/products/coconut.jpg',
      'Exotics:Peach Melba': '/images/products/peach-melba.jpg',
      'Exotics:Mint': '/images/products/mint.svg',
      'Exotics:Coffee': '/images/products/coffee.svg',
      'Exotics:Pistachio': '/images/products/pistachio.jpg',
      'Exotics:Blueberry': '/images/products/blueberry.jpg',
      'Exotics:Pinacolada': '/images/products/pinacolada.jpg',
      'Exotics:Caramel with nuts': '/images/products/caramel-with-nuts.jpg',
      'Exotics:Kulfi': '/images/products/kulfi.jpg',
      'Exotics:Hazelnut': '/images/products/hazelnut.svg',
      'Exotics:Biskoti': '/images/products/biskoti.svg',
      'Exotics:Vanilla chocoflakes': '/images/products/vanilla-chocoflakes.svg',
      'Exotics:Butter scotch': '/images/products/butter-scotch.svg',
      'Exotics:Salted caramel': '/images/products/salted-caramel.svg',
      'Exotics:Tutti fruity': '/images/products/tutti-fruity.svg',
      'Special desserts:Banana Split': '/images/products/banana-split.svg',
      'Special desserts:Sundae Twist': '/images/products/sundae-twist.svg',
      'Special desserts:Tutti Fruity': '/images/products/tutti-fruity-dessert.svg',
      'Special desserts:Big Sundae': '/images/products/big-sundae.svg',
      'Sorbets:Orange': '/images/products/orange.svg',
      'Sorbets:Lemon': '/images/products/lemon.svg',
      'Sorbets:Pineapple': '/images/products/pineapple.svg',
      'Milkshakes:Medium Milkshake': '/images/products/medium-milkshake.svg',
    };

    for (const flavour of DAILY_FLAVOURS) {
      await tx.query(
        `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price, plain_enabled, toppings_enabled, image_url, purchase_unit, consumption_unit, scoops_per_packet)
         VALUES ($1, $2, $3, 150, 250, TRUE, TRUE, $4, 'Packet', 'Scoop', 23)
         ON CONFLICT (category_id, name) DO UPDATE SET
           image_url = COALESCE(NULLIF(TRIM(products.image_url), ''), EXCLUDED.image_url)`,
        [categoryIds['Daily Happiness Dose'], flavourIds[flavour], flavour, PRODUCT_IMAGES[`Daily Happiness Dose:${flavour}`] ?? null]
      );
    }

    for (const flavour of EXOTIC_FLAVOURS) {
      await tx.query(
        `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price, plain_enabled, toppings_enabled, image_url, purchase_unit, consumption_unit, scoops_per_packet)
         VALUES ($1, $2, $3, 200, 300, TRUE, TRUE, $4, 'Packet', 'Scoop', 23)
         ON CONFLICT (category_id, name) DO UPDATE SET
           image_url = COALESCE(NULLIF(TRIM(products.image_url), ''), EXCLUDED.image_url)`,
        [categoryIds['Exotics'], flavourIds[flavour], flavour, PRODUCT_IMAGES[`Exotics:${flavour}`] ?? null]
      );
    }

    for (const item of SPECIAL_DESSERTS) {
      await tx.query(
        `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price, image_url, purchase_unit, consumption_unit, scoops_per_packet)
         VALUES ($1, NULL, $2, $3, NULL, $4, 'Serving', 'Serving', 1)
         ON CONFLICT (category_id, name) DO UPDATE SET
           image_url = COALESCE(NULLIF(TRIM(products.image_url), ''), EXCLUDED.image_url)`,
        [categoryIds['Special desserts'], item.name, item.price, PRODUCT_IMAGES[`Special desserts:${item.name}`] ?? null]
      );
    }

    for (const flavour of SORBET_FLAVOURS) {
      await tx.query(
        `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price, plain_enabled, toppings_enabled, image_url, purchase_unit, consumption_unit, scoops_per_packet)
         VALUES ($1, $2, $3, 200, 300, TRUE, TRUE, $4, 'Packet', 'Scoop', 23)
         ON CONFLICT (category_id, name) DO UPDATE SET
           image_url = COALESCE(NULLIF(TRIM(products.image_url), ''), EXCLUDED.image_url)`,
        [categoryIds['Sorbets'], flavourIds[flavour], flavour, PRODUCT_IMAGES[`Sorbets:${flavour}`] ?? null]
      );
    }

    await tx.query(
      `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price, image_url, purchase_unit, consumption_unit, scoops_per_packet)
       VALUES ($1, NULL, 'Medium Milkshake', 450, NULL, $2, 'Serving', 'Serving', 1)
       ON CONFLICT (category_id, name) DO UPDATE SET
         image_url = COALESCE(NULLIF(TRIM(products.image_url), ''), EXCLUDED.image_url)`,
      [categoryIds['Milkshakes'], PRODUCT_IMAGES['Milkshakes:Medium Milkshake']]
    );

    const waterProducts = [
      {
        name: 'Water 500ml',
        description: '500 ml',
        price: 50,
        image: '/images/products/water-500ml.svg',
      },
      {
        name: 'Water 1.5L',
        description: '1.5 litres',
        price: 100,
        image: '/images/products/water-1500ml.svg',
      },
    ];
    for (const w of waterProducts) {
      await tx.query(
        `INSERT INTO products (
           category_id, flavour_id, name, description, base_price, toppings_price,
           image_url, purchase_unit, consumption_unit, scoops_per_packet
         )
         VALUES ($1, NULL, $2, $3, $4, NULL, $5, 'Bottle', 'Bottle', 1)
         ON CONFLICT (category_id, name) DO UPDATE SET
           description = COALESCE(NULLIF(TRIM(products.description), ''), EXCLUDED.description),
           image_url = COALESCE(NULLIF(TRIM(products.image_url), ''), EXCLUDED.image_url)`,
        [categoryIds['Beverages & Water'], w.name, w.description, w.price, w.image]
      );
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  seedDatabase()
    .then(() => {
      console.log('Seed completed successfully for Ice Cream Shop Kilifi.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exit(1);
    });
}
