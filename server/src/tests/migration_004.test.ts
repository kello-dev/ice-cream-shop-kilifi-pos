import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PglitePoolAdapter } from '../db/pgliteAdapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../db/migrations');

describe('Priority 1: Isolated Migration 004 Compatibility & Idempotency', () => {
  let db: PglitePoolAdapter;

  beforeAll(async () => {
    const pg = new PGlite();
    db = new PglitePoolAdapter(pg);
  });

  afterAll(async () => {
    await db.close();
  });

  it('applies 004 over 001-003 with historical data intact, supports all existing payment methods, and is idempotent on re-run', async () => {
    const applySql = async (filename: string) => {
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, filename), 'utf-8');
      await db.exec(sql);
    };

    // 1. Apply pre-004 production schema (001 -> 002 -> 003)
    await applySql('001_initial_schema.sql');
    await applySql('002_recipes_inventory_shifts_split_payments.sql');
    await applySql('003_mpesa_paybill_and_send_money.sql');

    // 2. Seed representative historical production data
    const userRes = await db.query<{ id: string }>(
      `INSERT INTO users (username, full_name, password_hash, role)
       VALUES ('hist_cashier', 'Historical Cashier', 'hash', 'CASHIER')
       RETURNING id`
    );
    const cashierId = userRes.rows[0].id;

    const catRes = await db.query<{ id: string }>(
      `INSERT INTO categories (name, description, has_toppings_option, requires_flavour, sort_order)
       VALUES ('Daily Happiness Dose', 'Classic', TRUE, TRUE, 1)
       RETURNING id`
    );
    const catId = catRes.rows[0].id;

    const flavRes = await db.query<{ id: string }>(
      `INSERT INTO flavours (name) VALUES ('Vanilla') RETURNING id`
    );
    const flavId = flavRes.rows[0].id;

    const prodRes = await db.query<{ id: string }>(
      `INSERT INTO products (category_id, flavour_id, name, base_price, toppings_price, stock_units)
       VALUES ($1, $2, 'Vanilla', 150, 250, 42)
       RETURNING id`,
      [catId, flavId]
    );
    const prodId = prodRes.rows[0].id;

    const historicalPayments: Array<{ method: string; mode?: string }> = [
      { method: 'CASH' },
      { method: 'CARD' },
      { method: 'MPESA' },
      { method: 'MPESA', mode: 'PAYBILL_STK' },
      { method: 'MPESA', mode: 'PAYBILL_MANUAL' },
      { method: 'MPESA', mode: 'SEND_MONEY' },
    ];

    for (let i = 0; i < historicalPayments.length; i++) {
      const hp = historicalPayments[i];
      const saleRes = await db.query<{ id: string }>(
        `INSERT INTO sales (
          receipt_number, client_tx_id, terminal_id, cashier_id,
          subtotal, discount_amount, total_amount, status
        ) VALUES ($1, $2, 'T-HIST', $3, 150, 0, 150, 'COMPLETED')
        RETURNING id`,
        [`HIST-00${i + 1}`, crypto.randomUUID(), cashierId]
      );
      await db.query(
        `INSERT INTO sale_items (
          sale_id, product_id, product_name_snapshot, category_name_snapshot, flavour_id, flavour_name_snapshot,
          has_toppings, quantity, unit_price, line_total
        ) VALUES ($1, $2, 'Vanilla', 'Daily Happiness Dose', $3, 'Vanilla', FALSE, 1, 150, 150)`,
        [saleRes.rows[0].id, prodId, flavId]
      );
      await db.query(
        `INSERT INTO payments (sale_id, method, mpesa_mode, status, amount, transaction_reference)
         VALUES ($1, $2, $3, 'PAID', 150, $4)`,
        [saleRes.rows[0].id, hp.method, hp.mode ?? null, `REF-HIST-${i + 1}`]
      );
    }

    // 3. Execute Migrations 004 through 007
    await applySql('004_client_enhancements.sql');
    await applySql('005_product_images.sql');
    await applySql('006_purchase_idempotency.sql');
    await applySql('007_email_verification_and_recovery.sql');

    // 4. Re-run Migrations 004 through 007 to verify idempotency (must not fail, duplicate, or corrupt)
    await applySql('004_client_enhancements.sql');
    await applySql('005_product_images.sql');
    await applySql('006_purchase_idempotency.sql');
    await applySql('007_email_verification_and_recovery.sql');

    // 5. Verify historical sales and payment records remain intact
    const salesCount = await db.query<{ count: string; total: string }>(
      `SELECT COUNT(*)::text AS count, COALESCE(SUM(total_amount), 0)::text AS total FROM sales`
    );
    expect(Number(salesCount.rows[0].count)).toBe(historicalPayments.length);
    expect(Number(salesCount.rows[0].total)).toBe(historicalPayments.length * 150);

    const paymentsCount = await db.query<{ count: string; total: string }>(
      `SELECT COUNT(*)::text AS count, COALESCE(SUM(amount), 0)::text AS total FROM payments`
    );
    expect(Number(paymentsCount.rows[0].count)).toBe(historicalPayments.length);
    expect(Number(paymentsCount.rows[0].total)).toBe(historicalPayments.length * 150);

    // 6. Verify new columns, tables, indexes, and constraints
    const prodAfter = await db.query<{
      stock_units: string;
      purchase_unit: string;
      consumption_unit: string;
      scoops_per_packet: string;
      image_url: string;
    }>(
      `SELECT stock_units, purchase_unit, consumption_unit, scoops_per_packet, image_url
       FROM products WHERE id = $1`,
      [prodId]
    );
    expect(Number(prodAfter.rows[0].stock_units)).toBe(42);
    expect(prodAfter.rows[0].purchase_unit).toBe('Packet');
    expect(prodAfter.rows[0].consumption_unit).toBe('Scoop');
    expect(Number(prodAfter.rows[0].scoops_per_packet)).toBeGreaterThan(0);
    expect(prodAfter.rows[0].image_url).toBe('/images/products/vanilla.jpg');

    const tablesRes = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('open_orders', 'product_purchases')`
    );
    expect(tablesRes.rows.map((r) => r.table_name).sort()).toEqual([
      'open_orders',
      'product_purchases',
    ]);

    const idxRes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN ('idx_open_orders_status', 'idx_open_orders_cashier', 'idx_product_purchases_product')`
    );
    expect(idxRes.rows.length).toBe(3);

    // 7. Verify existing payment methods & new IN_HOUSE method both remain supported
    for (const np of [...historicalPayments, { method: 'IN_HOUSE' }]) {
      const s = await db.query<{ id: string }>(
        `INSERT INTO sales (
          receipt_number, client_tx_id, terminal_id, cashier_id,
          subtotal, discount_amount, total_amount, status
        ) VALUES ($1, $2, 'T-NEW', $3, 150, 0, 150, 'COMPLETED')
        RETURNING id`,
        [`POST-${np.method}-${np.mode ?? 'STD'}-${crypto.randomUUID().slice(0, 6)}`, crypto.randomUUID(), cashierId]
      );
      await db.query(
        `INSERT INTO payments (sale_id, method, mpesa_mode, status, amount, transaction_reference)
         VALUES ($1, $2, $3, 'PAID', 150, $4)`,
        [s.rows[0].id, np.method, np.mode ?? null, `REF-POST-${crypto.randomUUID().slice(0, 8)}`]
      );
      expect(s.rows[0].id).toBeTruthy();
    }
  }, 30000);
});
