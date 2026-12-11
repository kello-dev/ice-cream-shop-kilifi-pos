import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { DbExecutor, DbPool, getDb, isSqliteDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { recordAudit } from '../utils/audit.js';
import { verifyPassword } from '../utils/password.js';

export const dataManagementRouter = Router();

dataManagementRouter.use(requireAuth);
dataManagementRouter.use(requireRole('ADMIN'));

const dataMgmtRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 10,
  keyGenerator: (req) => `${req.ip || req.socket.remoteAddress || 'unknown'}:${req.user?.id || ''}`,
  message: 'Too many data management requests. Please wait 15 minutes and try again.',
});

const CLEAR_CATEGORIES = [
  'SALES',
  'PURCHASES',
  'EXPENDITURES',
  'IN_HOUSE',
  'SHIFTS',
  'OPEN_ORDERS',
  'ALL',
] as const;

type ClearCategory = (typeof CLEAR_CATEGORIES)[number];

let clearLock = false;

function getBackupDir(): string {
  const customDir = process.env.BACKUP_DIR?.trim() || '';
  const dir = customDir ? path.resolve(customDir) : path.resolve(process.cwd(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function createVerifiedBackup(category: ClearCategory, actorId: string) {
  const db = getDb();
  const [
    users,
    terminals,
    categories,
    flavours,
    products,
    suppliers,
    ingredients,
    recipes,
    recipeVersions,
    recipeVersionIngredients,
    shifts,
    shiftCashMovements,
    sales,
    saleItems,
    payments,
    splitAllocations,
    unmatchedMpesa,
    inHouseSettlements,
    openOrders,
    discountAuthorizations,
    productPurchases,
    purchaseOrders,
    purchaseOrderItems,
    goodsReceipts,
    productStockMovements,
    ingredientStockMovements,
    dailyExpenditures,
    openingStockSnapshots,
    settings,
    posDevices,
    deviceOfflineEnrollments,
    stockDiscrepancies,
    syncOutbox,
    syncState,
    auditLogs,
  ] = await db.transaction(async (tx) => {
    if (!isSqliteDb(db)) {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    }
    return Promise.all([
      tx.query('SELECT * FROM users'),
      tx.query('SELECT * FROM terminals'),
      tx.query('SELECT * FROM categories'),
      tx.query('SELECT * FROM flavours'),
      tx.query('SELECT * FROM products'),
      tx.query('SELECT * FROM suppliers'),
      tx.query('SELECT * FROM ingredients'),
      tx.query('SELECT * FROM recipes'),
      tx.query('SELECT * FROM recipe_versions'),
      tx.query('SELECT * FROM recipe_version_ingredients'),
      tx.query('SELECT * FROM shifts'),
      tx.query('SELECT * FROM shift_cash_movements'),
      tx.query('SELECT * FROM sales'),
      tx.query('SELECT * FROM sale_items'),
      tx.query('SELECT * FROM payments'),
      tx.query('SELECT * FROM sale_split_allocations'),
      tx.query('SELECT * FROM unmatched_mpesa_payments'),
      tx.query('SELECT * FROM in_house_settlements'),
      tx.query('SELECT * FROM open_orders'),
      tx.query('SELECT * FROM discount_authorizations'),
      tx.query('SELECT * FROM product_purchases'),
      tx.query('SELECT * FROM purchase_orders'),
      tx.query('SELECT * FROM purchase_order_items'),
      tx.query('SELECT * FROM goods_receipts'),
      tx.query('SELECT * FROM product_stock_movements'),
      tx.query('SELECT * FROM ingredient_stock_movements'),
      tx.query('SELECT * FROM daily_expenditures'),
      tx.query('SELECT * FROM opening_stock_snapshots'),
      tx.query('SELECT * FROM settings'),
      tx.query('SELECT * FROM pos_devices'),
      tx.query('SELECT * FROM device_offline_enrollments'),
      tx.query('SELECT * FROM stock_discrepancies'),
      tx.query('SELECT * FROM sync_outbox'),
      tx.query('SELECT * FROM sync_state'),
      tx.query('SELECT * FROM audit_logs'),
    ]);
  });

  const payload = {
    version: 2,
    format: 'kilifi-pos-self-contained-backup-v2',
    createdAt: new Date().toISOString(),
    createdBy: actorId,
    category,
    tables: {
      users: users.rows.map(({ password_hash: _ph, ...u }: any) => u),
      terminals: terminals.rows,
      categories: categories.rows,
      flavours: flavours.rows,
      products: products.rows,
      suppliers: suppliers.rows,
      ingredients: ingredients.rows,
      recipes: recipes.rows,
      recipe_versions: recipeVersions.rows,
      recipe_version_ingredients: recipeVersionIngredients.rows,
      shifts: shifts.rows,
      shift_cash_movements: shiftCashMovements.rows,
      sales: sales.rows,
      sale_items: saleItems.rows,
      payments: payments.rows,
      sale_split_allocations: splitAllocations.rows,
      unmatched_mpesa_payments: unmatchedMpesa.rows,
      in_house_settlements: inHouseSettlements.rows,
      open_orders: openOrders.rows,
      discount_authorizations: discountAuthorizations.rows,
      product_purchases: productPurchases.rows,
      purchase_orders: purchaseOrders.rows,
      purchase_order_items: purchaseOrderItems.rows,
      goods_receipts: goodsReceipts.rows,
      product_stock_movements: productStockMovements.rows,
      ingredient_stock_movements: ingredientStockMovements.rows,
      daily_expenditures: dailyExpenditures.rows,
      opening_stock_snapshots: openingStockSnapshots.rows,
      settings: settings.rows,
      pos_devices: posDevices.rows.map(({ device_token_hash: _dt, ...d }: any) => d),
      device_offline_enrollments: deviceOfflineEnrollments.rows.map(
        ({ offline_verifier_hash: _ov, ...e }: any) => e
      ),
      stock_discrepancies: stockDiscrepancies.rows,
      sync_outbox: syncOutbox.rows,
      sync_state: syncState.rows.filter(
        (s: any) =>
          s.key !== 'device_config' &&
          s.key !== 'staff_offline_tokens_v1' &&
          s.key !== 'pending_activation_request'
      ),
      audit_logs: auditLogs.rows,
      products_stock_snapshot: products.rows.map((p: any) => ({
        id: p.id,
        name: p.name,
        stock_units: p.stock_units,
        purchase_unit: p.purchase_unit,
        consumption_unit: p.consumption_unit,
        scoops_per_packet: p.scoops_per_packet,
      })),
    },
  };

  const json = JSON.stringify(payload);
  const sha256 = crypto.createHash('sha256').update(json).digest('hex');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const uniqueSuffix = crypto.randomUUID().slice(0, 6);
  const filename = `backup-${category.toLowerCase()}-${timestamp}-${uniqueSuffix}-${sha256.slice(0, 8)}.json`;
  const filePath = path.join(getBackupDir(), filename);

  fs.writeFileSync(filePath, json, { encoding: 'utf8', flag: 'wx' });
  fs.writeFileSync(`${filePath}.sha256`, sha256, { encoding: 'utf8', flag: 'wx' });

  // Verify backup by reading back and checking SHA-256 and JSON integrity
  const readBack = fs.readFileSync(filePath, 'utf8');
  const verifyHash = crypto.createHash('sha256').update(readBack).digest('hex');
  if (verifyHash !== sha256) {
    throw new Error('Backup integrity verification failed (checksum mismatch)');
  }
  const parsedBack = JSON.parse(readBack);
  if (!parsedBack || !parsedBack.tables) {
    throw new Error('Backup integrity verification failed (invalid structure)');
  }

  return { filename, filePath, sha256 };
}

dataManagementRouter.get('/summary', async (_req, res, next) => {
  try {
    const db = getDb();
    const [sales, purchases, expenditures, inHouse, shifts, openOrders] = await Promise.all([
      db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM sales'),
      db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM product_purchases'),
      db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM daily_expenditures'),
      db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM payments WHERE method = 'IN_HOUSE'`
      ),
      db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM shifts'),
      db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM open_orders'),
    ]);

    res.json({
      counts: {
        SALES: sales.rows[0]?.count ?? 0,
        PURCHASES: purchases.rows[0]?.count ?? 0,
        EXPENDITURES: expenditures.rows[0]?.count ?? 0,
        IN_HOUSE: inHouse.rows[0]?.count ?? 0,
        SHIFTS: shifts.rows[0]?.count ?? 0,
        OPEN_ORDERS: openOrders.rows[0]?.count ?? 0,
      },
      clearingAllowed: true,
      backupRequired: false,
    });
  } catch (err) {
    next(err);
  }
});

const clearSchema = z.object({
  category: z.enum(CLEAR_CATEGORIES),
  password: z.string().min(1, 'Administrator password is required').max(256),
  confirmed: z.literal(true),
});

dataManagementRouter.post('/clear', dataMgmtRateLimiter, async (req, res, next) => {
  if (clearLock) {
    res.status(409).json({ error: 'Another data clearing operation is already in progress.' });
    return;
  }

  clearLock = true;
  try {
    const parsed = clearSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid clearing request. Password and confirmation are required.' });
      return;
    }

    const { category, password } = parsed.data;
    const db = getDb();

    const adminRes = await db.query<{ id: string; password_hash: string; role: string }>(
      'SELECT id, password_hash, role FROM users WHERE id = $1',
      [req.user!.id]
    );
    const admin = adminRes.rows[0];
    if (!admin || admin.role !== 'ADMIN') {
      res.status(403).json({ error: 'Only administrators can clear operational records.' });
      return;
    }

    const validPassword = await verifyPassword(password, admin.password_hash);
    if (!validPassword) {
      res.status(401).json({ error: 'Incorrect administrator password.' });
      return;
    }

    const deletedCounts: Record<string, number> = {};
    let openingSnapshotsRecorded = 0;

    await db.transaction(async (tx) => {
      if (category === 'PURCHASES' || category === 'ALL') {
        const snapRes = await tx.query(
          `INSERT INTO opening_stock_snapshots (
            snapshot_reason, product_id, product_name, stock_units, purchase_unit, consumption_unit, scoops_per_packet, recorded_by
          )
          SELECT $1, id, name, stock_units, purchase_unit, consumption_unit, scoops_per_packet, $2
          FROM products`,
          [`PRE_${category}_CLEAR`, admin.id]
        );
        openingSnapshotsRecorded = snapRes.rowCount ?? 0;
      }

      if (category === 'SALES') {
        const ihs = await tx.query('DELETE FROM in_house_settlements');
        const alloc = await tx.query('DELETE FROM sale_split_allocations');
        const unm = await tx.query('DELETE FROM unmatched_mpesa_payments');
        const pay = await tx.query('DELETE FROM payments');
        const si = await tx.query('DELETE FROM sale_items');
        await tx.query('UPDATE open_orders SET completed_sale_id = NULL WHERE completed_sale_id IS NOT NULL');
        const s = await tx.query('DELETE FROM sales');
        deletedCounts.sales = s.rowCount ?? 0;
        deletedCounts.sale_items = si.rowCount ?? 0;
        deletedCounts.payments = pay.rowCount ?? 0;
        deletedCounts.sale_split_allocations = alloc.rowCount ?? 0;
        deletedCounts.in_house_settlements = ihs.rowCount ?? 0;
        deletedCounts.unmatched_mpesa_payments = unm.rowCount ?? 0;
      } else if (category === 'PURCHASES') {
        const pp = await tx.query('DELETE FROM product_purchases');
        const gr = await tx.query('DELETE FROM goods_receipts');
        const poi = await tx.query('DELETE FROM purchase_order_items');
        const po = await tx.query('DELETE FROM purchase_orders');
        deletedCounts.product_purchases = pp.rowCount ?? 0;
        deletedCounts.goods_receipts = gr.rowCount ?? 0;
        deletedCounts.purchase_order_items = poi.rowCount ?? 0;
        deletedCounts.purchase_orders = po.rowCount ?? 0;
      } else if (category === 'EXPENDITURES') {
        const exp = await tx.query('DELETE FROM daily_expenditures');
        deletedCounts.daily_expenditures = exp.rowCount ?? 0;
      } else if (category === 'IN_HOUSE') {
        const ihs = await tx.query('DELETE FROM in_house_settlements');
        const pay = await tx.query(`DELETE FROM payments WHERE method = 'IN_HOUSE'`);
        // Remove sales that now have zero remaining payments (pure in-house orders)
        const orphanSales = await tx.query(
          `DELETE FROM sales s
           WHERE NOT EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = s.id)`
        );
        deletedCounts.in_house_settlements = ihs.rowCount ?? 0;
        deletedCounts.in_house_payments = pay.rowCount ?? 0;
        deletedCounts.in_house_sales = orphanSales.rowCount ?? 0;
      } else if (category === 'SHIFTS') {
        await tx.query('UPDATE sales SET shift_id = NULL WHERE shift_id IS NOT NULL');
        const scm = await tx.query('DELETE FROM shift_cash_movements');
        const sh = await tx.query('DELETE FROM shifts');
        deletedCounts.shift_cash_movements = scm.rowCount ?? 0;
        deletedCounts.shifts = sh.rowCount ?? 0;
      } else if (category === 'OPEN_ORDERS') {
        await tx.query(
          `UPDATE discount_authorizations
           SET revoked_at = NOW()
           WHERE bound_order_id IS NOT NULL AND consumed_at IS NULL AND revoked_at IS NULL`
        );
        const oo = await tx.query('DELETE FROM open_orders');
        deletedCounts.open_orders = oo.rowCount ?? 0;
      } else if (category === 'ALL') {
        await tx.query(
          `UPDATE discount_authorizations
           SET revoked_at = NOW()
           WHERE bound_order_id IS NOT NULL AND consumed_at IS NULL AND revoked_at IS NULL`
        );
        const ihs = await tx.query('DELETE FROM in_house_settlements');
        const alloc = await tx.query('DELETE FROM sale_split_allocations');
        const unm = await tx.query('DELETE FROM unmatched_mpesa_payments');
        const pay = await tx.query('DELETE FROM payments');
        const si = await tx.query('DELETE FROM sale_items');
        const oo = await tx.query('DELETE FROM open_orders');
        const s = await tx.query('DELETE FROM sales');
        const scm = await tx.query('DELETE FROM shift_cash_movements');
        const sh = await tx.query('DELETE FROM shifts');
        const pp = await tx.query('DELETE FROM product_purchases');
        const gr = await tx.query('DELETE FROM goods_receipts');
        const poi = await tx.query('DELETE FROM purchase_order_items');
        const po = await tx.query('DELETE FROM purchase_orders');
        const exp = await tx.query('DELETE FROM daily_expenditures');

        deletedCounts.sales = s.rowCount ?? 0;
        deletedCounts.sale_items = si.rowCount ?? 0;
        deletedCounts.payments = pay.rowCount ?? 0;
        deletedCounts.sale_split_allocations = alloc.rowCount ?? 0;
        deletedCounts.in_house_settlements = ihs.rowCount ?? 0;
        deletedCounts.unmatched_mpesa_payments = unm.rowCount ?? 0;
        deletedCounts.open_orders = oo.rowCount ?? 0;
        deletedCounts.shifts = sh.rowCount ?? 0;
        deletedCounts.shift_cash_movements = scm.rowCount ?? 0;
        deletedCounts.product_purchases = pp.rowCount ?? 0;
        deletedCounts.goods_receipts = gr.rowCount ?? 0;
        deletedCounts.purchase_order_items = poi.rowCount ?? 0;
        deletedCounts.purchase_orders = po.rowCount ?? 0;
        deletedCounts.daily_expenditures = exp.rowCount ?? 0;
      }

      await recordAudit(
        {
          actorId: admin.id,
          action: 'DATA_MANAGEMENT_CLEAR',
          entityType: 'operational_data',
          details: {
            category,
            deletedCounts,
            openingSnapshotsRecorded,
          },
        },
        tx
      );
    });

    res.json({
      success: true,
      category,
      deletedCounts,
      openingSnapshotsRecorded,
    });
  } catch (err) {
    next(err);
  } finally {
    clearLock = false;
  }
});

dataManagementRouter.post('/backup', dataMgmtRateLimiter, async (req, res, next) => {
  try {
    const backup = await createVerifiedBackup('ALL', req.user!.id);
    await recordAudit({
      actorId: req.user!.id,
      action: 'BACKUP_CREATED',
      entityType: 'system',
      details: { backupFile: backup.filename, backupSha256: backup.sha256 },
      terminalId: req.terminalId,
    });
    res.json({ success: true, backupFile: backup.filename, backupSha256: backup.sha256 });
  } catch (err) {
    next(err);
  }
});

dataManagementRouter.post('/backups/create', dataMgmtRateLimiter, async (req, res, next) => {
  try {
    const backup = await createVerifiedBackup('ALL', req.user!.id);
    await recordAudit({
      actorId: req.user!.id,
      action: 'BACKUP_CREATED',
      entityType: 'system',
      details: { backupFile: backup.filename, backupSha256: backup.sha256 },
      terminalId: req.terminalId,
    });
    res.json({ success: true, backupFile: backup.filename, backupSha256: backup.sha256 });
  } catch (err) {
    next(err);
  }
});

dataManagementRouter.get('/backups', dataMgmtRateLimiter, (_req, res) => {
  const dir = getBackupDir();
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, 20);
  const backupDetails = files.map((filename) => {
    const filePath = path.join(dir, filename);
    const stat = fs.statSync(filePath);
    const shaSidecarPath = `${filePath}.sha256`;
    const hasSha256 = fs.existsSync(shaSidecarPath);
    const sha256Prefix = hasSha256 ? fs.readFileSync(shaSidecarPath, 'utf8').trim().slice(0, 12) : null;
    return {
      filename,
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString(),
      hasSha256,
      sha256Prefix,
    };
  });
  res.json({ backups: files, backupDetails });
});

dataManagementRouter.post('/backups/:filename/verify', dataMgmtRateLimiter, (req, res, next) => {
  try {
    const rawName = String(req.params.filename || '');
    if (!/^[a-zA-Z0-9._-]+\.json$/.test(rawName)) {
      res.status(400).json({ error: 'Invalid backup filename' });
      return;
    }
    const filename = path.basename(rawName);
    const filePath = path.join(getBackupDir(), filename);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Backup file not found' });
      return;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const actualSha256 = crypto.createHash('sha256').update(raw).digest('hex');
    const shaSidecarPath = `${filePath}.sha256`;
    if (!fs.existsSync(shaSidecarPath)) {
      res.status(400).json({ valid: false, error: 'Missing SHA-256 sidecar file' });
      return;
    }
    const expectedSha256 = fs.readFileSync(shaSidecarPath, 'utf8').trim();
    if (expectedSha256 !== actualSha256) {
      res.status(400).json({ valid: false, error: 'SHA-256 checksum mismatch' });
      return;
    }
    const parsed = JSON.parse(raw);
    const tableCounts: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed?.tables || {})) {
      tableCounts[k] = Array.isArray(v) ? v.length : 0;
    }
    res.json({
      valid: true,
      filename,
      sha256: actualSha256,
      createdAt: parsed.createdAt || null,
      tableCounts,
    });
  } catch (err) {
    next(err);
  }
});

interface RestoreTableSpec {
  table: string;
  conflictKey: 'id' | 'key' | 'jti';
  jsonColumns?: string[];
}

const RESTORE_TABLE_SPECS: readonly RestoreTableSpec[] = [
  { table: 'users', conflictKey: 'id' },
  { table: 'terminals', conflictKey: 'id' },
  { table: 'categories', conflictKey: 'id' },
  { table: 'flavours', conflictKey: 'id' },
  { table: 'products', conflictKey: 'id' },
  { table: 'suppliers', conflictKey: 'id' },
  { table: 'ingredients', conflictKey: 'id' },
  { table: 'recipes', conflictKey: 'id' },
  { table: 'recipe_versions', conflictKey: 'id' },
  { table: 'recipe_version_ingredients', conflictKey: 'id' },
  { table: 'shifts', conflictKey: 'id' },
  { table: 'shift_cash_movements', conflictKey: 'id' },
  { table: 'sales', conflictKey: 'id' },
  { table: 'sale_items', conflictKey: 'id' },
  { table: 'payments', conflictKey: 'id', jsonColumns: ['raw_callback', 'provider_payload'] },
  { table: 'sale_split_allocations', conflictKey: 'id', jsonColumns: ['assigned_items'] },
  { table: 'unmatched_mpesa_payments', conflictKey: 'id', jsonColumns: ['raw_callback', 'raw_payload'] },
  { table: 'in_house_settlements', conflictKey: 'id' },
  { table: 'open_orders', conflictKey: 'id', jsonColumns: ['items'] },
  { table: 'discount_authorizations', conflictKey: 'jti' },
  { table: 'product_purchases', conflictKey: 'id' },
  { table: 'purchase_orders', conflictKey: 'id' },
  { table: 'purchase_order_items', conflictKey: 'id' },
  { table: 'goods_receipts', conflictKey: 'id' },
  { table: 'product_stock_movements', conflictKey: 'id' },
  { table: 'ingredient_stock_movements', conflictKey: 'id' },
  { table: 'daily_expenditures', conflictKey: 'id' },
  { table: 'opening_stock_snapshots', conflictKey: 'id' },
  { table: 'settings', conflictKey: 'key', jsonColumns: ['value'] },
  { table: 'pos_devices', conflictKey: 'id' },
  { table: 'device_offline_enrollments', conflictKey: 'id' },
  { table: 'stock_discrepancies', conflictKey: 'id' },
  { table: 'sync_outbox', conflictKey: 'id', jsonColumns: ['payload_json'] },
  { table: 'sync_state', conflictKey: 'key', jsonColumns: ['value'] },
  { table: 'audit_logs', conflictKey: 'id', jsonColumns: ['details'] },
];

const RESTORE_ALLOWED_TABLES = RESTORE_TABLE_SPECS.map((s) => s.table);

const restoreSchema = z.object({
  password: z.string().min(1, 'Administrator password is required').max(256),
  confirmed: z.literal(true),
});

async function loadSchemaColumnAllowlist(
  tx: {
    query: (sql: string, params?: any[]) => Promise<any>;
  },
  db: DbPool = getDb()
): Promise<Record<string, Set<string>>> {
  if (isSqliteDb(db)) {
    const map: Record<string, Set<string>> = {};
    for (const tableName of RESTORE_ALLOWED_TABLES) {
      const res = await tx.query(`PRAGMA table_info(${tableName})`);
      map[tableName] = new Set((res.rows as Array<{ name: string }>).map((r) => r.name));
    }
    return map;
  }

  const res = await tx.query(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [RESTORE_ALLOWED_TABLES]
  );
  const map: Record<string, Set<string>> = {};
  for (const row of res.rows as Array<{ table_name: string; column_name: string }>) {
    if (!map[row.table_name]) map[row.table_name] = new Set();
    map[row.table_name].add(row.column_name);
  }
  return map;
}

async function restoreTableRows(
  tx: DbExecutor,
  allowlist: Record<string, Set<string>>,
  spec: RestoreTableSpec,
  rows: Record<string, any>[]
) {
  const { table: tableName, conflictKey, jsonColumns = [] } = spec;
  const allowedCols = allowlist[tableName];
  if (!allowedCols) {
    throw Object.assign(new Error(`Invalid restore table: ${tableName}`), { statusCode: 400 });
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw Object.assign(new Error(`Invalid row structure in backup table ${tableName}`), { statusCode: 400 });
    }
    const effectiveRow =
      tableName === 'users' && !Object.prototype.hasOwnProperty.call(row, 'password_hash')
        ? { ...row, password_hash: '!REDACTED_LOCKED!', is_active: false }
        : tableName === 'pos_devices' && !Object.prototype.hasOwnProperty.call(row, 'device_token_hash')
        ? { ...row, device_token_hash: '!REDACTED_REVOKED!', is_active: false }
        : tableName === 'device_offline_enrollments' &&
          !Object.prototype.hasOwnProperty.call(row, 'offline_verifier_hash')
        ? { ...row, offline_verifier_hash: '!REDACTED_REVOKED!' }
        : row;
    const cols = Object.keys(effectiveRow);
    if (cols.length === 0) continue;
    for (const col of cols) {
      if (!allowedCols.has(col)) {
        throw Object.assign(new Error(`Invalid column "${col}" for table "${tableName}"`), {
          statusCode: 400,
        });
      }
    }
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(',');
    const values = cols.map((col) => {
      if (tableName === 'open_orders' && col === 'discount_authorization_jti') {
        return null;
      }
      return jsonColumns.includes(col) && effectiveRow[col] !== null && typeof effectiveRow[col] === 'object'
        ? JSON.stringify(effectiveRow[col])
        : effectiveRow[col];
    });
    await tx.query(
      `INSERT INTO ${tableName} (${cols.join(',')}) VALUES (${placeholders}) ON CONFLICT (${conflictKey}) DO NOTHING`,
      values
    );
  }
}

export async function restoreVerifiedBackupFromFile(
  db: DbPool,
  filePath: string
): Promise<{
  sha256: string;
  version: number;
  restoredCounts: Record<string, number>;
}> {
  if (!fs.existsSync(filePath)) {
    throw Object.assign(new Error('Backup file not found'), { statusCode: 404 });
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const actualSha256 = crypto.createHash('sha256').update(raw).digest('hex');
  const shaSidecarPath = `${filePath}.sha256`;
  if (!fs.existsSync(shaSidecarPath)) {
    throw Object.assign(new Error('Backup integrity check failed (missing SHA-256 sidecar)'), {
      statusCode: 400,
    });
  }
  const expectedFull = fs.readFileSync(shaSidecarPath, 'utf8').trim();
  if (expectedFull !== actualSha256) {
    throw Object.assign(new Error('Backup integrity check failed (SHA-256 mismatch)'), {
      statusCode: 400,
    });
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Backup file is corrupted (invalid JSON)'), { statusCode: 400 });
  }

  const version = Number(parsed?.version ?? 1);
  if (!parsed || typeof parsed !== 'object' || !parsed.tables || typeof parsed.tables !== 'object') {
    throw Object.assign(new Error('Backup integrity check failed (missing tables payload)'), {
      statusCode: 400,
    });
  }
  if (![1, 2].includes(version)) {
    throw Object.assign(new Error(`Unsupported backup format version: ${parsed?.version}`), {
      statusCode: 400,
    });
  }

  const tables = parsed.tables as Record<string, unknown>;
  const getRows = (name: string): Record<string, any>[] => {
    const val = tables[name];
    if (val === undefined || val === null) return [];
    if (!Array.isArray(val)) {
      throw Object.assign(new Error(`Backup table "${name}" is malformed (expected array)`), {
        statusCode: 400,
      });
    }
    return val as Record<string, any>[];
  };

  const restoredCounts: Record<string, number> = {};

  await db.transaction(async (tx) => {
    const hasChildOps =
      getRows('sales').length > 0 ||
      getRows('shifts').length > 0 ||
      getRows('sale_items').length > 0 ||
      getRows('product_purchases').length > 0 ||
      getRows('daily_expenditures').length > 0;

    if (hasChildOps) {
      const existingUsers = await tx.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM users');
      const existingProducts = await tx.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM products');
      const hasUsers = getRows('users').length > 0 || Number(existingUsers.rows[0]?.count ?? 0) > 0;
      const hasProducts =
        getRows('products').length > 0 || Number(existingProducts.rows[0]?.count ?? 0) > 0;

      if (!hasUsers || (getRows('sale_items').length + getRows('product_purchases').length > 0 && !hasProducts)) {
        throw Object.assign(
          new Error(
            'Backup is incomplete for restoration into an empty database: missing required parent records (users/categories/products).'
          ),
          { statusCode: 400 }
        );
      }
    }

    const allowlist = await loadSchemaColumnAllowlist(tx, db);
    for (const spec of RESTORE_TABLE_SPECS) {
      const rows = getRows(spec.table);
      restoredCounts[spec.table] = rows.length;
      if (rows.length > 0) {
        await restoreTableRows(tx, allowlist, spec, rows);
      }
    }

    for (const order of getRows('open_orders')) {
      if (order?.id && order?.discount_authorization_jti) {
        await tx.query(
          'UPDATE open_orders SET discount_authorization_jti = $2 WHERE id = $1',
          [order.id, order.discount_authorization_jti]
        );
      }
    }

    for (const spec of RESTORE_TABLE_SPECS) {
      const expected = restoredCounts[spec.table] ?? 0;
      if (expected === 0) continue;
      const countRes = await tx.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM ${spec.table}`
      );
      const actual = Number(countRes.rows[0]?.count ?? 0);
      if (actual < expected) {
        throw new Error(
          `Backup restoration verification failed for ${spec.table}: expected >= ${expected}, got ${actual}`
        );
      }
    }

    if (isSqliteDb(db)) {
      const fkCheck = await tx.query('PRAGMA foreign_key_check');
      if (fkCheck.rows.length > 0) {
        throw Object.assign(
          new Error(
            `Backup restoration failed referential integrity check (${fkCheck.rows.length} foreign key violation(s)).`
          ),
          { statusCode: 400 }
        );
      }
    }
  });

  return { sha256: actualSha256, version, restoredCounts };
}

dataManagementRouter.post('/backups/:filename/restore', dataMgmtRateLimiter, async (req, res, next) => {
  if (clearLock) {
    res.status(409).json({ error: 'Another data management operation is already in progress.' });
    return;
  }

  clearLock = true;
  try {
    const parsedBody = restoreSchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.status(400).json({ error: 'Administrator password and confirmation are required to restore.' });
      return;
    }

    const db = getDb();
    const adminRes = await db.query<{ id: string; password_hash: string; role: string }>(
      'SELECT id, password_hash, role FROM users WHERE id = $1',
      [req.user!.id]
    );
    const admin = adminRes.rows[0];
    if (!admin || admin.role !== 'ADMIN') {
      res.status(403).json({ error: 'Only administrators can restore backups.' });
      return;
    }
    if (!(await verifyPassword(parsedBody.data.password, admin.password_hash))) {
      res.status(401).json({ error: 'Incorrect administrator password.' });
      return;
    }

    const rawName = String(req.params.filename || '');
    if (!/^[a-zA-Z0-9._-]+\.json$/.test(rawName)) {
      res.status(400).json({ error: 'Invalid backup filename' });
      return;
    }
    const filename = path.basename(rawName);
    const filePath = path.join(getBackupDir(), filename);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Backup file not found' });
      return;
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const actualSha256 = crypto.createHash('sha256').update(raw).digest('hex');
    const shaSidecarPath = `${filePath}.sha256`;
    if (!fs.existsSync(shaSidecarPath)) {
      res.status(400).json({ error: 'Backup integrity check failed (missing SHA-256 sidecar)' });
      return;
    }
    const expectedFull = fs.readFileSync(shaSidecarPath, 'utf8').trim();
    if (expectedFull !== actualSha256) {
      res.status(400).json({ error: 'Backup integrity check failed (SHA-256 mismatch)' });
      return;
    }

    const parsed = JSON.parse(raw);
    const t = parsed.tables || {};

    if (process.env.HYBRID_LOCAL_MODE === 'true') {
      const pendingOutbox = await db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM sync_outbox WHERE status IN ('PENDING', 'SYNCING', 'FAILED')`
      );
      if ((pendingOutbox.rows[0]?.count ?? 0) > 0) {
        res.status(409).json({
          error:
            'Cannot restore backup while unsynchronised offline transactions are still in the local outbox. Please sync first.',
        });
        return;
      }
    }

    // Create a pre-restore safety snapshot before modifying database state
    const preRestoreBackup = await createVerifiedBackup('ALL', req.user!.id);

    const restoreResult = await restoreVerifiedBackupFromFile(db, filePath);

    await recordAudit({
      actorId: req.user!.id,
      action: 'DATA_MANAGEMENT_RESTORE',
      entityType: 'operational_data',
      details: { backupFile: filename, sha256: restoreResult.sha256, version: restoreResult.version },
    });

    res.json({
      success: true,
      restoredFrom: filename,
      sha256: restoreResult.sha256,
      version: restoreResult.version,
      preRestoreBackup: preRestoreBackup.filename,
    });
  } catch (err: any) {
    if (err?.statusCode === 400 || err?.statusCode === 404) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  } finally {
    clearLock = false;
  }
});
