import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getDb } from '../db/pool.js';
import { AuthenticatedUser, requireAuth } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { processSale, ServiceError } from '../services/salesService.js';
import { recordAudit } from '../utils/audit.js';
import { round4, round6 } from '../utils/units.js';

export const syncRouter = Router();

syncRouter.use(requireAuth);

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
          results.push({
            clientTxId: tx.clientTxId,
            status: 'REAUTH_REQUIRED',
            error: 'Original cashier authentication token is required to sync this sale.',
          });
          continue;
        }

        const resSale = await processSale(
          {
            ...tx,
            createdOffline: true,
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
