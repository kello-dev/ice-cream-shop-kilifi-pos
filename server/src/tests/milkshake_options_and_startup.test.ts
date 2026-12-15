import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  formatSellingOptionButtonLabel,
  getSellingOptionLabel,
  getSellingOptionLabels,
  isMilkshakeCategory,
} from '../../../client/src/utils/sellingOptions.js';
import { createEmbeddedSqlitePool } from '../db/sqliteAdapter.js';
import { isSqliteSchemaAndSeedReady } from '../db/sqliteSchema.js';
import { seedDatabase } from '../db/seed.js';
import { DbPool } from '../db/pool.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');

describe('Task 1 & 2: Milkshake Selling Option Labels and Long-Dash Removal', () => {
  it('uses Small and Large only for Milkshakes category', () => {
    expect(isMilkshakeCategory('Milkshakes')).toBe(true);
    expect(isMilkshakeCategory('milkshake')).toBe(true);
    expect(isMilkshakeCategory('Water')).toBe(false);
    expect(isMilkshakeCategory('Beverages & Water')).toBe(false);
    expect(isMilkshakeCategory('Scoops')).toBe(false);
    expect(isMilkshakeCategory(null)).toBe(false);

    expect(getSellingOptionLabels('Milkshakes')).toEqual({
      option1: 'Small',
      option2: 'Large',
    });
    expect(getSellingOptionLabel('Milkshakes', false)).toBe('Small');
    expect(getSellingOptionLabel('Milkshakes', true)).toBe('Large');
  });

  it('retains Plain and With Toppings for Ice Cream and non-milkshake categories', () => {
    expect(getSellingOptionLabels('Scoops')).toEqual({
      option1: 'Plain',
      option2: 'With Toppings',
    });
    expect(getSellingOptionLabels('Sundaes')).toEqual({
      option1: 'Plain',
      option2: 'With Toppings',
    });
    expect(getSellingOptionLabels('Beverages & Water')).toEqual({
      option1: 'Plain',
      option2: 'With Toppings',
    });
    expect(getSellingOptionLabel('Scoops', false)).toBe('Plain');
    expect(getSellingOptionLabel('Scoops', true)).toBe('With Toppings');
  });

  it('formats selling option button labels with a space instead of long dash', () => {
    const smallBtn = formatSellingOptionButtonLabel('Milkshakes', false, 200);
    const largeBtn = formatSellingOptionButtonLabel('Milkshakes', true, 400);
    const plainBtn = formatSellingOptionButtonLabel('Scoops', false, 150);
    const toppingsBtn = formatSellingOptionButtonLabel('Scoops', true, 250);
    const waterBtn = formatSellingOptionButtonLabel('Beverages & Water', false, 100);

    expect(smallBtn).toBe('Small KSh 200');
    expect(largeBtn).toBe('Large KSh 400');
    expect(plainBtn).toBe('Plain KSh 150');
    expect(toppingsBtn).toBe('With Toppings KSh 250');
    expect(waterBtn).toBe('Plain KSh 100');

    for (const label of [smallBtn, largeBtn, plainBtn, toppingsBtn, waterBtn]) {
      expect(label).not.toContain('—');
    }
  });

  it('contains no long dash separating selling-option labels from prices in POS and ReceiptModal', async () => {
    const posSrc = await fs.readFile(path.join(ROOT_DIR, 'client/src/pages/PosPage.tsx'), 'utf8');
    const receiptSrc = await fs.readFile(
      path.join(ROOT_DIR, 'client/src/components/ReceiptModal.tsx'),
      'utf8'
    );
    const catalogSrc = await fs.readFile(
      path.join(ROOT_DIR, 'client/src/pages/CatalogPage.tsx'),
      'utf8'
    );

    expect(posSrc).not.toMatch(/(Plain|With Toppings|Small|Large)\s*—/);
    expect(receiptSrc).not.toMatch(/(Plain|With Toppings|Small|Large)\s*—/);
    expect(catalogSrc).not.toMatch(/(Plain|With Toppings|Small|Large)\s*—/);
    expect(receiptSrc).toContain('getSellingOptionLabel');
  });
});

describe('Task 3: Startup Stability & Blank-Screen Prevention', () => {
  let tmpDir: string;
  let sqliteDb: DbPool;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kilifi-startup-test-'));
    sqliteDb = await createEmbeddedSqlitePool(path.join(tmpDir, 'pos.sqlite'));
  });

  afterAll(async () => {
    await sqliteDb.close?.();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('detects fresh vs initialized SQLite schema and skips redundant warm seeding', async () => {
    expect(await isSqliteSchemaAndSeedReady(sqliteDb)).toBe(false);

    await seedDatabase(sqliteDb);
    expect(await isSqliteSchemaAndSeedReady(sqliteDb)).toBe(true);

    // If a migration is missing, readiness must return false so migrations run
    await sqliteDb.query(
      "DELETE FROM schema_migrations WHERE filename = '024_product_selling_options.sql'"
    );
    expect(await isSqliteSchemaAndSeedReady(sqliteDb)).toBe(false);

    // Re-seeding restores the migration record and readiness
    await seedDatabase(sqliteDb);
    expect(await isSqliteSchemaAndSeedReady(sqliteDb)).toBe(true);
  });

  it('includes ErrorBoundary, Electron SW guard, safe AuthContext catch, and main.cjs recovery', async () => {
    const appSrc = await fs.readFile(path.join(ROOT_DIR, 'client/src/App.tsx'), 'utf8');
    const mainTsx = await fs.readFile(path.join(ROOT_DIR, 'client/src/main.tsx'), 'utf8');
    const authCtx = await fs.readFile(
      path.join(ROOT_DIR, 'client/src/context/AuthContext.tsx'),
      'utf8'
    );
    const apiClient = await fs.readFile(path.join(ROOT_DIR, 'client/src/api/client.ts'), 'utf8');
    const mainCjs = await fs.readFile(path.join(ROOT_DIR, 'desktop/main.cjs'), 'utf8');

    expect(appSrc).toContain('<ErrorBoundary>');
    expect(mainTsx).toContain("navigator.userAgent.includes('Electron')");
    expect(authCtx).toContain('err.status === 401 || err.status === 403');
    expect(apiClient).toContain('new AbortController()');
    expect(mainCjs).toContain('isMainFrame');
    expect(mainCjs).toContain('render-process-gone');
  });
});
