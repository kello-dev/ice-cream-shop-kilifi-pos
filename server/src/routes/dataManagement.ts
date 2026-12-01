import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../utils/audit.js';
import { verifyPassword } from '../utils/password.js';

export const dataManagementRouter = Router();

dataManagementRouter.use(requireAuth);
dataManagementRouter.use(requireRole('ADMIN'));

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

function getBackupConfig() {
  const customDir = process.env.BACKUP_DIR?.trim() || '';
  const isHostedProd =
    process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
  let durableConfigured = false;
  if (customDir) {
    try {
      const resolved = path.resolve(customDir);
      fs.mkdirSync(resolved, { recursive: true });
      fs.accessSync(resolved, fs.constants.W_OK);
      durableConfigured = true;
    } catch {
      durableConfigured = false;
    }
  }
  const clearingAllowed = !isHostedProd || durableConfigured;
  const backupStorageMode = isHostedProd
    ? durableConfigured
      ? 'DURABLE_DISK'
      : 'EPHEMERAL_BLOCKED'
    : 'LOCAL_DEV';
  return { customDir, isHostedProd, durableConfigured, clearingAllowed, backupStorageMode };
}

function getBackupDir(): string {
  const { customDir } = getBackupConfig();
  const dir = customDir ? path.resolve(customDir) : path.resolve(process.cwd(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function createVerifiedBackup(category: ClearCategory, actorId: string) {
  const db = getDb();
  const [
    sales,
    saleItems,
    payments,
    splitAllocations,
    unmatchedMpesa,
    inHouseSettlements,
    productPurchases,
    purchaseOrders,
    purchaseOrderItems,
    goodsReceipts,
    dailyExpenditures,
    shifts,
    shiftCashMovements,
    openOrders,
    productsStock,
  ] = await Promise.all([
    db.query('SELECT * FROM sales'),
    db.query('SELECT * FROM sale_items'),
    db.query('SELECT * FROM payments'),
    db.query('SELECT * FROM sale_split_allocations'),
    db.query('SELECT * FROM unmatched_mpesa_payments'),
    db.query('SELECT * FROM in_house_settlements'),
    db.query('SELECT * FROM product_purchases'),
    db.query('SELECT * FROM purchase_orders'),
    db.query('SELECT * FROM purchase_order_items'),
    db.query('SELECT * FROM goods_receipts'),
    db.query('SELECT * FROM daily_expenditures'),
    db.query('SELECT * FROM shifts'),
    db.query('SELECT * FROM shift_cash_movements'),
    db.query('SELECT * FROM open_orders'),
    db.query('SELECT id, name, stock_units, purchase_unit, consumption_unit, scoops_per_packet FROM products'),
  ]);

  const payload = {
    version: 1,
    createdAt: new Date().toISOString(),
    createdBy: actorId,
    category,
    tables: {
      sales: sales.rows,
      sale_items: saleItems.rows,
      payments: payments.rows,
      sale_split_allocations: splitAllocations.rows,
      unmatched_mpesa_payments: unmatchedMpesa.rows,
      in_house_settlements: inHouseSettlements.rows,
      product_purchases: productPurchases.rows,
      purchase_orders: purchaseOrderItems.rows.length || purchaseOrders.rows.length ? purchaseOrders.rows : [],
      purchase_order_items: purchaseOrderItems.rows,
      goods_receipts: goodsReceipts.rows,
      daily_expenditures: dailyExpenditures.rows,
      shifts: shifts.rows,
      shift_cash_movements: shiftCashMovements.rows,
      open_orders: openOrders.rows,
      products_stock_snapshot: productsStock.rows,
    },
  };

  const json = JSON.stringify(payload);
  const sha256 = crypto.createHash('sha256').update(json).digest('hex');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const uniqueSuffix = crypto.randomUUID().slice(0, 6);
  const filename = `backup-${category.toLowerCase()}-${timestamp}-${uniqueSuffix}-${sha256.slice(0, 8)}.json`;
  const filePath = path.join(getBackupDir(), filename);

  fs.writeFileSync(filePath, json, { encoding: 'utf8', flag: 'wx' });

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

    const cfg = getBackupConfig();
    res.json({
      counts: {
        SALES: sales.rows[0]?.count ?? 0,
        PURCHASES: purchases.rows[0]?.count ?? 0,
        EXPENDITURES: expenditures.rows[0]?.count ?? 0,
        IN_HOUSE: inHouse.rows[0]?.count ?? 0,
        SHIFTS: shifts.rows[0]?.count ?? 0,
        OPEN_ORDERS: openOrders.rows[0]?.count ?? 0,
      },
      durableBackupConfigured: cfg.durableConfigured,
      clearingAllowed: cfg.clearingAllowed,
      backupStorageMode: cfg.backupStorageMode,
    });
  } catch (err) {
    next(err);
  }
});

const clearSchema = z.object({
  category: z.enum(CLEAR_CATEGORIES),
  password: z.string().min(1, 'Administrator password is required'),
  confirmed: z.literal(true),
});

dataManagementRouter.post('/clear', async (req, res, next) => {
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

    const cfg = getBackupConfig();
    if (!cfg.clearingAllowed) {
      res.status(503).json({
        error:
          'Clearing blocked: durable backup storage (BACKUP_DIR on a persistent disk) is not configured. Container storage is ephemeral.',
      });
      return;
    }

    // Create & verify backup BEFORE any deletion
    let backup: { filename: string; filePath: string; sha256: string };
    try {
      backup = await createVerifiedBackup(category, admin.id);
    } catch (backupErr: any) {
      res.status(500).json({
        error: `Clearing aborted: failed to create verified backup (${backupErr?.message || 'unknown error'}).`,
      });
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
        const oo = await tx.query('DELETE FROM open_orders');
        deletedCounts.open_orders = oo.rowCount ?? 0;
      } else if (category === 'ALL') {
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
            backupFile: backup.filename,
            backupSha256: backup.sha256,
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
      backupFile: backup.filename,
      backupSha256: backup.sha256,
    });
  } catch (err) {
    next(err);
  } finally {
    clearLock = false;
  }
});

dataManagementRouter.get('/backups', (_req, res) => {
  const dir = getBackupDir();
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, 20);
  res.json({ backups: files });
});

async function restoreTableRows(
  tx: { query: (sql: string, params?: any[]) => Promise<any> },
  tableName: string,
  rows: Record<string, any>[],
  jsonColumns: string[] = []
) {
  for (const row of rows) {
    const cols = Object.keys(row);
    if (cols.length === 0) continue;
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(',');
    const values = cols.map((col) =>
      jsonColumns.includes(col) && row[col] !== null && typeof row[col] === 'object'
        ? JSON.stringify(row[col])
        : row[col]
    );
    await tx.query(
      `INSERT INTO ${tableName} (${cols.join(',')}) VALUES (${placeholders}) ON CONFLICT (id) DO NOTHING`,
      values
    );
  }
}

dataManagementRouter.post('/backups/:filename/restore', async (req, res, next) => {
  try {
    const filename = path.basename(req.params.filename);
    const filePath = path.join(getBackupDir(), filename);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Backup file not found' });
      return;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const t = parsed.tables || {};
    const db = getDb();

    await db.transaction(async (tx) => {
      await restoreTableRows(tx, 'shifts', t.shifts || []);
      await restoreTableRows(tx, 'sales', t.sales || []);
      await restoreTableRows(tx, 'sale_items', t.sale_items || []);
      await restoreTableRows(tx, 'payments', t.payments || [], ['raw_callback']);
      await restoreTableRows(tx, 'sale_split_allocations', t.sale_split_allocations || [], ['assigned_items']);
      await restoreTableRows(tx, 'product_purchases', t.product_purchases || []);
      await restoreTableRows(tx, 'daily_expenditures', t.daily_expenditures || []);
      await restoreTableRows(tx, 'open_orders', t.open_orders || [], ['items']);

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'DATA_MANAGEMENT_RESTORE',
          entityType: 'operational_data',
          details: { backupFile: filename },
        },
        tx
      );
    });

    res.json({ success: true, restoredFrom: filename });
  } catch (err) {
    next(err);
  }
});
