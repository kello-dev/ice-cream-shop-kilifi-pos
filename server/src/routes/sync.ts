import crypto from 'node:crypto';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getDb, isSqliteDb } from '../db/pool.js';
import { AuthenticatedUser, requireAuth, requireRole } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { processSale, ServiceError } from '../services/salesService.js';
import { recordAudit } from '../utils/audit.js';
import { round4, round6 } from '../utils/units.js';

export const syncRouter = Router();

const UUID_FORMAT_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEVICE_SYNC_PATHS = new Set([
  '/snapshot',
  '/identities/sync',
  '/transactions',
  '/purchases',
  '/expenditures',
  '/shifts',
  '/in-house-settlements',
  '/stock-adjustments',
]);

syncRouter.use(async (req, res, next) => {
  try {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const hasDeviceIdHeader = Object.prototype.hasOwnProperty.call(req.headers, 'x-device-id');
    const deviceIdHeader = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : '';
    const hasDeviceTokenHeader = Object.prototype.hasOwnProperty.call(req.headers, 'x-device-token');
    const deviceTokenHeader =
      typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';

    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      try {
        const payload = jwt.verify(token, env.jwtSecret) as { sub: string; role: string; token_version?: number };
        const userRes = await getDb().query<AuthenticatedUser & { is_active: boolean; token_version: number }>(
          `SELECT id, username, full_name, role, is_active, COALESCE(token_version, 1) AS token_version,
                  can_manage_products, can_manage_inventory, can_authorize_discounts,
                  can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
           FROM users WHERE id = $1`,
          [payload.sub]
        );
        const user = userRes.rows[0];
        if (user && user.is_active && Number(user.token_version ?? 1) === Number(payload.token_version ?? 1)) {
          req.user = user;
          next();
          return;
        }
      } catch {
        // Token may be signed by a remote desktop device's own local jwtSecret; fall through to device auth if applicable.
      }
    }

    if (DEVICE_SYNC_PATHS.has(req.path) && (hasDeviceIdHeader || hasDeviceTokenHeader)) {
      if (!deviceIdHeader || !UUID_FORMAT_REGEX.test(deviceIdHeader)) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }

      const devRes = await getDb().query<{
        id: string;
        device_token_hash: string;
        is_active: boolean;
        revoked_at: string | null;
        enrolled_by: string | null;
      }>('SELECT id, device_token_hash, is_active, revoked_at, enrolled_by FROM pos_devices WHERE id = $1', [
        deviceIdHeader,
      ]);
      const dev = devRes.rows[0];
      if (!dev || !dev.is_active || dev.revoked_at) {
        res.status(403).json({
          error: 'This POS device has been revoked or is not enrolled.',
          code: 'DEVICE_REVOKED',
        });
        return;
      }
      const tokenHash = crypto.createHash('sha256').update(deviceTokenHeader).digest('hex');
      if (!deviceTokenHeader || tokenHash !== dev.device_token_hash) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }
      if (!dev.enrolled_by) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }
      const enrUserRes = await getDb().query<AuthenticatedUser & { is_active: boolean }>(
        `SELECT id, username, full_name, role, is_active,
                can_manage_products, can_manage_inventory, can_authorize_discounts,
                can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
         FROM users WHERE id = $1`,
        [dev.enrolled_by]
      );
      const enrUser = enrUserRes.rows[0];
      if (!enrUser || !enrUser.is_active) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }
      req.user = enrUser;
      next();
      return;
    }

    requireAuth(req, res, next);
  } catch (err) {
    console.error('Sync authentication middleware error:', err instanceof Error ? err.message : 'unknown');
    res.status(500).json({ error: 'Authentication service temporarily unavailable.' });
  }
});

const syncRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxAttempts: 60,
  keyGenerator: (req) => `sync:${req.user?.id || req.ip || 'unknown'}`,
  message: 'Too many synchronization requests. Please wait a moment and try again.',
});

const syncItemSchema = z.object({
  productId: z.string().uuid(),
  flavourId: z.string().uuid().nullable().optional(),
  hasToppings: z.boolean().optional(),
  quantity: z.number().int().min(1).max(500),
  unitPrice: z.number().min(0).optional(),
});

const syncPaymentLegSchema = z.object({
  clientPaymentId: z.string().uuid().optional(),
  method: z.enum(['CASH', 'MPESA', 'IN_HOUSE']),
  amount: z.number().positive(),
  amountTendered: z.number().min(0).optional(),
  transactionReference: z.string().trim().max(120).optional(),
  mpesaPhone: z.string().trim().max(24).optional(),
  mpesaMode: z.enum(['PAYBILL_MANUAL', 'SEND_MONEY']).optional(),
  inHousePerson: z.string().trim().max(140).optional(),
  inHouseStatus: z.enum(['PAID', 'UNPAID']).optional(),
  inHousePaidMethod: z.enum(['CASH', 'MPESA']).optional(),
});

const syncSplitAllocationSchema = z.object({
  clientAllocationId: z.string().uuid().optional(),
  splitMode: z.enum(['EQUAL', 'CUSTOM', 'ITEM_BASED']),
  customerLabel: z.string().trim().min(1).max(120),
  allocatedAmount: z.number().positive(),
  assignedItems: z
    .array(
      z.object({
        productId: z.string().uuid(),
        productName: z.string().optional(),
        flavourId: z.string().uuid().nullable().optional(),
        quantity: z.number().int().min(1),
        unitPrice: z.number().min(0).optional(),
        lineTotal: z.number().min(0),
      })
    )
    .optional(),
  paymentLegIndex: z.number().int().min(0).optional(),
});

const syncTxSchema = z.object({
  clientTxId: z.string().uuid(),
  receiptNumber: z.string().trim().min(3).max(64),
  terminalId: z.string().trim().min(1).max(64),
  items: z.array(syncItemSchema).min(1),
  discountAmount: z.number().min(0).optional(),
  discountReason: z.string().trim().max(240).optional(),
  discountAuthorizedBy: z.string().uuid().nullable().optional(),
  discountAuthToken: z.string().min(16).max(2048).optional(),
  cashierId: z.string().uuid().optional(),
  creatorAuthToken: z.string().min(16).max(2048).optional(),
  payments: z.array(syncPaymentLegSchema).min(1).optional(),
  splitAllocations: z.array(syncSplitAllocationSchema).optional(),
  paymentMethod: z.enum(['CASH', 'MPESA', 'IN_HOUSE']).optional(),
  amountTendered: z.number().min(0).optional(),
  mpesaPhone: z.string().trim().max(24).optional(),
  mpesaMode: z.enum(['PAYBILL_MANUAL', 'SEND_MONEY']).optional(),
  inHousePerson: z.string().trim().max(140).optional(),
  inHouseStatus: z.enum(['PAID', 'UNPAID']).optional(),
  inHousePaidMethod: z.enum(['CASH', 'MPESA']).optional(),
  soldAt: z.string().datetime(),
});

const batchSyncSchema = z.object({
  transactions: z.array(syncTxSchema).max(200),
});

syncRouter.post('/transactions', syncRateLimiter, async (req, res, next) => {
  try {
    const deviceIdHeader = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : '';
    const deviceTokenHeader =
      typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';
    let verifiedDeviceId: string | null = null;

    if (deviceIdHeader) {
      const devRes = await getDb().query<{ id: string; device_token_hash: string; is_active: boolean }>(
        'SELECT id, device_token_hash, is_active FROM pos_devices WHERE id = $1',
        [deviceIdHeader]
      );
      const dev = devRes.rows[0];
      if (!dev || !dev.is_active) {
        res.status(403).json({
          error: 'This POS device has been revoked or is not enrolled.',
          code: 'DEVICE_REVOKED',
        });
        return;
      }
      const tokenHash = crypto.createHash('sha256').update(deviceTokenHeader).digest('hex');
      if (!deviceTokenHeader || tokenHash !== dev.device_token_hash) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }
      verifiedDeviceId = dev.id;
      await getDb().query('UPDATE pos_devices SET last_seen_at = NOW(), last_sync_at = NOW() WHERE id = $1', [dev.id]);
    }

    const parsed = batchSyncSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sync batch payload', details: parsed.error.flatten() });
      return;
    }

    const results: Array<{
      clientTxId: string;
      status: 'SYNCED' | 'DEDUPLICATED' | 'CONFLICT' | 'NEEDS_DISCOUNT_APPROVAL' | 'REAUTH_REQUIRED' | 'ERROR';
      saleId?: string;
      receiptNumber?: string;
      saleStatus?: string;
      syncNotes?: string | null;
      error?: string;
    }> = [];

    for (const tx of parsed.data.transactions) {
      try {
        let effectiveActor: AuthenticatedUser = req.user!;
        if (tx.creatorAuthToken) {
          let payload: { sub?: string; tv?: number };
          try {
            payload = jwt.verify(tx.creatorAuthToken, env.jwtSecret) as { sub?: string; tv?: number };
          } catch {
            results.push({
              clientTxId: tx.clientTxId,
              status: 'REAUTH_REQUIRED',
              error: 'Original cashier session expired. Please re-authenticate to sync.',
            });
            continue;
          }
          if (!payload.sub || (tx.cashierId && tx.cashierId !== payload.sub)) {
            results.push({
              clientTxId: tx.clientTxId,
              status: 'REAUTH_REQUIRED',
              error: 'Offline creator credential does not match original cashier.',
            });
            continue;
          }
          const creatorRes = await getDb().query<AuthenticatedUser>(
            `SELECT id, username, full_name, email, email_verified, COALESCE(token_version, 1) AS token_version,
                    role, is_active, can_manage_products, can_manage_inventory, can_authorize_discounts,
                    can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
             FROM users WHERE id = $1`,
            [payload.sub]
          );
          const creator = creatorRes.rows[0];
          if (
            !creator ||
            !creator.is_active ||
            (payload.tv !== undefined && Number(payload.tv) !== Number(creator.token_version))
          ) {
            results.push({
              clientTxId: tx.clientTxId,
              status: 'REAUTH_REQUIRED',
              error: 'Original cashier account is inactive or session was invalidated.',
            });
            continue;
          }
          effectiveActor = creator;
        } else if (tx.cashierId && tx.cashierId !== req.user!.id) {
          let trustedDeviceCashier: AuthenticatedUser | null = null;
          if (verifiedDeviceId) {
            const enrolledCashierRes = await getDb().query<AuthenticatedUser>(
              `SELECT u.id, u.username, u.full_name, u.email, u.email_verified,
                      COALESCE(u.token_version, 1) AS token_version, u.role, u.is_active,
                      u.can_manage_products, u.can_manage_inventory, u.can_authorize_discounts,
                      u.can_manage_recipes, u.can_manage_suppliers_purchases, u.can_manage_shifts
               FROM users u
               JOIN device_offline_enrollments doe ON doe.user_id = u.id
               WHERE u.id = $1 AND doe.device_id = $2 AND u.is_active = TRUE AND doe.revoked_at IS NULL`,
              [tx.cashierId, verifiedDeviceId]
            );
            trustedDeviceCashier = enrolledCashierRes.rows[0] ?? null;
          }
          if (!trustedDeviceCashier) {
            results.push({
              clientTxId: tx.clientTxId,
              status: 'REAUTH_REQUIRED',
              error: 'Original cashier authentication token is required to sync this sale.',
            });
            continue;
          }
          effectiveActor = trustedDeviceCashier;
        }

        const resSale = await processSale(
          {
            ...tx,
            createdOffline: true,
            deviceId: verifiedDeviceId,
          },
          effectiveActor
        );

        results.push({
          clientTxId: tx.clientTxId,
          status: resSale.deduplicated
            ? 'DEDUPLICATED'
            : resSale.sale.sync_status === 'CONFLICT'
            ? 'CONFLICT'
            : 'SYNCED',
          saleId: resSale.sale.id,
          receiptNumber: resSale.sale.receipt_number,
          saleStatus: resSale.sale.status,
          syncNotes: resSale.sale.sync_notes,
        });
      } catch (err) {
        if (err instanceof ServiceError && err.code === 'NEEDS_DISCOUNT_APPROVAL') {
          results.push({
            clientTxId: tx.clientTxId,
            status: 'NEEDS_DISCOUNT_APPROVAL',
            error: err.message,
          });
        } else {
          results.push({
            clientTxId: tx.clientTxId,
            status: 'ERROR',
            error: err instanceof ServiceError ? err.message : 'Failed to synchronize transaction',
          });
        }
      }
    }

    res.json({ results });
  } catch (err) {
    next(err);
  }
});


// Offline Stock Purchases Batch Sync (Admin / authorized Manager only)
const syncPurchaseSchema = z.object({
  clientPurchaseId: z.string().uuid(),
  productId: z.string().uuid(),
  supplierId: z.string().uuid().nullable().optional(),
  packetsPurchased: z.number().finite().positive(),
  scoopsPerPacket: z.number().finite().positive().optional(),
  purchaseUnit: z.string().trim().min(1).max(32).optional(),
  subtotal: z.number().finite().min(0).optional(),
  totalCost: z.number().finite().min(0).optional(),
  vatTreatment: z.enum(['EXCLUSIVE', 'INCLUSIVE', 'EXEMPT']).default('EXEMPT'),
  vatRate: z.number().finite().min(0).max(1).optional(),
  purchaseDate: z.string(),
  notes: z.string().trim().max(400).optional(),
});

syncRouter.post('/purchases', syncRateLimiter, async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;

    const canManage =
      req.user!.role === 'ADMIN' ||
      (req.user!.role === 'MANAGER' && req.user!.can_manage_suppliers_purchases);
    if (!canManage) {
      res.status(403).json({ error: 'Not authorized to sync purchases' });
      return;
    }

    const parsed = z.object({ purchases: z.array(syncPurchaseSchema).max(200) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid purchase sync batch', details: parsed.error.flatten() });
      return;
    }

    const results: Array<{
      clientPurchaseId: string;
      status: 'SYNCED' | 'DEDUPLICATED' | 'ERROR';
      purchaseId?: string;
      error?: string;
    }> = [];

    for (const d of parsed.data.purchases) {
      try {
        const rate = d.vatTreatment === 'EXEMPT' ? 0 : Number(d.vatRate ?? 0.16);
        let subtotal = Number((d.subtotal ?? d.totalCost ?? 0).toFixed(2));
        let vatAmount = 0;
        let totalCost = subtotal;
        if (d.vatTreatment === 'EXCLUSIVE') {
          vatAmount = Number((subtotal * rate).toFixed(2));
          totalCost = Number((subtotal + vatAmount).toFixed(2));
        } else if (d.vatTreatment === 'INCLUSIVE') {
          totalCost = Number((d.totalCost ?? d.subtotal ?? 0).toFixed(2));
          subtotal = Number((totalCost / (1 + rate)).toFixed(2));
          vatAmount = Number((totalCost - subtotal).toFixed(2));
        }

        const outcome = await getDb().transaction(async (tx) => {
          const dup = await tx.query<{ id: string }>(
            'SELECT id FROM product_purchases WHERE client_purchase_id = $1',
            [d.clientPurchaseId]
          );
          if (dup.rows[0]) {
            return { status: 'DEDUPLICATED' as const, purchaseId: dup.rows[0].id };
          }

          const prodRes = await tx.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [
            d.productId,
          ]);
          const prod = prodRes.rows[0];
          if (!prod) {
            return { status: 'ERROR' as const, error: 'Product not found' };
          }

          const conversionRate = round4(Number(d.scoopsPerPacket ?? prod.scoops_per_packet ?? 1));
          const totalScoops = Math.round(d.packetsPurchased * conversionRate);
          if (totalScoops <= 0) {
            return { status: 'ERROR' as const, error: 'Calculated scoops must be at least 1' };
          }
          const purchaseUnit = d.purchaseUnit || prod.purchase_unit || 'Packet';
          const costPerScoop = round4(totalCost / totalScoops);

          const ins = await tx.query<{ id: string }>(
            `INSERT INTO product_purchases (
              product_id, supplier_id, client_purchase_id, packets_purchased, scoops_per_packet_snapshot,
              purchase_unit, total_scoops_received, subtotal, vat_rate, vat_amount, vat_treatment,
              total_cost, cost_per_scoop, purchase_date, notes, actor_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
            RETURNING id`,
            [
              prod.id,
              d.supplierId ?? null,
              d.clientPurchaseId,
              round4(d.packetsPurchased),
              conversionRate,
              purchaseUnit,
              totalScoops,
              subtotal,
              round6(rate),
              vatAmount,
              d.vatTreatment,
              totalCost,
              costPerScoop,
              new Date(d.purchaseDate),
              d.notes ?? null,
              req.user!.id,
            ]
          );

          const updProd = await tx.query<{ stock_units: number }>(
            `UPDATE products SET
              stock_units = stock_units + $1,
              scoops_per_packet = $2,
              purchase_unit = $3,
              last_purchase_cost = $4,
              updated_at = NOW()
             WHERE id = $5
             RETURNING stock_units`,
            [totalScoops, conversionRate, purchaseUnit, totalCost, prod.id]
          );

          await tx.query(
            `INSERT INTO product_stock_movements (
              product_id, flavour_id, movement_type, quantity_delta, balance_after,
              reference_type, reference_id, reason, actor_id
            ) VALUES ($1, $2, 'PURCHASE', $3, $4, 'product_purchase', $5, $6, $7)`,
            [
              prod.id,
              prod.flavour_id ?? null,
              totalScoops,
              Number(updProd.rows[0]?.stock_units ?? 0),
              ins.rows[0].id,
              d.notes?.trim() || 'Offline purchase sync',
              req.user!.id,
            ]
          );

          if (prod.flavour_id) {
            await tx.query(
              'UPDATE flavours SET stock_units = stock_units + $1, updated_at = NOW() WHERE id = $2',
              [totalScoops, prod.flavour_id]
            );
          }

          await recordAudit(
            {
              actorId: req.user!.id,
              action: 'OFFLINE_PURCHASE_SYNCED',
              entityType: 'product_purchase',
              entityId: ins.rows[0].id,
              details: {
                clientPurchaseId: d.clientPurchaseId,
                product: prod.name,
                total_scoops_received: totalScoops,
                total_cost: totalCost,
              },
              terminalId: req.terminalId,
            },
            tx
          );

          return { status: 'SYNCED' as const, purchaseId: ins.rows[0].id };
        });

        results.push({ clientPurchaseId: d.clientPurchaseId, ...outcome });
      } catch (err) {
        results.push({
          clientPurchaseId: d.clientPurchaseId,
          status: 'ERROR',
          error: err instanceof ServiceError ? err.message : 'Failed to sync purchase',
        });
      }
    }

    res.json({ results });
  } catch (err) {
    next(err);
  }
});


// Offline Daily Expenditures Batch Sync (always created as PENDING_APPROVAL; Admin approval required)
const syncExpenditureSchema = z.object({
  clientExpenseId: z.string().uuid(),
  purchasedByName: z.string().trim().min(2).max(120),
  description: z.string().trim().min(2).max(240),
  category: z.string().trim().min(2).max(64),
  quantity: z.number().finite().positive().max(100000),
  unitOfMeasure: z.string().trim().min(1).max(32),
  unitCost: z.number().finite().min(0).max(10000000),
  receiptReference: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(500).optional(),
  submittedAt: z.string().datetime().optional(),
});

syncRouter.post('/expenditures', syncRateLimiter, async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;

    const parsed = z
      .object({ expenditures: z.array(syncExpenditureSchema).max(200) })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid expenditure sync batch', details: parsed.error.flatten() });
      return;
    }

    const results: Array<{
      clientExpenseId: string;
      status: 'SYNCED' | 'DEDUPLICATED' | 'ERROR';
      expenditureId?: string;
      error?: string;
    }> = [];

    for (const d of parsed.data.expenditures) {
      try {
        const totalCost = Number((d.quantity * d.unitCost).toFixed(2));
        const outcome = await getDb().transaction(async (tx) => {
          const dup = await tx.query<{ id: string }>(
            'SELECT id FROM daily_expenditures WHERE client_expense_id = $1',
            [d.clientExpenseId]
          );
          if (dup.rows[0]) {
            return { status: 'DEDUPLICATED' as const, expenditureId: dup.rows[0].id };
          }

          const ins = await tx.query<{ id: string }>(
            `INSERT INTO daily_expenditures (
              client_expense_id, purchased_by_name, description, category,
              quantity, unit_of_measure, unit_cost, total_cost,
              receipt_reference, notes, status, submitted_by, submitted_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING_APPROVAL', $11, $12)
            RETURNING id`,
            [
              d.clientExpenseId,
              d.purchasedByName,
              d.description,
              d.category,
              d.quantity,
              d.unitOfMeasure,
              d.unitCost,
              totalCost,
              d.receiptReference ?? null,
              d.notes ?? null,
              req.user!.id,
              d.submittedAt ? new Date(d.submittedAt) : new Date(),
            ]
          );

          await recordAudit(
            {
              actorId: req.user!.id,
              action: 'OFFLINE_EXPENDITURE_SYNCED',
              entityType: 'daily_expenditure',
              entityId: ins.rows[0].id,
              details: {
                clientExpenseId: d.clientExpenseId,
                description: d.description,
                total_cost: totalCost,
              },
              terminalId: req.terminalId,
            },
            tx
          );

          return { status: 'SYNCED' as const, expenditureId: ins.rows[0].id };
        });

        results.push({ clientExpenseId: d.clientExpenseId, ...outcome });
      } catch (err) {
        results.push({
          clientExpenseId: d.clientExpenseId,
          status: 'ERROR',
          error: err instanceof ServiceError ? err.message : 'Failed to sync expenditure',
        });
      }
    }

    res.json({ results });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// Hybrid Device Enrollment, Snapshot Pull, and Stock Discrepancy Management
// ============================================================================

const enrollDeviceSchema = z.object({
  deviceId: z.string().uuid().optional(),
  deviceName: z.string().trim().min(2).max(120),
  terminalCode: z.string().trim().min(2).max(64),
  offlineTtlDays: z.number().int().min(1).max(90).optional(),
});

syncRouter.post('/devices/enroll', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = enrollDeviceSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid device enrollment payload', details: parsed.error.flatten() });
      return;
    }

    const { deviceName, terminalCode } = parsed.data;
    const ttlDays = parsed.data.offlineTtlDays ?? 30;
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    const db = getDb();
    const enrolled = await db.transaction(async (tx) => {
      const deviceId = parsed.data.deviceId || crypto.randomUUID();
      await tx.query(
        `INSERT INTO pos_devices (id, device_name, terminal_code, device_token_hash, enrolled_by, is_active, revoked_at, revoked_by, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, TRUE, NULL, NULL, NOW())
         ON CONFLICT (id) DO UPDATE SET
           device_name = EXCLUDED.device_name,
           terminal_code = EXCLUDED.terminal_code,
           device_token_hash = EXCLUDED.device_token_hash,
           enrolled_by = EXCLUDED.enrolled_by,
           is_active = TRUE,
           revoked_at = NULL,
           revoked_by = NULL,
           updated_at = NOW()`,
        [deviceId, deviceName, terminalCode, tokenHash, req.user!.id]
      );

      // Enroll active staff members with device-bound offline credential metadata (expires in ttlDays)
      const activeUsers = await tx.query<{ id: string; password_hash: string }>(
        'SELECT id, password_hash FROM users WHERE is_active = TRUE'
      );
      const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
      for (const u of activeUsers.rows) {
        const deviceBoundVerifier = crypto
          .createHmac('sha256', tokenHash)
          .update(`${deviceId}:${u.id}:${u.password_hash}`)
          .digest('hex');
        const packedVerifier = JSON.stringify({
          alg: 'pghash+hmac-v1',
          hash: u.password_hash,
          binding: deviceBoundVerifier,
        });
        await tx.query(
          `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at, revoked_at)
           VALUES ($1, $2, $3, $4, NULL)
           ON CONFLICT (device_id, user_id) DO UPDATE SET
             offline_verifier_hash = EXCLUDED.offline_verifier_hash,
             expires_at = EXCLUDED.expires_at,
             revoked_at = NULL,
             updated_at = NOW()`,
          [deviceId, u.id, packedVerifier, expiresAt]
        );
      }

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'DEVICE_ENROLLED',
          entityType: 'pos_device',
          entityId: deviceId,
          details: { deviceName, terminalCode, offlineTtlDays: ttlDays },
          terminalId: req.terminalId,
        },
        tx
      );

      return { deviceId, expiresAt: expiresAt.toISOString() };
    });

    res.status(201).json({
      deviceId: enrolled.deviceId,
      deviceToken: rawToken,
      deviceName,
      terminalCode,
      expiresAt: enrolled.expiresAt,
    });
  } catch (err) {
    next(err);
  }
});

syncRouter.get('/devices', requireRole('ADMIN', 'MANAGER'), async (_req, res, next) => {
  try {
    const resDevices = await getDb().query(
      `SELECT id, device_name, terminal_code, is_active, revoked_at, last_seen_at, last_sync_at, created_at
       FROM pos_devices
       ORDER BY created_at DESC`
    );
    res.json({ devices: resDevices.rows });
  } catch (err) {
    next(err);
  }
});

syncRouter.post('/devices/:id/revoke', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const deviceId = String(req.params.id);
    const db = getDb();
    const updated = await db.transaction(async (tx) => {
      const resDev = await tx.query<{ id: string; device_name: string }>(
        `UPDATE pos_devices
         SET is_active = FALSE, revoked_at = NOW(), revoked_by = $2, updated_at = NOW()
         WHERE id = $1
         RETURNING id, device_name`,
        [deviceId, req.user!.id]
      );
      if (!resDev.rows[0]) return null;

      await tx.query(
        'UPDATE device_offline_enrollments SET revoked_at = NOW(), updated_at = NOW() WHERE device_id = $1',
        [deviceId]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'DEVICE_REVOKED',
          entityType: 'pos_device',
          entityId: deviceId,
          details: { deviceName: resDev.rows[0].device_name },
          terminalId: req.terminalId,
        },
        tx
      );
      return resDev.rows[0];
    });

    if (!updated) {
      res.status(404).json({ error: 'Device not found' });
      return;
    }
    res.json({ success: true, device: updated });
  } catch (err) {
    next(err);
  }
});

syncRouter.post('/identities/sync', syncRateLimiter, async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;
    if (!devCheck.deviceId) {
      res.status(403).json({ error: 'Device credentials are required.', code: 'DEVICE_UNAUTHORIZED' });
      return;
    }

    const db = getDb();
    const devRes = await db.query<{
      id: string;
      device_token_hash: string;
      is_active: boolean;
      revoked_at: string | null;
    }>('SELECT id, device_token_hash, is_active, revoked_at FROM pos_devices WHERE id = $1', [devCheck.deviceId]);
    const dev = devRes.rows[0];
    if (!dev || !dev.is_active || dev.revoked_at) {
      res.status(403).json({
        error: 'This POS device has been revoked or is not enrolled.',
        code: 'DEVICE_REVOKED',
      });
      return;
    }

    const ttlDays = Math.min(90, Math.max(1, Number(process.env.HYBRID_OFFLINE_TTL_DAYS || 30)));
    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);

    const summary = await db.transaction(async (tx) => {
      const usersRes = await tx.query<{ id: string; password_hash: string; is_active: boolean }>(
        'SELECT id, password_hash, is_active FROM users'
      );

      let activeCount = 0;
      const deactivatedIds: string[] = [];

      for (const u of usersRes.rows) {
        if (!u.is_active) {
          deactivatedIds.push(u.id);
          continue;
        }
        activeCount += 1;
        const deviceBoundVerifier = crypto
          .createHmac('sha256', dev.device_token_hash)
          .update(`${dev.id}:${u.id}:${u.password_hash}`)
          .digest('hex');
        const packedVerifier = JSON.stringify({
          alg: 'pghash+hmac-v1',
          hash: u.password_hash,
          binding: deviceBoundVerifier,
        });

        await tx.query(
          `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at, revoked_at)
           VALUES ($1, $2, $3, $4, NULL)
           ON CONFLICT (device_id, user_id) DO UPDATE SET
             offline_verifier_hash = EXCLUDED.offline_verifier_hash,
             expires_at = EXCLUDED.expires_at,
             revoked_at = NULL,
             updated_at = NOW()`,
          [dev.id, u.id, packedVerifier, expiresAt]
        );
      }

      if (deactivatedIds.length > 0) {
        await tx.query(
          `UPDATE device_offline_enrollments
           SET revoked_at = NOW(), updated_at = NOW()
           WHERE device_id = $1 AND user_id = ANY($2::uuid[]) AND revoked_at IS NULL`,
          [dev.id, deactivatedIds]
        );
      }

      return { activeCount, deactivatedCount: deactivatedIds.length };
    });

    res.json({
      success: true,
      deviceId: dev.id,
      activeUsersCount: summary.activeCount,
      deactivatedUsersCount: summary.deactivatedCount,
    });
  } catch (err) {
    next(err);
  }
});

syncRouter.get('/snapshot', syncRateLimiter, async (req, res, next) => {
  try {
    const deviceId = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : '';
    const deviceToken = typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';

    if (deviceId) {
      if (!UUID_FORMAT_REGEX.test(deviceId)) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }
      const devRes = await getDb().query<{
        id: string;
        device_token_hash: string;
        is_active: boolean;
        revoked_at: string | null;
      }>('SELECT id, device_token_hash, is_active, revoked_at FROM pos_devices WHERE id = $1', [deviceId]);
      const dev = devRes.rows[0];
      if (!dev || !dev.is_active || dev.revoked_at) {
        res.status(403).json({
          error: 'This POS device has been revoked by an administrator.',
          code: 'DEVICE_REVOKED',
        });
        return;
      }
      const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
      if (!deviceToken || tokenHash !== dev.device_token_hash) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }
      await getDb().query('UPDATE pos_devices SET last_seen_at = NOW() WHERE id = $1', [deviceId]);
    }

    const db = getDb();
    const [categories, flavours, products, suppliers, ingredients, settings, enrollments, deactivatedUsers] =
      await db.transaction(async (tx) => {
        if (!isSqliteDb(db)) {
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        }
        return Promise.all([
          tx.query('SELECT * FROM categories ORDER BY sort_order, name'),
          tx.query('SELECT * FROM flavours ORDER BY name'),
          tx.query('SELECT * FROM products ORDER BY name'),
          tx.query('SELECT * FROM suppliers ORDER BY name'),
          tx.query('SELECT * FROM ingredients ORDER BY name'),
          tx.query('SELECT key, value FROM settings'),
          deviceId
            ? tx.query(
                `SELECT u.id, u.username, u.full_name, u.email, u.email_verified, u.role, u.is_active,
                        u.can_manage_products, u.can_manage_inventory, u.can_authorize_discounts,
                        u.can_manage_recipes, u.can_manage_suppliers_purchases, u.can_manage_shifts,
                        COALESCE(u.token_version, 1) AS token_version,
                        doe.offline_verifier_hash, doe.expires_at, doe.revoked_at
                 FROM device_offline_enrollments doe
                 JOIN users u ON u.id = doe.user_id
                 WHERE doe.device_id = $1 AND doe.revoked_at IS NULL AND doe.expires_at > NOW() AND u.is_active = TRUE`,
                [deviceId]
              )
            : Promise.resolve({ rows: [] }),
          deviceId
            ? tx.query<{ id: string }>('SELECT id FROM users WHERE is_active = FALSE')
            : Promise.resolve({ rows: [] }),
        ]);
      });

    res.json({
      snapshotAt: new Date().toISOString(),
      categories: categories.rows,
      flavours: flavours.rows,
      products: products.rows,
      suppliers: suppliers.rows,
      ingredients: ingredients.rows,
      settings: settings.rows,
      enrolledUsers: enrollments.rows,
      deactivatedUserIds: deactivatedUsers.rows.map((r: { id: string }) => r.id),
    });
  } catch (err) {
    next(err);
  }
});

syncRouter.get('/discrepancies', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
    const params: any[] = [];
    let where = '';
    if (status && ['OPEN', 'ACKNOWLEDGED', 'ADJUSTED'].includes(status)) {
      where = 'WHERE sd.status = $1';
      params.push(status);
    }

    const resRows = await getDb().query(
      `SELECT sd.*, p.name AS product_name, p.stock_units AS current_stock_units,
              f.name AS flavour_name, s.receipt_number, s.sold_at,
              pd.device_name, pd.terminal_code,
              u.full_name AS reviewed_by_name
       FROM stock_discrepancies sd
       LEFT JOIN products p ON p.id = sd.product_id
       LEFT JOIN flavours f ON f.id = sd.flavour_id
       LEFT JOIN sales s ON s.id = sd.sale_id
       LEFT JOIN pos_devices pd ON pd.id = sd.device_id
       LEFT JOIN users u ON u.id = sd.reviewed_by
       ${where}
       ORDER BY sd.created_at DESC
       LIMIT 200`,
      params
    );

    res.json({ discrepancies: resRows.rows });
  } catch (err) {
    next(err);
  }
});

const resolveDiscrepancySchema = z.object({
  status: z.enum(['ACKNOWLEDGED', 'ADJUSTED']).default('ACKNOWLEDGED'),
  resolutionNotes: z.string().trim().min(2).max(500),
  adjustmentDelta: z.number().finite().optional(),
});

syncRouter.post('/discrepancies/:id/resolve', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const discrepancyId = String(req.params.id);
    const parsed = resolveDiscrepancySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid discrepancy resolution payload' });
      return;
    }

    const { status, resolutionNotes, adjustmentDelta } = parsed.data;
    const db = getDb();

    const resolved = await db.transaction(async (tx) => {
      const curRes = await tx.query<{
        id: string;
        product_id: string | null;
        flavour_id: string | null;
        status: string;
      }>('SELECT id, product_id, flavour_id, status FROM stock_discrepancies WHERE id = $1 FOR UPDATE', [
        discrepancyId,
      ]);
      const cur = curRes.rows[0];
      if (!cur) return null;

      let stockMovementId: string | null = null;
      if (status === 'ADJUSTED' && adjustmentDelta !== undefined && adjustmentDelta !== 0 && cur.product_id) {
        const upd = await tx.query<{ stock_units: number }>(
          'UPDATE products SET stock_units = GREATEST(stock_units + $1, 0), updated_at = NOW() WHERE id = $2 RETURNING stock_units',
          [adjustmentDelta, cur.product_id]
        );
        const balAfter = Number(upd.rows[0]?.stock_units ?? 0);
        const mov = await tx.query<{ id: string }>(
          `INSERT INTO product_stock_movements (
            product_id, flavour_id, movement_type, quantity_delta, balance_after,
            reference_type, reference_id, reason, actor_id
          ) VALUES ($1, $2, 'MANUAL_ADJUSTMENT', $3, $4, 'STOCK_DISCREPANCY', $5, $6, $7)
          RETURNING id`,
          [cur.product_id, cur.flavour_id, adjustmentDelta, balAfter, discrepancyId, resolutionNotes, req.user!.id]
        );
        stockMovementId = mov.rows[0]?.id ?? null;
      }

      const updDisc = await tx.query(
        `UPDATE stock_discrepancies
         SET status = $2, reviewed_by = $3, reviewed_at = NOW(),
             resolution_notes = $4, stock_movement_id = COALESCE($5, stock_movement_id),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [discrepancyId, status, req.user!.id, resolutionNotes, stockMovementId]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'STOCK_DISCREPANCY_RESOLVED',
          entityType: 'stock_discrepancy',
          entityId: discrepancyId,
          details: { status, resolutionNotes, adjustmentDelta: adjustmentDelta ?? 0, stockMovementId },
          terminalId: req.terminalId,
        },
        tx
      );

      return updDisc.rows[0];
    });

    if (!resolved) {
      res.status(404).json({ error: 'Stock discrepancy not found' });
      return;
    }

    res.json({ discrepancy: resolved });
  } catch (err) {
    next(err);
  }
});

async function verifyOptionalSyncDevice(
  req: { headers: Record<string, any> },
  res: { status: (code: number) => { json: (body: any) => void } }
): Promise<{ ok: boolean; deviceId: string | null }> {
  const deviceIdHeader = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : '';
  const deviceTokenHeader =
    typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';
  if (!deviceIdHeader) return { ok: true, deviceId: null };
  if (!UUID_FORMAT_REGEX.test(deviceIdHeader)) {
    res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
    return { ok: false, deviceId: null };
  }

  const devRes = await getDb().query<{ id: string; device_token_hash: string; is_active: boolean }>(
    'SELECT id, device_token_hash, is_active FROM pos_devices WHERE id = $1',
    [deviceIdHeader]
  );
  const dev = devRes.rows[0];
  if (!dev || !dev.is_active) {
    res.status(403).json({
      error: 'This POS device has been revoked or is not enrolled.',
      code: 'DEVICE_REVOKED',
    });
    return { ok: false, deviceId: null };
  }
  const tokenHash = crypto.createHash('sha256').update(deviceTokenHeader).digest('hex');
  if (!deviceTokenHeader || tokenHash !== dev.device_token_hash) {
    res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
    return { ok: false, deviceId: null };
  }
  await getDb().query('UPDATE pos_devices SET last_seen_at = NOW(), last_sync_at = NOW() WHERE id = $1', [dev.id]);
  return { ok: true, deviceId: dev.id };
}

const syncShiftEventSchema = z.object({
  clientEventId: z.string().uuid(),
  action: z.enum(['OPEN', 'CASH_MOVEMENT', 'CLOSE']),
  shiftId: z.string().uuid(),
  cashierId: z.string().uuid().optional(),
  terminalId: z.string().trim().max(64).optional(),
  openingFloat: z.number().min(0).optional(),
  openedAt: z.string().optional(),
  movementId: z.string().uuid().optional(),
  type: z.enum(['PAYOUT', 'WITHDRAWAL', 'FLOAT_TOPUP']).optional(),
  amount: z.number().positive().optional(),
  reason: z.string().trim().max(240).optional(),
  actualClosingCash: z.number().min(0).optional(),
  closingNotes: z.string().trim().max(400).optional(),
  closedAt: z.string().optional(),
});

syncRouter.post('/shifts', syncRateLimiter, async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;

    const batch = z.object({ shifts: z.array(syncShiftEventSchema).max(200) }).safeParse(req.body);
    if (!batch.success) {
      res.status(400).json({ error: 'Invalid shift sync payload', details: batch.error.flatten() });
      return;
    }

    const db = getDb();
    const results: Array<{ clientEventId: string; status: 'SYNCED' | 'DEDUPLICATED' | 'ERROR'; error?: string }> = [];

    for (const ev of batch.data.shifts) {
      try {
        const outcome = await db.transaction(async (tx) => {
          const dupAudit = await tx.query(
            `SELECT id FROM audit_logs WHERE action = 'OFFLINE_SHIFT_EVENT_SYNCED' AND entity_id = $1 LIMIT 1`,
            [ev.clientEventId]
          );
          if (dupAudit.rows.length > 0) return { status: 'DEDUPLICATED' as const };

          if (ev.action === 'OPEN') {
            const exists = await tx.query('SELECT id FROM shifts WHERE id = $1', [ev.shiftId]);
            if (exists.rows.length > 0) return { status: 'DEDUPLICATED' as const };
            await tx.query(
              `INSERT INTO shifts (id, cashier_id, terminal_id, status, opening_float, opened_at)
               VALUES ($1, $2, $3, 'OPEN', $4, $5)
               ON CONFLICT (id) DO NOTHING`,
              [
                ev.shiftId,
                ev.cashierId || req.user!.id,
                ev.terminalId || 'HYBRID-POS',
                ev.openingFloat ?? 0,
                ev.openedAt ? new Date(ev.openedAt) : new Date(),
              ]
            );
          } else if (ev.action === 'CASH_MOVEMENT') {
            const movId = ev.movementId || ev.clientEventId;
            const exists = await tx.query('SELECT id FROM shift_cash_movements WHERE id = $1', [movId]);
            if (exists.rows.length > 0) return { status: 'DEDUPLICATED' as const };
            await tx.query(
              `INSERT INTO shift_cash_movements (id, shift_id, type, amount, reason, actor_id)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT (id) DO NOTHING`,
              [movId, ev.shiftId, ev.type || 'PAYOUT', ev.amount ?? 0, ev.reason || 'Offline movement', req.user!.id]
            );
          } else if (ev.action === 'CLOSE') {
            await tx.query(
              `UPDATE shifts
               SET status = 'CLOSED',
                   actual_closing_cash = COALESCE($2, actual_closing_cash),
                   closing_notes = COALESCE($3, closing_notes),
                   closed_at = COALESCE(closed_at, $4)
               WHERE id = $1 AND status = 'OPEN'`,
              [
                ev.shiftId,
                ev.actualClosingCash ?? 0,
                ev.closingNotes ?? null,
                ev.closedAt ? new Date(ev.closedAt) : new Date(),
              ]
            );
          }

          await recordAudit(
            {
              actorId: req.user!.id,
              action: 'OFFLINE_SHIFT_EVENT_SYNCED',
              entityType: 'shift_sync',
              entityId: ev.clientEventId,
              details: { action: ev.action, shiftId: ev.shiftId },
              terminalId: req.terminalId,
            },
            tx
          );
          return { status: 'SYNCED' as const };
        });
        results.push({ clientEventId: ev.clientEventId, ...outcome });
      } catch (err: any) {
        results.push({ clientEventId: ev.clientEventId, status: 'ERROR', error: err?.message || 'Shift sync failed' });
      }
    }
    res.json({ results });
  } catch (err) {
    next(err);
  }
});

const syncSettlementSchema = z.object({
  clientSettlementId: z.string().uuid(),
  paymentId: z.string().uuid().optional(),
  saleId: z.string().uuid().optional(),
  saleClientTxId: z.string().uuid().nullable().optional(),
  receiptNumber: z.string().nullable().optional(),
  amount: z.number().positive(),
  settledMethod: z.enum(['CASH', 'MPESA']),
  transactionReference: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(300).optional(),
});

syncRouter.post('/in-house-settlements', syncRateLimiter, async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;

    const batch = z.object({ settlements: z.array(syncSettlementSchema).max(200) }).safeParse(req.body);
    if (!batch.success) {
      res.status(400).json({ error: 'Invalid settlement sync payload', details: batch.error.flatten() });
      return;
    }

    const db = getDb();
    const results: Array<{ clientSettlementId: string; status: 'SYNCED' | 'DEDUPLICATED' | 'ERROR'; error?: string }> = [];

    for (const st of batch.data.settlements) {
      try {
        const outcome = await db.transaction(async (tx) => {
          const dup = await tx.query('SELECT id FROM in_house_settlements WHERE client_settlement_id = $1', [
            st.clientSettlementId,
          ]);
          if (dup.rows.length > 0) return { status: 'DEDUPLICATED' as const };

          let payRow: any = null;
          if (st.paymentId) {
            const pRes = await tx.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [st.paymentId]);
            payRow = pRes.rows[0];
          }
          if (!payRow && st.saleClientTxId) {
            const pRes = await tx.query(
              `SELECT p.* FROM payments p JOIN sales s ON s.id = p.sale_id
               WHERE s.client_tx_id = $1 AND p.method = 'IN_HOUSE' LIMIT 1 FOR UPDATE OF p`,
              [st.saleClientTxId]
            );
            payRow = pRes.rows[0];
          }
          if (!payRow) {
            throw new ServiceError(404, 'Matching central in-house payment not found yet');
          }

          const orig = Number(payRow.amount);
          const curPaid = Number(payRow.in_house_amount_paid || 0);
          const nextPaid = Number(Math.min(orig, curPaid + st.amount).toFixed(2));
          const nextStatus = orig - nextPaid <= 0 ? 'PAID' : 'PARTIALLY_PAID';

          await tx.query(
            `INSERT INTO in_house_settlements (
              payment_id, sale_id, client_settlement_id, amount, settled_method, transaction_reference, received_by, notes
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              payRow.id,
              payRow.sale_id,
              st.clientSettlementId,
              st.amount,
              st.settledMethod,
              st.transactionReference ?? null,
              req.user!.id,
              st.notes ?? null,
            ]
          );

          await tx.query(
            `UPDATE payments SET
              in_house_amount_paid = $1,
              in_house_status = $2,
              in_house_settled = $3,
              in_house_settled_at = NOW(),
              in_house_settled_method = $4,
              in_house_settled_by = $5,
              transaction_reference = COALESCE($6, transaction_reference)
             WHERE id = $7`,
            [
              nextPaid,
              nextStatus,
              nextStatus === 'PAID',
              st.settledMethod,
              req.user!.id,
              st.transactionReference ?? null,
              payRow.id,
            ]
          );

          await recordAudit(
            {
              actorId: req.user!.id,
              action: 'OFFLINE_IN_HOUSE_SETTLEMENT_SYNCED',
              entityType: 'payment',
              entityId: payRow.id,
              details: { clientSettlementId: st.clientSettlementId, amount: st.amount },
              terminalId: req.terminalId,
            },
            tx
          );
          return { status: 'SYNCED' as const };
        });
        results.push({ clientSettlementId: st.clientSettlementId, ...outcome });
      } catch (err: any) {
        results.push({
          clientSettlementId: st.clientSettlementId,
          status: 'ERROR',
          error: err instanceof ServiceError ? err.message : 'Settlement sync failed',
        });
      }
    }
    res.json({ results });
  } catch (err) {
    next(err);
  }
});

const syncStockAdjustmentSchema = z.object({
  clientAdjustmentId: z.string().uuid(),
  productId: z.string().uuid(),
  stockUnitsDelta: z.number().finite(),
  reason: z.string().trim().max(240).optional(),
});

syncRouter.post('/stock-adjustments', syncRateLimiter, requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;

    const batch = z.object({ adjustments: z.array(syncStockAdjustmentSchema).max(200) }).safeParse(req.body);
    if (!batch.success) {
      res.status(400).json({ error: 'Invalid stock adjustment sync payload', details: batch.error.flatten() });
      return;
    }

    const db = getDb();
    const results: Array<{ clientAdjustmentId: string; status: 'SYNCED' | 'DEDUPLICATED' | 'ERROR'; error?: string }> =
      [];

    for (const adj of batch.data.adjustments) {
      try {
        const outcome = await db.transaction(async (tx) => {
          const dup = await tx.query(
            `SELECT id FROM audit_logs WHERE action = 'OFFLINE_STOCK_ADJUSTMENT_SYNCED' AND entity_id = $1 LIMIT 1`,
            [adj.clientAdjustmentId]
          );
          if (dup.rows.length > 0) return { status: 'DEDUPLICATED' as const };

          const prodRes = await tx.query<{ id: string; flavour_id: string | null; stock_units: number }>(
            'SELECT id, flavour_id, stock_units FROM products WHERE id = $1 FOR UPDATE',
            [adj.productId]
          );
          const prod = prodRes.rows[0];
          if (!prod) throw new ServiceError(404, 'Product not found');

          const upd = await tx.query<{ stock_units: number }>(
            'UPDATE products SET stock_units = GREATEST(0, stock_units + $1), updated_at = NOW() WHERE id = $2 RETURNING stock_units',
            [adj.stockUnitsDelta, prod.id]
          );
          const balAfter = Number(upd.rows[0]?.stock_units ?? 0);

          await tx.query(
            `INSERT INTO product_stock_movements (
              product_id, flavour_id, movement_type, quantity_delta, balance_after,
              reference_type, reference_id, reason, actor_id
            ) VALUES ($1, $2, 'MANUAL_ADJUSTMENT', $3, $4, 'stock_adjustment_sync', $5, $6, $7)`,
            [
              prod.id,
              prod.flavour_id,
              adj.stockUnitsDelta,
              balAfter,
              adj.clientAdjustmentId,
              adj.reason || 'Offline stock adjustment sync',
              req.user!.id,
            ]
          );
          if (prod.flavour_id) {
            await tx.query(
              'UPDATE flavours SET stock_units = GREATEST(0, stock_units + $1), updated_at = NOW() WHERE id = $2',
              [adj.stockUnitsDelta, prod.flavour_id]
            );
          }

          await recordAudit(
            {
              actorId: req.user!.id,
              action: 'OFFLINE_STOCK_ADJUSTMENT_SYNCED',
              entityType: 'stock_adjustment',
              entityId: adj.clientAdjustmentId,
              details: { productId: prod.id, delta: adj.stockUnitsDelta, balanceAfter: balAfter },
              terminalId: req.terminalId,
            },
            tx
          );
          return { status: 'SYNCED' as const };
        });
        results.push({ clientAdjustmentId: adj.clientAdjustmentId, ...outcome });
      } catch (err: any) {
        results.push({
          clientAdjustmentId: adj.clientAdjustmentId,
          status: 'ERROR',
          error: err instanceof ServiceError ? err.message : 'Stock adjustment sync failed',
        });
      }
    }
    res.json({ results });
  } catch (err) {
    next(err);
  }
});
