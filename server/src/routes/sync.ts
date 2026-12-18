import crypto from 'node:crypto';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import { DbExecutor, getDb, isSqliteDb } from '../db/pool.js';
import { AuthenticatedUser, requireAuth, requireRole } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { processSale, ServiceError } from '../services/salesService.js';
import { recordAudit } from '../utils/audit.js';
import {
  decryptRecoveryToken,
  encryptRecoveryToken,
  generateActivationCode,
  hashActivationCode,
  normalizeActivationCode,
} from '../utils/activationCodes.js';
import { isMpesaRefUsed, lockMpesaRef, normalizeAndValidateMpesaRef } from '../utils/mpesaRef.js';
import { toVersionedProductImageUrl } from '../utils/imageValidation.js';
import { signOfflineStaffAuthToken, verifyOfflineStaffAuthToken } from '../utils/offlineStaffAuth.js';
import { round4, round6 } from '../utils/units.js';

export const syncRouter = Router();

const UUID_FORMAT_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeTokenEqual(a: string, bHashHex: string): boolean {
  const aHash = crypto.createHash('sha256').update(a).digest('hex');
  const bufA = Buffer.from(aHash, 'utf8');
  const bufB = Buffer.from(bHashHex, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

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
    if (req.path === '/devices/activate' && req.method === 'POST') {
      next();
      return;
    }
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const hasDeviceIdHeader = Object.prototype.hasOwnProperty.call(req.headers, 'x-device-id');
    const deviceIdHeader = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : '';
    const hasDeviceTokenHeader = Object.prototype.hasOwnProperty.call(req.headers, 'x-device-token');
    const deviceTokenHeader =
      typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';

    const isDeviceCapablePath = DEVICE_SYNC_PATHS.has(req.path);
    const hasDeviceHeaders = hasDeviceIdHeader || hasDeviceTokenHeader;

    if (isDeviceCapablePath && hasDeviceHeaders) {
      if (!deviceIdHeader || !UUID_FORMAT_REGEX.test(deviceIdHeader)) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }

      const devRes = await getDb().query<{
        id: string;
        device_name: string;
        terminal_code: string;
        device_token_hash: string;
        is_active: boolean;
        revoked_at: string | null;
      }>(
        'SELECT id, device_name, terminal_code, device_token_hash, is_active, revoked_at FROM pos_devices WHERE id = $1',
        [deviceIdHeader]
      );
      const dev = devRes.rows[0];
      if (!dev || !dev.is_active || dev.revoked_at) {
        res.status(403).json({
          error: 'This POS device has been revoked or is not enrolled.',
          code: 'DEVICE_REVOKED',
        });
        return;
      }
      if (!deviceTokenHeader || !safeTokenEqual(deviceTokenHeader, dev.device_token_hash)) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }
      req.device = {
        deviceId: dev.id,
        deviceName: dev.device_name,
        terminalCode: dev.terminal_code,
        isActive: dev.is_active,
      };
      req.terminalId = dev.terminal_code;
    }

    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      try {
        const payload = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] }) as {
          sub?: string;
          tv?: number;
        };
        if (!payload.sub || typeof payload.tv !== 'number' || !Number.isFinite(payload.tv)) {
          throw new Error('Invalid JWT claims');
        }
        const userRes = await getDb().query<AuthenticatedUser>(
          `SELECT id, username, full_name, email, email_verified, COALESCE(token_version, 1) AS token_version,
                  role, is_active, can_manage_products, can_manage_inventory, can_authorize_discounts,
                  can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
           FROM users WHERE id = $1`,
          [payload.sub]
        );
        const user = userRes.rows[0];
        if (!user || !user.is_active || Number(user.token_version) !== Number(payload.tv)) {
          if (!req.device) {
            res.status(401).json({ error: 'Session invalidated or account inactive.' });
            return;
          }
        } else if (user.role === 'ADMIN' && user.email && !user.email_verified) {
          res.status(403).json({
            error: 'Administrator email verification is required before accessing protected functions.',
            code: 'EMAIL_VERIFICATION_REQUIRED',
          });
          return;
        } else {
          req.user = user;
        }
      } catch {
        // Only allow falling back to req.device on DEVICE_SYNC_PATHS when req.device is authenticated.
        if (!req.device || !isDeviceCapablePath) {
          res.status(401).json({ error: 'Invalid or expired authentication token' });
          return;
        }
      }
      next();
      return;
    }

    if (req.device && isDeviceCapablePath) {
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
  keyGenerator: (req) => `sync:${req.user?.id || req.device?.deviceId || req.ip || 'unknown'}`,
  message: 'Too many synchronization requests. Please wait a moment and try again.',
});

async function resolveSyncActor(
  req: { user?: AuthenticatedUser; device?: { deviceId: string } },
  opts: {
    creatorAuthToken?: string;
    staffOfflineAuthToken?: string;
    claimedActorId?: string;
  }
): Promise<{ ok: true; user: AuthenticatedUser } | { ok: false; status: 'REAUTH_REQUIRED' | 'ERROR'; error: string }> {
  if (opts.creatorAuthToken) {
    let payload: { sub?: string; tv?: number };
    try {
      payload = jwt.verify(opts.creatorAuthToken, env.jwtSecret, { algorithms: ['HS256'] }) as {
        sub?: string;
        tv?: number;
      };
    } catch {
      return {
        ok: false,
        status: 'REAUTH_REQUIRED',
        error: 'Original cashier session expired. Please re-authenticate to sync.',
      };
    }
    if (
      !payload.sub ||
      typeof payload.tv !== 'number' ||
      !Number.isFinite(payload.tv) ||
      (opts.claimedActorId && opts.claimedActorId !== payload.sub)
    ) {
      return {
        ok: false,
        status: 'REAUTH_REQUIRED',
        error: 'Offline creator credential does not match original actor.',
      };
    }
    const creatorRes = await getDb().query<AuthenticatedUser>(
      `SELECT id, username, full_name, email, email_verified, COALESCE(token_version, 1) AS token_version,
              role, is_active, can_manage_products, can_manage_inventory, can_authorize_discounts,
              can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
       FROM users WHERE id = $1`,
      [payload.sub]
    );
    const creator = creatorRes.rows[0];
    if (!creator || !creator.is_active || Number(payload.tv) !== Number(creator.token_version)) {
      return {
        ok: false,
        status: 'REAUTH_REQUIRED',
        error: 'Original staff account is inactive or session was invalidated.',
      };
    }
    return { ok: true, user: creator };
  }

  if (opts.staffOfflineAuthToken) {
    if (!req.device) {
      return {
        ok: false,
        status: 'REAUTH_REQUIRED',
        error: 'Device authentication is required for offline staff credentials.',
      };
    }
    const claims = verifyOfflineStaffAuthToken(opts.staffOfflineAuthToken, req.device.deviceId);
    if (!claims || (opts.claimedActorId && opts.claimedActorId !== claims.sub)) {
      return {
        ok: false,
        status: 'REAUTH_REQUIRED',
        error: 'Offline staff authorization credential is invalid or bound to a different device.',
      };
    }
    const enrolledRes = await getDb().query<AuthenticatedUser>(
      `SELECT u.id, u.username, u.full_name, u.email, u.email_verified,
              COALESCE(u.token_version, 1) AS token_version, u.role, u.is_active,
              u.can_manage_products, u.can_manage_inventory, u.can_authorize_discounts,
              u.can_manage_recipes, u.can_manage_suppliers_purchases, u.can_manage_shifts
       FROM users u
       JOIN device_offline_enrollments doe ON doe.user_id = u.id
       WHERE u.id = $1 AND doe.device_id = $2
         AND u.is_active = TRUE AND doe.revoked_at IS NULL AND doe.expires_at > NOW()`,
      [claims.sub, req.device.deviceId]
    );
    const enrolledUser = enrolledRes.rows[0];
    if (!enrolledUser || Number(enrolledUser.token_version) !== Number(claims.tokenVersion)) {
      return {
        ok: false,
        status: 'REAUTH_REQUIRED',
        error: 'Offline enrollment expired, revoked, or staff credentials changed. Please sign in online.',
      };
    }
    return { ok: true, user: enrolledUser };
  }

  if (req.user) {
    if (opts.claimedActorId && opts.claimedActorId !== req.user.id && req.user.role !== 'ADMIN') {
      return {
        ok: false,
        status: 'REAUTH_REQUIRED',
        error: 'Actor identity mismatch. Original staff authorization is required.',
      };
    }
    return { ok: true, user: req.user };
  }

  return {
    ok: false,
    status: 'REAUTH_REQUIRED',
    error: 'Staff authentication credential is required to synchronize this item.',
  };
}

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
  staffOfflineAuthToken: z.string().min(16).max(2048).optional(),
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
        const actorOutcome = await resolveSyncActor(req, {
          creatorAuthToken: tx.creatorAuthToken,
          staffOfflineAuthToken: tx.staffOfflineAuthToken,
          claimedActorId: tx.cashierId,
        });
        if (!actorOutcome.ok) {
          results.push({
            clientTxId: tx.clientTxId,
            status: actorOutcome.status,
            error: actorOutcome.error,
          });
          continue;
        }
        const effectiveActor = actorOutcome.user;

        const resSale = await processSale(
          {
            ...tx,
            createdOffline: true,
            isTrustedDeviceOfflineSync: Boolean(verifiedDeviceId),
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
  actorId: z.string().uuid().optional(),
  staffOfflineAuthToken: z.string().min(16).max(2048).optional(),
});

syncRouter.post('/purchases', syncRateLimiter, async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;

    if (req.user) {
      const canManage =
        req.user.role === 'ADMIN' ||
        (req.user.role === 'MANAGER' && req.user.can_manage_suppliers_purchases);
      if (!canManage) {
        res.status(403).json({ error: 'Not authorized to sync purchases' });
        return;
      }
    }

    const parsed = z.object({ purchases: z.array(syncPurchaseSchema).max(200) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid purchase sync batch', details: parsed.error.flatten() });
      return;
    }

    const results: Array<{
      clientPurchaseId: string;
      status: 'SYNCED' | 'DEDUPLICATED' | 'REAUTH_REQUIRED' | 'ERROR';
      purchaseId?: string;
      error?: string;
    }> = [];

    for (const d of parsed.data.purchases) {
      try {
        const actorOutcome = await resolveSyncActor(req, {
          staffOfflineAuthToken: d.staffOfflineAuthToken,
          claimedActorId: d.actorId,
        });
        if (!actorOutcome.ok) {
          results.push({
            clientPurchaseId: d.clientPurchaseId,
            status: actorOutcome.status,
            error: actorOutcome.error,
          });
          continue;
        }
        const effectiveActor = actorOutcome.user;
        const canManage =
          effectiveActor.role === 'ADMIN' ||
          (effectiveActor.role === 'MANAGER' && effectiveActor.can_manage_suppliers_purchases);
        if (!canManage) {
          results.push({
            clientPurchaseId: d.clientPurchaseId,
            status: 'ERROR',
            error: 'Not authorized to sync purchases',
          });
          continue;
        }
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
              effectiveActor.id,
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
              effectiveActor.id,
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
              actorId: effectiveActor.id,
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
  actorId: z.string().uuid().optional(),
  staffOfflineAuthToken: z.string().min(16).max(2048).optional(),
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
      status: 'SYNCED' | 'DEDUPLICATED' | 'REAUTH_REQUIRED' | 'ERROR';
      expenditureId?: string;
      error?: string;
    }> = [];

    for (const d of parsed.data.expenditures) {
      try {
        const actorOutcome = await resolveSyncActor(req, {
          staffOfflineAuthToken: d.staffOfflineAuthToken,
          claimedActorId: d.actorId,
        });
        if (!actorOutcome.ok) {
          results.push({
            clientExpenseId: d.clientExpenseId,
            status: actorOutcome.status,
            error: actorOutcome.error,
          });
          continue;
        }
        const effectiveActor = actorOutcome.user;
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
              effectiveActor.id,
              d.submittedAt ? new Date(d.submittedAt) : new Date(),
            ]
          );

          await recordAudit(
            {
              actorId: effectiveActor.id,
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

async function provisionDeviceOfflineEnrollments(
  tx: DbExecutor,
  deviceId: string,
  tokenHash: string,
  ttlDays: number
): Promise<Date> {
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
  return expiresAt;
}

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

      const expiresAt = await provisionDeviceOfflineEnrollments(tx, deviceId, tokenHash, ttlDays);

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

    const staffOfflineAuthToken = signOfflineStaffAuthToken({
      userId: req.user!.id,
      deviceId: enrolled.deviceId,
      role: req.user!.role,
      tokenVersion: Number(req.user!.token_version ?? 1),
      expiresAt: new Date(enrolled.expiresAt),
    });

    res.status(201).json({
      deviceId: enrolled.deviceId,
      deviceToken: rawToken,
      deviceName,
      terminalCode,
      expiresAt: enrolled.expiresAt,
      enrolledByUserId: req.user!.id,
      staffOfflineAuthToken,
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

const createActivationCodeSchema = z.object({
  label: z.string().trim().min(2).max(120).optional(),
  deviceName: z.string().trim().min(2).max(120).optional(),
  terminalCode: z.string().trim().min(2).max(64).optional(),
  expiresInMinutes: z.number().int().min(5).max(1440).optional(),
});

syncRouter.post('/activation-codes', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = createActivationCodeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid activation code request', details: parsed.error.flatten() });
      return;
    }

    const expiresInMinutes = parsed.data.expiresInMinutes ?? 30;
    const presetDeviceName = parsed.data.deviceName?.trim() || null;
    const presetTerminalCode = parsed.data.terminalCode?.trim() || null;
    const label = parsed.data.label?.trim() || presetDeviceName || presetTerminalCode || 'POS Terminal';

    const { plaintext, hash } = generateActivationCode();
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000);

    await getDb().transaction(async (tx) => {
      await tx.query(
        `INSERT INTO pos_activation_codes (
          id, code_hash, label, preset_device_name, preset_terminal_code, created_by, expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, hash, label, presetDeviceName, presetTerminalCode, req.user!.id, expiresAt]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'ACTIVATION_CODE_CREATED',
          entityType: 'pos_activation_code',
          entityId: id,
          details: { label, presetDeviceName, presetTerminalCode, expiresInMinutes },
          terminalId: req.terminalId,
        },
        tx
      );
    });

    res.status(201).json({
      id,
      code: plaintext,
      label,
      deviceName: presetDeviceName,
      terminalCode: presetTerminalCode,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

syncRouter.get('/activation-codes', requireRole('ADMIN'), async (_req, res, next) => {
  try {
    const rows = await getDb().query<{
      id: string;
      label: string;
      preset_device_name: string | null;
      preset_terminal_code: string | null;
      created_at: string;
      expires_at: string;
      redeemed_at: string | null;
      redeemed_device_id: string | null;
      revoked_at: string | null;
      created_by_username: string | null;
      redeemed_device_name: string | null;
      redeemed_terminal_code: string | null;
    }>(
      `SELECT ac.id, ac.label, ac.preset_device_name, ac.preset_terminal_code,
              ac.created_at, ac.expires_at, ac.redeemed_at, ac.redeemed_device_id, ac.revoked_at,
              cu.username AS created_by_username,
              pd.device_name AS redeemed_device_name, pd.terminal_code AS redeemed_terminal_code
       FROM pos_activation_codes ac
       LEFT JOIN users cu ON cu.id = ac.created_by
       LEFT JOIN pos_devices pd ON pd.id = ac.redeemed_device_id
       ORDER BY ac.created_at DESC
       LIMIT 100`
    );

    const nowMs = Date.now();
    const codes = rows.rows.map((r) => {
      let status: 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'EXPIRED' = 'ACTIVE';
      if (r.revoked_at) status = 'REVOKED';
      else if (r.redeemed_at) status = 'REDEEMED';
      else if (new Date(r.expires_at).getTime() <= nowMs) status = 'EXPIRED';
      return { ...r, status };
    });

    res.json({ codes });
  } catch (err) {
    next(err);
  }
});

syncRouter.post('/activation-codes/:id/revoke', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!UUID_FORMAT_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid activation code ID' });
      return;
    }

    const db = getDb();
    const result = await db.transaction(async (tx) => {
      const existing = await tx.query<{
        id: string;
        label: string;
        redeemed_at: string | null;
        revoked_at: string | null;
      }>(
        `SELECT id, label, redeemed_at, revoked_at FROM pos_activation_codes WHERE id = $1${
          isSqliteDb(db) ? '' : ' FOR UPDATE'
        }`,
        [id]
      );
      const row = existing.rows[0];
      if (!row) return { kind: 'NOT_FOUND' as const };
      if (row.redeemed_at) return { kind: 'ALREADY_REDEEMED' as const };
      if (row.revoked_at) return { kind: 'ALREADY_REVOKED' as const };

      await tx.query(
        'UPDATE pos_activation_codes SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1',
        [id, req.user!.id]
      );
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'ACTIVATION_CODE_REVOKED',
          entityType: 'pos_activation_code',
          entityId: id,
          details: { label: row.label },
          terminalId: req.terminalId,
        },
        tx
      );
      return { kind: 'REVOKED' as const, id };
    });

    if (result.kind === 'NOT_FOUND') {
      res.status(404).json({ error: 'Activation code not found.' });
      return;
    }
    if (result.kind === 'ALREADY_REDEEMED') {
      res.status(409).json({ error: 'Activation code has already been redeemed.' });
      return;
    }
    if (result.kind === 'ALREADY_REVOKED') {
      res.status(409).json({ error: 'Activation code is already revoked.' });
      return;
    }

    res.json({ success: true, id: result.id });
  } catch (err) {
    next(err);
  }
});

const activateIpLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 20,
  keyGenerator: (req) => `activate-ip:${req.ip || req.socket.remoteAddress || 'unknown'}`,
  message: 'Too many activation attempts from this network. Please wait 15 minutes before retrying.',
});

const activateCodeLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 6,
  keyGenerator: (req) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const norm = normalizeActivationCode(String(req.body?.activationCode || ''));
    return `activate-code:${norm ? hashActivationCode(norm) : `malformed:${ip}`}`;
  },
  message: 'Too many activation attempts for this code. Please wait 15 minutes or request a new code.',
});

const activateDeviceSchema = z.object({
  activationCode: z.string().trim().min(8).max(64),
  deviceId: z.string().uuid(),
  activationRequestId: z.string().trim().min(16).max(128),
  deviceName: z.string().trim().min(2).max(120).optional(),
  terminalCode: z.string().trim().min(2).max(64).optional(),
  offlineTtlDays: z.number().int().min(1).max(90).optional(),
});

syncRouter.post('/devices/activate', activateIpLimiter, activateCodeLimiter, async (req, res, next) => {
  try {
    const parsed = activateDeviceSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid activation request payload.' });
      return;
    }

    const normalized = normalizeActivationCode(parsed.data.activationCode);
    if (!normalized) {
      res.status(400).json({ error: 'Invalid or malformed activation code.' });
      return;
    }

    const codeHash = hashActivationCode(normalized);
    const { deviceId, activationRequestId } = parsed.data;
    const ttlDays = Math.min(30, parsed.data.offlineTtlDays ?? 30);
    const db = getDb();

    const outcome = await db.transaction(async (tx) => {
      const codeRes = await tx.query<{
        id: string;
        label: string;
        preset_device_name: string | null;
        preset_terminal_code: string | null;
        created_by: string | null;
        expires_at: string;
        redeemed_at: string | null;
        redeemed_device_id: string | null;
        revoked_at: string | null;
        activation_request_id: string | null;
        recovery_token_ciphertext: string | null;
        recovery_expires_at: string | null;
      }>(
        `SELECT id, label, preset_device_name, preset_terminal_code, created_by, expires_at,
                redeemed_at, redeemed_device_id, revoked_at, activation_request_id,
                recovery_token_ciphertext, recovery_expires_at
         FROM pos_activation_codes
         WHERE code_hash = $1${isSqliteDb(db) ? '' : ' FOR UPDATE'}`,
        [codeHash]
      );

      const codeRow = codeRes.rows[0];
      if (!codeRow) {
        return { status: 400, body: { error: 'Invalid or expired activation code.', code: 'INVALID_ACTIVATION_CODE' } };
      }
      if (codeRow.revoked_at) {
        return { status: 400, body: { error: 'This activation code has been revoked.', code: 'ACTIVATION_CODE_REVOKED' } };
      }

      const now = new Date();

      if (codeRow.redeemed_at) {
        const canRecover =
          codeRow.redeemed_device_id === deviceId &&
          codeRow.activation_request_id === activationRequestId &&
          Boolean(codeRow.recovery_token_ciphertext) &&
          (!codeRow.recovery_expires_at || new Date(codeRow.recovery_expires_at) > now);

        if (!canRecover) {
          return {
            status: 409,
            body: { error: 'This activation code has already been redeemed.', code: 'ACTIVATION_CODE_USED' },
          };
        }

        const existingDevRes = await tx.query<{
          id: string;
          device_name: string;
          terminal_code: string;
          is_active: boolean;
          revoked_at: string | null;
        }>(
          'SELECT id, device_name, terminal_code, is_active, revoked_at FROM pos_devices WHERE id = $1',
          [deviceId]
        );
        const existingDev = existingDevRes.rows[0];
        if (!existingDev || !existingDev.is_active || existingDev.revoked_at) {
          return {
            status: 403,
            body: { error: 'This terminal has been revoked by an administrator.', code: 'DEVICE_REVOKED' },
          };
        }

        const recoveredToken = decryptRecoveryToken(codeRow.recovery_token_ciphertext!, {
          codeId: codeRow.id,
          deviceId,
          requestId: activationRequestId,
        });

        await recordAudit(
          {
            actorId: codeRow.created_by,
            action: 'DEVICE_ACTIVATION_RECOVERED',
            entityType: 'pos_device',
            entityId: deviceId,
            details: { codeId: codeRow.id, terminalCode: existingDev.terminal_code },
            terminalId: existingDev.terminal_code,
          },
          tx
        );

        return {
          status: 200,
          body: {
            deviceId: existingDev.id,
            deviceToken: recoveredToken,
            deviceName: existingDev.device_name,
            terminalCode: existingDev.terminal_code,
            recovered: true,
          },
        };
      }

      if (new Date(codeRow.expires_at) <= now) {
        return { status: 400, body: { error: 'This activation code has expired.', code: 'ACTIVATION_CODE_EXPIRED' } };
      }

      const existingDeviceCheck = await tx.query<{ id: string }>(
        `SELECT id FROM pos_devices WHERE id = $1${isSqliteDb(db) ? '' : ' FOR UPDATE'}`,
        [deviceId]
      );
      if (existingDeviceCheck.rows.length > 0) {
        return {
          status: 409,
          body: {
            error: 'This device is already registered. Ask an administrator to manage the existing registration.',
            code: 'DEVICE_ALREADY_REGISTERED',
          },
        };
      }

      const finalDeviceName = (codeRow.preset_device_name || parsed.data.deviceName || '').trim();
      const finalTerminalCode = (codeRow.preset_terminal_code || parsed.data.terminalCode || '').trim();
      if (finalDeviceName.length < 2 || finalTerminalCode.length < 2) {
        return {
          status: 400,
          body: { error: 'Terminal name and terminal code are required.', code: 'MISSING_TERMINAL_DETAILS' },
        };
      }

      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const recoveryCiphertext = encryptRecoveryToken(rawToken, {
        codeId: codeRow.id,
        deviceId,
        requestId: activationRequestId,
      });
      const recoveryExpiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      await tx.query(
        `INSERT INTO pos_devices (id, device_name, terminal_code, device_token_hash, enrolled_by, is_active, revoked_at, revoked_by, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, TRUE, NULL, NULL, NOW())`,
        [deviceId, finalDeviceName, finalTerminalCode, tokenHash, codeRow.created_by]
      );

      const offlineExpiresAt = await provisionDeviceOfflineEnrollments(tx, deviceId, tokenHash, ttlDays);

      await tx.query(
        `UPDATE pos_activation_codes
         SET redeemed_at = NOW(),
             redeemed_device_id = $2,
             activation_request_id = $3,
             recovery_token_ciphertext = $4,
             recovery_expires_at = $5
         WHERE id = $1`,
        [codeRow.id, deviceId, activationRequestId, recoveryCiphertext, recoveryExpiresAt]
      );

      await recordAudit(
        {
          actorId: codeRow.created_by,
          action: 'DEVICE_ACTIVATED',
          entityType: 'pos_device',
          entityId: deviceId,
          details: { codeId: codeRow.id, deviceName: finalDeviceName, terminalCode: finalTerminalCode, offlineTtlDays: ttlDays },
          terminalId: finalTerminalCode,
        },
        tx
      );

      return {
        status: 201,
        body: {
          deviceId,
          deviceToken: rawToken,
          deviceName: finalDeviceName,
          terminalCode: finalTerminalCode,
          expiresAt: offlineExpiresAt.toISOString(),
          recovered: false,
        },
      };
    });

    res.status(outcome.status).json(outcome.body);
  } catch (err: any) {
    if (String(err?.message || '').includes('ACTIVATION_RECOVERY_KEY')) {
      res.status(503).json({
        error: 'Activation service is not configured on the central server. Contact your administrator.',
        code: 'ACTIVATION_KEY_UNCONFIGURED',
      });
      return;
    }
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
      const usersRes = await tx.query<{ id: string; is_active: boolean }>('SELECT id, is_active FROM users');

      let activeCount = 0;
      const deactivatedIds: string[] = [];

      for (const u of usersRes.rows) {
        if (!u.is_active) {
          deactivatedIds.push(u.id);
          continue;
        }
        activeCount += 1;

        await tx.query(
          `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at, revoked_at)
           VALUES ($1, $2, '!ONLINE_LOGIN_REQUIRED!', $3, NULL)
           ON CONFLICT (device_id, user_id) DO UPDATE SET
             expires_at = EXCLUDED.expires_at,
             revoked_at = NULL,
             updated_at = NOW()`,
          [dev.id, u.id, expiresAt]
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
      if (!deviceToken || !safeTokenEqual(deviceToken, dev.device_token_hash)) {
        res.status(403).json({ error: 'Invalid POS device credentials.', code: 'DEVICE_UNAUTHORIZED' });
        return;
      }
      await getDb().query('UPDATE pos_devices SET last_seen_at = NOW() WHERE id = $1', [deviceId]);
      await getDb()
        .query(
          `UPDATE pos_activation_codes
           SET recovery_token_ciphertext = NULL, recovery_expires_at = NULL
           WHERE redeemed_device_id = $1 AND recovery_token_ciphertext IS NOT NULL`,
          [deviceId]
        )
        .catch(() => {});
    }

    const canSeeWholesaleCost = req.user?.role === 'ADMIN' || req.user?.role === 'MANAGER';
    const rawSince = typeof req.query.since === 'string' ? req.query.since.trim() : '';
    const parsedSince = rawSince ? new Date(rawSince) : null;
    const effectiveSince =
      parsedSince && !Number.isNaN(parsedSince.getTime())
        ? new Date(parsedSince.getTime() - 5 * 60_000)
        : null;

    const rawTxLimit = typeof req.query.txLimit === 'string' ? Number(req.query.txLimit) : null;
    const txLimit =
      rawTxLimit !== null && Number.isFinite(rawTxLimit) && rawTxLimit > 0
        ? Math.min(2000, Math.max(50, Math.floor(rawTxLimit)))
        : null;
    const rawTxOffset = typeof req.query.txOffset === 'string' ? Number(req.query.txOffset) : 0;
    const txOffset = Number.isFinite(rawTxOffset) && rawTxOffset > 0 ? Math.floor(rawTxOffset) : 0;
    const isFirstPage = txOffset === 0;
    const imageModeUrl =
      req.query.imageMode === 'url' || req.headers['x-snapshot-image-mode'] === 'url';
    const clientCatalogHash =
      typeof req.query.catalogHash === 'string' ? req.query.catalogHash.trim() : '';

    const db = getDb();
    const snapshotResult = await db.transaction(async (tx) => {
      if (!isSqliteDb(db)) {
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      }

      const categories = isFirstPage
        ? await tx.query('SELECT id, name, description, has_toppings_option, requires_flavour, sort_order FROM categories ORDER BY sort_order, name')
        : { rows: [] };
      const flavours = isFirstPage
        ? await tx.query('SELECT id, name, stock_units, is_active FROM flavours ORDER BY name')
        : { rows: [] };
      const products = isFirstPage
        ? await tx.query(
            `SELECT id, category_id, flavour_id, name, description, image_url, base_price, toppings_price,
                    plain_enabled, toppings_enabled,
                    stock_units, low_stock_threshold, is_active, purchase_unit,
                    consumption_unit, scoops_per_packet, last_purchase_cost
             FROM products ORDER BY name`
          )
        : { rows: [] };
      const suppliers = isFirstPage
        ? await tx.query('SELECT id, name, contact_person, phone, email, is_active FROM suppliers ORDER BY name')
        : { rows: [] };
      const ingredients = isFirstPage
        ? await tx.query(
            `SELECT id, sku, name, description, category, supplier_id, purchase_unit, consumption_unit,
                    pack_size, conversion_factor, purchase_cost, current_stock, reorder_level, expiry_date, is_active
             FROM ingredients ORDER BY name`
          )
        : { rows: [] };
      const settings = isFirstPage
        ? await tx.query(
            `SELECT key, value FROM settings
             WHERE key IN ('tax_config', 'receipt_footer', 'shop_profile', 'opening_stock_snapshot')`
          )
        : { rows: [] };
      const enrollments =
        isFirstPage && deviceId
          ? await tx.query(
              `SELECT u.id, u.username, u.full_name, u.email, u.email_verified, u.role, u.is_active,
                      u.can_manage_products, u.can_manage_inventory, u.can_authorize_discounts,
                      u.can_manage_recipes, u.can_manage_suppliers_purchases, u.can_manage_shifts,
                      COALESCE(u.token_version, 1) AS token_version,
                      doe.expires_at, doe.revoked_at
               FROM device_offline_enrollments doe
               JOIN users u ON u.id = doe.user_id
               WHERE doe.device_id = $1 AND doe.revoked_at IS NULL AND doe.expires_at > NOW() AND u.is_active = TRUE`,
              [deviceId]
            )
          : { rows: [] };
      const deactivatedUsers =
        isFirstPage && deviceId
          ? await tx.query<{ id: string }>('SELECT id FROM users WHERE is_active = FALSE')
          : { rows: [] };
      const userProfiles = isFirstPage
        ? await tx.query(
            `SELECT id, username, full_name, role, is_active
             FROM users
             ORDER BY username`
          )
        : { rows: [] };
      const productPurchases =
        isFirstPage && canSeeWholesaleCost
          ? await tx.query(
              effectiveSince
                ? `SELECT id, product_id, supplier_id, packets_purchased, scoops_per_packet_snapshot,
                          total_scoops_received, total_cost, cost_per_scoop, purchase_date, notes,
                          actor_id, client_purchase_id, purchase_unit, subtotal, vat_rate,
                          vat_amount, vat_treatment, edited_by, edited_at, edit_reason,
                          status, deleted_at, deleted_by, delete_reason, created_at
                   FROM product_purchases
                   WHERE created_at >= $1 OR edited_at >= $1 OR deleted_at >= $1
                   ORDER BY purchase_date DESC, created_at DESC`
                : `SELECT id, product_id, supplier_id, packets_purchased, scoops_per_packet_snapshot,
                          total_scoops_received, total_cost, cost_per_scoop, purchase_date, notes,
                          actor_id, client_purchase_id, purchase_unit, subtotal, vat_rate,
                          vat_amount, vat_treatment, edited_by, edited_at, edit_reason,
                          status, deleted_at, deleted_by, delete_reason, created_at
                   FROM product_purchases
                   ORDER BY purchase_date DESC, created_at DESC`,
              effectiveSince ? [effectiveSince] : []
            )
          : { rows: [] };

      const shifts = isFirstPage
        ? await tx.query(
            effectiveSince
              ? `SELECT id, cashier_id, terminal_id, status, opening_float, opened_at, closed_at,
                        actual_closing_cash, expected_closing_cash, cash_variance, closing_notes,
                        reconciled_by, reconciled_at, reconciliation_notes,
                        approval_status, approved_by, approved_at, approval_notes,
                        rejected_by, rejected_at, rejection_reason,
                        cash_sales_total, cash_refunds_total, cash_movements_net
                 FROM shifts
                 WHERE opened_at >= $1 OR closed_at >= $1 OR reconciled_at >= $1 OR approved_at >= $1 OR rejected_at >= $1
                 ORDER BY opened_at ASC, id ASC`
              : `SELECT id, cashier_id, terminal_id, status, opening_float, opened_at, closed_at,
                        actual_closing_cash, expected_closing_cash, cash_variance, closing_notes,
                        reconciled_by, reconciled_at, reconciliation_notes,
                        approval_status, approved_by, approved_at, approval_notes,
                        rejected_by, rejected_at, rejection_reason,
                        cash_sales_total, cash_refunds_total, cash_movements_net
                 FROM shifts
                 ORDER BY opened_at ASC, id ASC`,
            effectiveSince ? [effectiveSince] : []
          )
        : { rows: [] };

      const shiftCashMovements = isFirstPage
        ? await tx.query(
            effectiveSince
              ? `SELECT id, shift_id, type, amount, reason, actor_id, created_at
                 FROM shift_cash_movements
                 WHERE created_at >= $1
                 ORDER BY created_at ASC, id ASC`
              : `SELECT id, shift_id, type, amount, reason, actor_id, created_at
                 FROM shift_cash_movements
                 ORDER BY created_at ASC, id ASC`,
            effectiveSince ? [effectiveSince] : []
          )
        : { rows: [] };

      const salesWhere = effectiveSince
        ? `WHERE sold_at >= $1 OR synced_at >= $1 OR refunded_at >= $1`
        : '';
      const salesParams: any[] = effectiveSince ? [effectiveSince] : [];
      let salesLimitClause = '';
      if (txLimit !== null) {
        salesParams.push(txLimit);
        const limIdx = salesParams.length;
        salesParams.push(txOffset);
        const offIdx = salesParams.length;
        salesLimitClause = ` LIMIT $${limIdx} OFFSET $${offIdx}`;
      }
      const sales = await tx.query(
        `SELECT id, client_tx_id, receipt_number, terminal_id, cashier_id, shift_id,
                subtotal, discount_amount, discount_reason, discount_authorized_by,
                tax_rate, tax_amount, total_amount, status, sync_status, sync_notes,
                created_offline, sold_at, synced_at, refunded_by, refund_reason, refunded_at, payload_hash
         FROM sales
         ${salesWhere}
         ORDER BY sold_at ASC, id ASC${salesLimitClause}`,
        salesParams
      );

      const saleIds = sales.rows.map((s: any) => s.id);
      const saleItems =
        saleIds.length > 0
          ? await tx.query(
              `SELECT id, sale_id, product_id, product_name_snapshot, category_name_snapshot,
                      flavour_id, flavour_name_snapshot, has_toppings, quantity, unit_price,
                      line_total, recipe_version_id, recipe_cost_per_serving_snapshot
               FROM sale_items
               WHERE sale_id = ANY($1::uuid[])
               ORDER BY id ASC`,
              [saleIds]
            )
          : { rows: [] };
      const payments =
        saleIds.length > 0
          ? await tx.query(
              `SELECT id, sale_id, method, amount, status, transaction_reference,
                      amount_tendered, change_given, verified_by, verified_at,
                      mpesa_mode, account_reference, checkout_request_id, merchant_request_id,
                      mpesa_receipt_number, payer_phone, mpesa_trans_time, result_code, result_desc,
                      in_house_person, in_house_settled, in_house_settled_at, in_house_settled_method,
                      in_house_settled_by, in_house_status, in_house_amount_paid,
                      verification_status, client_payment_id, created_at
               FROM payments
               WHERE sale_id = ANY($1::uuid[])
               ORDER BY created_at ASC, id ASC`,
              [saleIds]
            )
          : { rows: [] };
      const inHouseSettlements =
        saleIds.length > 0
          ? await tx.query(
              `SELECT id, payment_id, sale_id, client_settlement_id, amount,
                      settled_method, transaction_reference, received_by, notes, settled_at
               FROM in_house_settlements
               WHERE sale_id = ANY($1::uuid[])
               ORDER BY settled_at ASC, id ASC`,
              [saleIds]
            )
          : { rows: [] };

      const dailyExpenditures = isFirstPage
        ? await tx.query(
            effectiveSince
              ? `SELECT id, client_expense_id, purchased_by_name, description, category,
                        quantity, unit_of_measure, unit_cost, total_cost, receipt_reference,
                        notes, status, submitted_by, submitted_at, reviewed_by, reviewed_at, review_note
                 FROM daily_expenditures
                 WHERE submitted_at >= $1 OR reviewed_at >= $1
                 ORDER BY submitted_at ASC, id ASC`
              : `SELECT id, client_expense_id, purchased_by_name, description, category,
                        quantity, unit_of_measure, unit_cost, total_cost, receipt_reference,
                        notes, status, submitted_by, submitted_at, reviewed_by, reviewed_at, review_note
                 FROM daily_expenditures
                 ORDER BY submitted_at ASC, id ASC`,
            effectiveSince ? [effectiveSince] : []
          )
        : { rows: [] };

      const productStockMovements = isFirstPage
        ? await tx.query(
            effectiveSince
              ? `SELECT id, product_id, flavour_id, movement_type, quantity_delta, balance_after,
                        reference_type, reference_id, idempotency_key, reason, actor_id, created_at
                 FROM product_stock_movements
                 WHERE created_at >= $1
                 ORDER BY created_at ASC, id ASC`
              : `SELECT id, product_id, flavour_id, movement_type, quantity_delta, balance_after,
                        reference_type, reference_id, idempotency_key, reason, actor_id, created_at
                 FROM product_stock_movements
                 ORDER BY created_at ASC, id ASC`,
            effectiveSince ? [effectiveSince] : []
          )
        : { rows: [] };

      return {
        categories: categories.rows,
        flavours: flavours.rows,
        products: products.rows,
        suppliers: suppliers.rows,
        ingredients: ingredients.rows,
        settings: settings.rows,
        enrollments: enrollments.rows,
        deactivatedUsers: deactivatedUsers.rows,
        userProfiles: userProfiles.rows,
        productPurchases: productPurchases.rows,
        shifts: shifts.rows,
        shiftCashMovements: shiftCashMovements.rows,
        sales: sales.rows,
        saleItems: saleItems.rows,
        payments: payments.rows,
        inHouseSettlements: inHouseSettlements.rows,
        dailyExpenditures: dailyExpenditures.rows,
        productStockMovements: productStockMovements.rows,
      };
    });

    const mappedProducts = snapshotResult.products.map((p: Record<string, any>) => {
      const base = canSeeWholesaleCost
        ? p
        : (() => {
            const { last_purchase_cost: _omit, ...rest } = p;
            return rest;
          })();
      if (!imageModeUrl) return base;
      return {
        ...base,
        image_url: toVersionedProductImageUrl(base.id, base.image_url, base.is_active !== false),
      };
    });
    const sanitizedIngredients = canSeeWholesaleCost
      ? snapshotResult.ingredients
      : snapshotResult.ingredients.map((ing: Record<string, any>) => {
          const { purchase_cost: _omit, ...rest } = ing;
          return rest;
        });

    const catalogHash = isFirstPage
      ? crypto
          .createHash('sha256')
          .update(
            JSON.stringify({
              categories: snapshotResult.categories,
              flavours: snapshotResult.flavours,
              products: mappedProducts,
              suppliers: snapshotResult.suppliers,
              settings: snapshotResult.settings,
            })
          )
          .digest('hex')
          .slice(0, 16)
      : null;
    const catalogUnchanged = Boolean(
      isFirstPage && catalogHash && clientCatalogHash && clientCatalogHash === catalogHash
    );

    const hasMore = txLimit !== null && snapshotResult.sales.length === txLimit;

    res.json({
      snapshotAt: new Date().toISOString(),
      hasMore,
      nextOffset: hasMore ? txOffset + snapshotResult.sales.length : null,
      catalogHash,
      catalogUnchanged,
      categories: catalogUnchanged ? [] : snapshotResult.categories,
      flavours: catalogUnchanged ? [] : snapshotResult.flavours,
      products: catalogUnchanged ? [] : mappedProducts,
      suppliers: catalogUnchanged ? [] : snapshotResult.suppliers,
      ingredients: sanitizedIngredients,
      settings: catalogUnchanged ? [] : snapshotResult.settings,
      enrolledUsers: snapshotResult.enrollments,
      deactivatedUserIds: snapshotResult.deactivatedUsers.map((r: { id: string }) => r.id),
      userProfiles: snapshotResult.userProfiles,
      shifts: snapshotResult.shifts,
      shiftCashMovements: snapshotResult.shiftCashMovements,
      sales: snapshotResult.sales,
      saleItems: snapshotResult.saleItems,
      payments: snapshotResult.payments,
      inHouseSettlements: snapshotResult.inHouseSettlements,
      dailyExpenditures: snapshotResult.dailyExpenditures,
      productStockMovements: snapshotResult.productStockMovements,
      ...(canSeeWholesaleCost ? { productPurchases: snapshotResult.productPurchases } : {}),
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
  if (!deviceTokenHeader || !safeTokenEqual(deviceTokenHeader, dev.device_token_hash)) {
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
  actorId: z.string().uuid().optional(),
  staffOfflineAuthToken: z.string().min(16).max(2048).optional(),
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
    const results: Array<{
      clientEventId: string;
      status: 'SYNCED' | 'DEDUPLICATED' | 'REAUTH_REQUIRED' | 'ERROR';
      error?: string;
    }> = [];

    for (const ev of batch.data.shifts) {
      try {
        const actorOutcome = await resolveSyncActor(req, {
          staffOfflineAuthToken: ev.staffOfflineAuthToken,
          claimedActorId: ev.actorId ?? ev.cashierId,
        });
        if (!actorOutcome.ok) {
          results.push({
            clientEventId: ev.clientEventId,
            status: actorOutcome.status,
            error: actorOutcome.error,
          });
          continue;
        }
        const effectiveActor = actorOutcome.user;

        const outcome = await db.transaction(async (tx) => {
          const dupAudit = await tx.query(
            `SELECT id FROM audit_logs WHERE action = 'OFFLINE_SHIFT_EVENT_SYNCED' AND entity_id = $1 LIMIT 1`,
            [ev.clientEventId]
          );
          if (dupAudit.rows.length > 0) return { status: 'DEDUPLICATED' as const };

          const canManageActorShifts =
            effectiveActor.role === 'ADMIN' ||
            (effectiveActor.role === 'MANAGER' && Boolean(effectiveActor.can_manage_shifts));

          if (ev.action === 'OPEN') {
            const exists = await tx.query('SELECT id FROM shifts WHERE id = $1', [ev.shiftId]);
            if (exists.rows.length > 0) return { status: 'DEDUPLICATED' as const };
            if (ev.cashierId && ev.cashierId !== effectiveActor.id && !canManageActorShifts) {
              throw new ServiceError(403, 'Not authorized to open a shift for another cashier');
            }
            const targetCashierId = canManageActorShifts
              ? ev.cashierId || effectiveActor.id
              : effectiveActor.id;
            await tx.query(
              `INSERT INTO shifts (id, cashier_id, terminal_id, status, opening_float, opened_at)
               VALUES ($1, $2, $3, 'OPEN', $4, $5)
               ON CONFLICT (id) DO NOTHING`,
              [
                ev.shiftId,
                targetCashierId,
                ev.terminalId || req.terminalId || 'HYBRID-POS',
                ev.openingFloat ?? 0,
                ev.openedAt ? new Date(ev.openedAt) : new Date(),
              ]
            );
          } else if (ev.action === 'CASH_MOVEMENT') {
            if (!ev.amount || ev.amount <= 0) {
              throw new ServiceError(400, 'Cash movement amount must be positive');
            }
            const movId = ev.movementId || ev.clientEventId;
            const exists = await tx.query('SELECT id FROM shift_cash_movements WHERE id = $1', [movId]);
            if (exists.rows.length > 0) return { status: 'DEDUPLICATED' as const };
            const shiftRes = await tx.query<{ id: string; cashier_id: string; status: string }>(
              'SELECT id, cashier_id, status FROM shifts WHERE id = $1 FOR UPDATE',
              [ev.shiftId]
            );
            const targetShift = shiftRes.rows[0];
            if (!targetShift) {
              throw new ServiceError(404, 'Shift not found');
            }
            if (targetShift.cashier_id !== effectiveActor.id && !canManageActorShifts) {
              throw new ServiceError(403, 'Not authorized to record cash movement on another cashier\'s shift');
            }
            await tx.query(
              `INSERT INTO shift_cash_movements (id, shift_id, type, amount, reason, actor_id)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT (id) DO NOTHING`,
              [movId, ev.shiftId, ev.type || 'PAYOUT', ev.amount, ev.reason || 'Offline movement', effectiveActor.id]
            );
          } else if (ev.action === 'CLOSE') {
            const shiftRes = await tx.query<{ opening_float: string; status: string; cashier_id: string }>(
              `SELECT opening_float, status, cashier_id FROM shifts WHERE id = $1 FOR UPDATE`,
              [ev.shiftId]
            );
            const targetShift = shiftRes.rows[0];
            if (!targetShift) {
              throw new ServiceError(404, 'Shift not found');
            }
            if (targetShift.cashier_id !== effectiveActor.id && !canManageActorShifts) {
              throw new ServiceError(403, 'Not authorized to close another cashier\'s shift');
            }
            if (targetShift.status !== 'OPEN') {
              return { status: 'DEDUPLICATED' as const };
            }
              const payRes = await tx.query<{
                payment_status: string;
                sale_status: string;
                total: string;
              }>(
                `SELECT p.status AS payment_status, s.status AS sale_status, COALESCE(SUM(p.amount), 0) AS total
                 FROM payments p JOIN sales s ON s.id = p.sale_id
                 WHERE s.shift_id = $1 AND p.method = 'CASH'
                 GROUP BY p.status, s.status`,
                [ev.shiftId]
              );
              const movRes = await tx.query<{ type: string; amount: string }>(
                `SELECT type, amount FROM shift_cash_movements WHERE shift_id = $1`,
                [ev.shiftId]
              );
              const openingFloat = Number(targetShift.opening_float || 0);
              let grossCashSales = 0;
              let cashRefunds = 0;
              for (const row of payRes.rows) {
                const amt = Number(row.total || 0);
                if (row.payment_status === 'PAID' || row.payment_status === 'REFUNDED') {
                  grossCashSales += amt;
                }
                if (row.payment_status === 'REFUNDED' || row.sale_status === 'REFUNDED') {
                  cashRefunds += amt;
                }
              }
              let netMov = 0;
              for (const m of movRes.rows) {
                const amt = Number(m.amount || 0);
                if (m.type === 'FLOAT_TOPUP') netMov += amt;
                else netMov -= amt;
              }
              const expectedClosing = Number((openingFloat + grossCashSales - cashRefunds + netMov).toFixed(2));
              const actualClosing = Number((ev.actualClosingCash ?? 0).toFixed(2));
              const variance = Number((actualClosing - expectedClosing).toFixed(2));
              await tx.query(
                `UPDATE shifts
                 SET status = 'PENDING_ADMIN_APPROVAL',
                     approval_status = 'PENDING_ADMIN_APPROVAL',
                     expected_closing_cash = $2,
                     actual_closing_cash = $3,
                     cash_variance = $4,
                     cash_sales_total = $5,
                     cash_refunds_total = $6,
                     cash_movements_net = $7,
                     closing_notes = COALESCE($8, closing_notes),
                     closed_at = COALESCE(closed_at, $9)
                 WHERE id = $1 AND status = 'OPEN'`,
                [
                  ev.shiftId,
                  expectedClosing,
                  actualClosing,
                  variance,
                  Number(grossCashSales.toFixed(2)),
                  Number(cashRefunds.toFixed(2)),
                  Number(netMov.toFixed(2)),
                  ev.closingNotes ?? null,
                  ev.closedAt ? new Date(ev.closedAt) : new Date(),
                ]
              );
          }

          await recordAudit(
            {
              actorId: effectiveActor.id,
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
        results.push({
          clientEventId: ev.clientEventId,
          status: 'ERROR',
          error: err instanceof ServiceError ? err.message : 'Shift sync failed',
        });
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
  actorId: z.string().uuid().optional(),
  staffOfflineAuthToken: z.string().min(16).max(2048).optional(),
});

syncRouter.post('/in-house-settlements', syncRateLimiter, async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;

    if (req.user && req.user.role !== 'ADMIN' && req.user.role !== 'MANAGER') {
      res.status(403).json({ error: 'Not authorized to sync in-house settlements' });
      return;
    }

    const batch = z.object({ settlements: z.array(syncSettlementSchema).max(200) }).safeParse(req.body);
    if (!batch.success) {
      res.status(400).json({ error: 'Invalid settlement sync payload', details: batch.error.flatten() });
      return;
    }

    const db = getDb();
    const results: Array<{
      clientSettlementId: string;
      status: 'SYNCED' | 'DEDUPLICATED' | 'REAUTH_REQUIRED' | 'ERROR';
      error?: string;
    }> = [];

    for (const st of batch.data.settlements) {
      try {
        const actorOutcome = await resolveSyncActor(req, {
          staffOfflineAuthToken: st.staffOfflineAuthToken,
          claimedActorId: st.actorId,
        });
        if (!actorOutcome.ok) {
          results.push({
            clientSettlementId: st.clientSettlementId,
            status: actorOutcome.status,
            error: actorOutcome.error,
          });
          continue;
        }
        const effectiveActor = actorOutcome.user;
        if (effectiveActor.role !== 'ADMIN' && effectiveActor.role !== 'MANAGER') {
          results.push({
            clientSettlementId: st.clientSettlementId,
            status: 'ERROR',
            error: 'Only Admin or Manager can settle in-house accounts',
          });
          continue;
        }

        const outcome = await db.transaction(async (tx) => {
          const dup = await tx.query('SELECT id FROM in_house_settlements WHERE client_settlement_id = $1', [
            st.clientSettlementId,
          ]);
          if (dup.rows.length > 0) return { status: 'DEDUPLICATED' as const };

          let payRow: any = null;
          if (st.paymentId) {
            const pRes = await tx.query(
              `SELECT p.*, s.status AS sale_status FROM payments p JOIN sales s ON s.id = p.sale_id WHERE p.id = $1 FOR UPDATE OF p`,
              [st.paymentId]
            );
            payRow = pRes.rows[0];
          }
          if (!payRow && st.saleClientTxId) {
            const pRes = await tx.query(
              `SELECT p.*, s.status AS sale_status FROM payments p JOIN sales s ON s.id = p.sale_id
               WHERE s.client_tx_id = $1 AND p.method = 'IN_HOUSE' LIMIT 1 FOR UPDATE OF p`,
              [st.saleClientTxId]
            );
            payRow = pRes.rows[0];
          }
          if (!payRow) {
            throw new ServiceError(404, 'Matching central in-house payment not found yet');
          }
          if (payRow.method !== 'IN_HOUSE') {
            throw new ServiceError(400, 'Target payment is not an IN_HOUSE account');
          }
          if (payRow.sale_status === 'REFUNDED' || payRow.sale_status === 'VOIDED') {
            throw new ServiceError(400, 'Cannot settle a refunded or voided sale');
          }
          if (payRow.in_house_status === 'PAID' || payRow.in_house_settled) {
            throw new ServiceError(400, 'In-house account is already fully settled');
          }

          const orig = Number(payRow.amount);
          const curPaid = Number(payRow.in_house_amount_paid || 0);
          const remaining = Number((orig - curPaid).toFixed(2));
          if (st.amount > remaining + 0.01) {
            throw new ServiceError(400, `Settlement amount exceeds remaining balance (KSh ${remaining})`);
          }

          let normalizedRef: string | null = null;
          if (st.settledMethod === 'MPESA') {
            if (!st.transactionReference || !st.transactionReference.trim()) {
              throw new ServiceError(400, 'M-Pesa reference code is required for M-Pesa settlement');
            }
            normalizedRef = normalizeAndValidateMpesaRef(st.transactionReference);
            if (!normalizedRef) {
              throw new ServiceError(400, 'Invalid M-Pesa transaction reference format');
            }
            await lockMpesaRef(tx, normalizedRef);
            if (await isMpesaRefUsed(tx, normalizedRef, payRow.id)) {
              throw new ServiceError(409, `M-Pesa reference ${normalizedRef} is already used`);
            }
          }

          const nextPaid = Number(Math.min(orig, curPaid + st.amount).toFixed(2));
          const nextStatus = orig - nextPaid <= 0.01 ? 'PAID' : 'PARTIALLY_PAID';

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
              normalizedRef ?? st.transactionReference ?? null,
              effectiveActor.id,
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
              effectiveActor.id,
              normalizedRef ?? st.transactionReference ?? null,
              payRow.id,
            ]
          );

          await recordAudit(
            {
              actorId: effectiveActor.id,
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
  actorId: z.string().uuid().optional(),
  staffOfflineAuthToken: z.string().min(16).max(2048).optional(),
});

syncRouter.post('/stock-adjustments', syncRateLimiter, async (req, res, next) => {
  try {
    const devCheck = await verifyOptionalSyncDevice(req, res);
    if (!devCheck.ok) return;

    if (req.user && req.user.role !== 'ADMIN' && req.user.role !== 'MANAGER') {
      res.status(403).json({ error: 'Not authorized to sync stock adjustments' });
      return;
    }

    const batch = z.object({ adjustments: z.array(syncStockAdjustmentSchema).max(200) }).safeParse(req.body);
    if (!batch.success) {
      res.status(400).json({ error: 'Invalid stock adjustment sync payload', details: batch.error.flatten() });
      return;
    }

    const db = getDb();
    const results: Array<{
      clientAdjustmentId: string;
      status: 'SYNCED' | 'DEDUPLICATED' | 'REAUTH_REQUIRED' | 'ERROR';
      error?: string;
    }> = [];

    for (const adj of batch.data.adjustments) {
      try {
        const actorOutcome = await resolveSyncActor(req, {
          staffOfflineAuthToken: adj.staffOfflineAuthToken,
          claimedActorId: adj.actorId,
        });
        if (!actorOutcome.ok) {
          results.push({
            clientAdjustmentId: adj.clientAdjustmentId,
            status: actorOutcome.status,
            error: actorOutcome.error,
          });
          continue;
        }
        const effectiveActor = actorOutcome.user;
        const canAdjust =
          effectiveActor.role === 'ADMIN' ||
          (effectiveActor.role === 'MANAGER' && effectiveActor.can_manage_inventory);
        if (!canAdjust) {
          results.push({
            clientAdjustmentId: adj.clientAdjustmentId,
            status: 'ERROR',
            error: 'Not authorized to sync stock adjustments',
          });
          continue;
        }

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
              effectiveActor.id,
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
              actorId: effectiveActor.id,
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
