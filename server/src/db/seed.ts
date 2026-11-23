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

  await db.transaction(async (tx) => {
    // 1. Seed initial Admin user if not present
    const adminHash = await hashPassword(env.seedAdminPassword);
    await tx.query(
      `INSERT INTO users (
        username, full_name, email, password_hash, role, is_active,
        can_manage_products, can_manage_inventory, can_authorize_discounts
      ) VALUES ($1, $2, $3, $4, 'ADMIN', TRUE, TRUE, TRUE, TRUE)
      ON CONFLICT (username) DO NOTHING`,
      [env.seedAdminUsername, env.seedAdminName, 'admin@icecreamshopkilifi.co.ke', adminHash]
    );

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
    for (const flavour of DAILY_FLAVOURS) {
      await tx.query(
        `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price)
         VALUES ($1, $2, $3, 150, 250)
         ON CONFLICT (category_id, name) DO NOTHING`,
        [categoryIds['Daily Happiness Dose'], flavourIds[flavour], flavour]
      );
    }

    for (const flavour of EXOTIC_FLAVOURS) {
      await tx.query(
        `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price)
         VALUES ($1, $2, $3, 200, 300)
         ON CONFLICT (category_id, name) DO NOTHING`,
        [categoryIds['Exotics'], flavourIds[flavour], flavour]
      );
    }

    for (const item of SPECIAL_DESSERTS) {
      await tx.query(
        `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price)
         VALUES ($1, NULL, $2, $3, NULL)
         ON CONFLICT (category_id, name) DO NOTHING`,
        [categoryIds['Special desserts'], item.name, item.price]
      );
    }

    for (const flavour of SORBET_FLAVOURS) {
      await tx.query(
        `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price)
         VALUES ($1, $2, $3, 200, 300)
         ON CONFLICT (category_id, name) DO NOTHING`,
        [categoryIds['Sorbets'], flavourIds[flavour], flavour]
      );
    }

    await tx.query(
      `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price)
       VALUES ($1, NULL, 'Medium Milkshake', 450, NULL)
       ON CONFLICT (category_id, name) DO NOTHING`,
      [categoryIds['Milkshakes']]
    );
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
