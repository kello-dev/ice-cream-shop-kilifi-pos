import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { processSale, ServiceError } from '../services/salesService.js';
import { reverseRecipeIngredientsForSale } from '../services/inventoryService.js';
import { recordAudit } from '../utils/audit.js';
import { parseDateQueryParam, parseUuid } from '../utils/validation.js';

export const salesRouter = Router();

salesRouter.use(requireAuth);

const saleItemSchema = z.object({
  productId: z.string().uuid(),
  flavourId: z.string().uuid().nullable().optional(),
  hasToppings: z.boolean().optional(),
  quantity: z.number().int().min(1).max(500),
});

const paymentLegSchema = z.object({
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

const splitAllocationSchema = z.object({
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

const createSaleSchema = z.object({
  clientTxId: z.string().uuid().optional(),
  receiptNumber: z.string().trim().max(64).optional(),
  openOrderId: z.string().uuid().optional(),
  terminalId: z.string().trim().min(1).max(64).default('WEB-POS-1'),
  items: z.array(saleItemSchema).min(1),
  discountAmount: z.number().min(0).optional(),
  discountReason: z.string().trim().max(240).optional(),
  discountAuthorizedBy: z.string().uuid().nullable().optional(),
  discountAuthToken: z.string().min(16).max(2048).optional(),
  payments: z.array(paymentLegSchema).min(1).optional(),
  splitAllocations: z.array(splitAllocationSchema).optional(),
  paymentMethod: z.enum(['CASH', 'MPESA', 'IN_HOUSE']).optional(),
  mpesaMode: z.enum(['PAYBILL_MANUAL', 'SEND_MONEY']).optional(),
  amountTendered: z.number().min(0).optional(),
  transactionReference: z.string().trim().max(120).optional(),
  mpesaPhone: z.string().trim().max(24).optional(),
  inHousePerson: z.string().trim().max(140).optional(),
  inHouseStatus: z.enum(['PAID', 'UNPAID']).optional(),
  inHousePaidMethod: z.enum(['CASH', 'MPESA']).optional(),
});

salesRouter.post('/', async (req, res, next) => {
  try {
    const parsed = createSaleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sale payload', details: parsed.error.flatten() });
      return;
    }

    const result = await processSale(parsed.data, req.user!);
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (err) {
    if (err instanceof ServiceError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
});

salesRouter.get('/', async (req, res, next) => {
  try {
    const isCashier = req.user!.role === 'CASHIER';
    const conditions: string[] = [];
    const params: any[] = [];

    if (isCashier) {
      params.push(req.user!.id);
      conditions.push(`s.cashier_id = $${params.length}`);
    } else if (typeof req.query.cashierId === 'string' && req.query.cashierId.trim()) {
      const cashierId = parseUuid(req.query.cashierId.trim());
      if (!cashierId) {
        res.status(400).json({ error: 'Invalid cashierId parameter' });
        return;
      }
      params.push(cashierId);
      conditions.push(`s.cashier_id = $${params.length}`);
    }

    if (typeof req.query.status === 'string' && req.query.status) {
      params.push(req.query.status);
      conditions.push(`s.status = $${params.length}`);
    }

    const fromCheck = parseDateQueryParam(req.query.from, 'from');
    const toCheck = parseDateQueryParam(req.query.to, 'to');
    if (!fromCheck.ok || !toCheck.ok) {
      res.status(400).json({ error: !fromCheck.ok ? fromCheck.error : (!toCheck.ok ? toCheck.error : 'Invalid date') });
      return;
    }
    if (fromCheck.value && toCheck.value && Date.parse(fromCheck.value) > Date.parse(toCheck.value)) {
      res.status(400).json({ error: 'Invalid date range: from must be before or equal to to' });
      return;
    }
    if (fromCheck.value) {
      params.push(fromCheck.value);
      conditions.push(`s.sold_at >= $${params.length}::timestamptz`);
    }

    if (toCheck.value) {
      params.push(toCheck.value);
      conditions.push(`s.sold_at <= $${params.length}::timestamptz`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const parsedLimit = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), 500) : 100;

    const salesRes = await getDb().query(
      `SELECT s.*, u.full_name AS cashier_name, u.username AS cashier_username
       FROM sales s
       JOIN users u ON u.id = s.cashier_id
       ${whereClause}
       ORDER BY s.sold_at DESC
       LIMIT ${limit}`,
      params
    );

    const saleIds = salesRes.rows.map((r) => r.id);
    const itemsBySale: Record<string, any[]> = {};
    const paymentsBySale: Record<string, any[]> = {};
    if (saleIds.length > 0) {
      const [itemsRes, paymentsRes] = await Promise.all([
        getDb().query(`SELECT * FROM sale_items WHERE sale_id = ANY($1::uuid[])`, [saleIds]),
        getDb().query(`SELECT * FROM payments WHERE sale_id = ANY($1::uuid[]) ORDER BY created_at ASC`, [saleIds]),
      ]);
      for (const item of itemsRes.rows) {
        if (!itemsBySale[item.sale_id]) itemsBySale[item.sale_id] = [];
        itemsBySale[item.sale_id].push({
          ...item,
          unit_price: Number(item.unit_price),
          line_total: Number(item.line_total),
        });
      }
      for (const pay of paymentsRes.rows) {
        if (!paymentsBySale[pay.sale_id]) paymentsBySale[pay.sale_id] = [];
        paymentsBySale[pay.sale_id].push({
          ...pay,
          amount: Number(pay.amount),
          amount_tendered: pay.amount_tendered !== null ? Number(pay.amount_tendered) : null,
          change_given: pay.change_given !== null ? Number(pay.change_given) : null,
        });
      }
    }

    const sales = salesRes.rows.map((s) => {
      const payList = paymentsBySale[s.id] || [];
      const firstPay = payList[0];
      const settledAmount = payList
        .filter((p) => p.status === 'PAID')
        .reduce((sum, p) => sum + p.amount, 0);
      return {
        ...s,
        subtotal: Number(s.subtotal),
        discount_amount: Number(s.discount_amount),
        tax_rate: Number(s.tax_rate),
        tax_amount: Number(s.tax_amount),
        total_amount: Number(s.total_amount),
        settled_amount: Number(settledAmount.toFixed(2)),
        payment_id: firstPay?.id ?? null,
        payment_method: payList.length > 1 ? payList.map((p) => p.method).join(' + ') : (firstPay?.method ?? null),
        payment_status: firstPay?.status ?? null,
        verification_status:
          firstPay?.verification_status ?? (firstPay?.status === 'PAID' ? 'CONFIRMED' : 'NOT_CONFIRMED'),
        transaction_reference: firstPay?.transaction_reference ?? null,
        amount_tendered: firstPay?.amount_tendered ?? null,
        change_given: firstPay?.change_given ?? null,
        payments: payList,
        items: itemsBySale[s.id] || [],
      };
    });

    res.json({ sales });
  } catch (err) {
    next(err);
  }
});

salesRouter.get('/:id/payment-status', async (req, res, next) => {
  try {
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid sale ID' });
      return;
    }
    const saleId = idCheck.data;
    const saleRes = await getDb().query(
      'SELECT id, receipt_number, total_amount, status, cashier_id FROM sales WHERE id = $1',
      [saleId]
    );
    const sale = saleRes.rows[0];
    if (!sale) {
      res.status(404).json({ error: 'Sale not found' });
      return;
    }
    if (req.user!.role === 'CASHIER' && sale.cashier_id !== req.user!.id) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const payRes = await getDb().query(
      `SELECT id, method, amount, status, verification_status, mpesa_mode, account_reference, checkout_request_id,
              mpesa_receipt_number, transaction_reference, payer_phone, mpesa_trans_time, result_code, result_desc, verified_at
       FROM payments WHERE sale_id = $1 ORDER BY created_at ASC`,
      [saleId]
    );

    const allocRes = await getDb().query(
      `SELECT id, split_mode, customer_label, allocated_amount, paid_amount, status, assigned_items, payment_id
       FROM sale_split_allocations WHERE sale_id = $1 ORDER BY created_at ASC`,
      [saleId]
    );

    const payments = payRes.rows.map((p) => ({ ...p, amount: Number(p.amount) }));
    const settledAmount = payments
      .filter((p) => p.status === 'PAID')
      .reduce((s, p) => s + p.amount, 0);

    res.json({
      saleId: sale.id,
      receiptNumber: sale.receipt_number,
      saleStatus: sale.status,
      totalAmount: Number(sale.total_amount),
      settledAmount: Number(settledAmount.toFixed(2)),
      payments,
      splitAllocations: allocRes.rows.map((a) => ({
        ...a,
        allocated_amount: Number(a.allocated_amount),
        paid_amount: Number(a.paid_amount),
      })),
    });
  } catch (err) {
    next(err);
  }
});

const refundSchema = z.object({
  reason: z.string().trim().min(3).max(240),
});

salesRouter.post('/:id/refund', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const parsed = refundSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'A refund reason (at least 3 characters) is required' });
      return;
    }

    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid sale ID' });
      return;
    }
    const saleId = idCheck.data;

    const outcome = await getDb().transaction(async (tx) => {
      const saleRes = await tx.query('SELECT * FROM sales WHERE id = $1 FOR UPDATE', [saleId]);
      const sale = saleRes.rows[0];
      if (!sale) {
        return { status: 404 as const, error: 'Sale not found' };
      }
      if (sale.status === 'REFUNDED') {
        return { status: 409 as const, error: 'Sale is already refunded' };
      }

      await tx.query(
        `UPDATE sales SET status = 'REFUNDED', refunded_by = $1, refund_reason = $2, refunded_at = NOW()
         WHERE id = $3`,
        [req.user!.id, parsed.data.reason, saleId]
      );
      await tx.query(`UPDATE payments SET status = 'REFUNDED' WHERE sale_id = $1`, [saleId]);
      const saleItemsRes = await tx.query<{
        product_id: string;
        flavour_id: string | null;
        quantity: number;
      }>(`SELECT product_id, flavour_id, quantity FROM sale_items WHERE sale_id = $1`, [saleId]);
      const saleMovRes = await tx.query<{
        product_id: string;
        flavour_id: string | null;
        deducted_qty: number;
      }>(
        `SELECT product_id, flavour_id, COALESCE(SUM(-quantity_delta), 0)::int AS deducted_qty
         FROM product_stock_movements
         WHERE reference_type = 'sale' AND reference_id = $1 AND movement_type = 'SALE'
         GROUP BY product_id, flavour_id`,
        [saleId]
      );
      const hasSaleMovements = saleMovRes.rows.length > 0;
      const remainingToRestore = new Map<string, number>();
      for (const m of saleMovRes.rows) {
        const key = `${m.product_id}:${m.flavour_id ?? ''}`;
        remainingToRestore.set(key, Math.max(0, Number(m.deducted_qty || 0)));
      }
      for (const item of saleItemsRes.rows) {
        const key = `${item.product_id}:${item.flavour_id ?? ''}`;
        const restoreQty = hasSaleMovements
          ? Math.min(Number(item.quantity), remainingToRestore.get(key) ?? 0)
          : Number(item.quantity);
        if (hasSaleMovements) {
          remainingToRestore.set(key, Math.max(0, (remainingToRestore.get(key) ?? 0) - restoreQty));
        }
        if (restoreQty <= 0) continue;
        const updRes = await tx.query<{ stock_units: number }>(
          `UPDATE products SET stock_units = stock_units + $1, updated_at = NOW() WHERE id = $2 RETURNING stock_units`,
          [restoreQty, item.product_id]
        );
        await tx.query(
          `INSERT INTO product_stock_movements (
            product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, actor_id
          ) VALUES ($1, $2, 'REFUND', $3, $4, 'sale', $5, $6, $7)`,
          [
            item.product_id,
            item.flavour_id ?? null,
            restoreQty,
            Number(updRes.rows[0]?.stock_units ?? 0),
            saleId,
            parsed.data.reason,
            req.user!.id,
          ]
        );
        if (item.flavour_id) {
          await tx.query(
            `UPDATE flavours SET stock_units = stock_units + $1, updated_at = NOW() WHERE id = $2`,
            [restoreQty, item.flavour_id]
          );
        }
      }
      await reverseRecipeIngredientsForSale(
        saleId,
        parsed.data.reason,
        req.user!.id,
        req.terminalId ?? null,
        tx
      );
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'SALE_REFUNDED',
          entityType: 'sale',
          entityId: saleId,
          details: { reason: parsed.data.reason, total_amount: Number(sale.total_amount) },
          terminalId: req.terminalId,
        },
        tx
      );
      return { status: 200 as const };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({ message: 'Sale refunded successfully' });
  } catch (err) {
    next(err);
  }
});
