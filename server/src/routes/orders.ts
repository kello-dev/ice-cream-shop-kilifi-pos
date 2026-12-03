import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import { recordAudit } from '../utils/audit.js';
import {
  isAuthorizerActiveAndPrivileged,
  verifyDiscountAuthToken,
} from '../utils/discountAuth.js';

export const ordersRouter = Router();

ordersRouter.use(requireAuth);

const orderItemSchema = z.object({
  key: z.string().min(1),
  productId: z.string().uuid(),
  productName: z.string().min(1),
  categoryName: z.string().min(1),
  flavourId: z.string().uuid().nullable().optional(),
  flavourName: z.string().nullable().optional(),
  hasToppings: z.boolean().default(false),
  quantity: z.number().int().min(1).max(500),
  unitPrice: z.number().min(0),
});

const createOrderSchema = z.object({
  id: z.string().uuid().optional(),
  customerLabel: z.string().trim().max(120).optional(),
  terminalId: z.string().trim().min(1).max(64).default('WEB-POS-1'),
  status: z.enum(['OPEN', 'HELD']).default('HELD'),
  items: z.array(orderItemSchema).min(1),
  discountAmount: z.number().min(0).default(0),
  discountReason: z.string().trim().max(240).optional(),
  discountAuthorizedBy: z.string().uuid().nullable().optional(),
  discountAuthToken: z.string().min(16).max(2048).optional(),
});

ordersRouter.get('/', async (req, res, next) => {
  try {
    const isCashier = req.user!.role === 'CASHIER';
    const statusParam = typeof req.query.status === 'string' ? req.query.status : null;

    const conditions: string[] = [];
    const params: any[] = [];

    if (statusParam) {
      params.push(statusParam);
      conditions.push(`o.status = $${params.length}`);
    } else {
      conditions.push(`o.status IN ('OPEN', 'HELD')`);
    }

    if (isCashier) {
      params.push(req.user!.id);
      conditions.push(`o.cashier_id = $${params.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await getDb().query(
      `SELECT o.*, u.full_name AS cashier_name, u.username AS cashier_username
       FROM open_orders o
       JOIN users u ON u.id = o.cashier_id
       ${where}
       ORDER BY o.updated_at DESC
       LIMIT 100`,
      params
    );

    res.json({
      orders: result.rows.map((o) => ({
        ...o,
        subtotal: Number(o.subtotal),
        discount_amount: Number(o.discount_amount),
        total_amount: Number(o.total_amount),
      })),
    });
  } catch (err) {
    next(err);
  }
});

ordersRouter.post('/', async (req, res, next) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid open order payload', details: parsed.error.flatten() });
      return;
    }

    const d = parsed.data;
    const orderId = d.id ?? uuidv4();
    const subtotal = Number(
      d.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0).toFixed(2)
    );
    const netAfterDiscount = Math.max(0, Number((subtotal - d.discountAmount).toFixed(2)));
    const taxSettingRes = await getDb().query<{ value: { rate: number; inclusive: boolean } }>(
      `SELECT value FROM settings WHERE key = 'tax_config'`
    );
    const taxConfig = taxSettingRes.rows[0]?.value ?? { rate: 0, inclusive: true };
    const taxRate = Number(taxConfig.rate || 0);
    const totalAmount =
      taxRate > 0 && !taxConfig.inclusive
        ? Number((netAfterDiscount + (netAfterDiscount * taxRate) / 100).toFixed(2))
        : netAfterDiscount;
    const termPrefix = d.terminalId.replace(/[^A-Z0-9]/gi, '').slice(0, 4).toUpperCase() || 'POS';
    const orderRef = `ORD-${termPrefix}-${Date.now().toString(36).toUpperCase().slice(-5)}-${Math.floor(100 + Math.random() * 900)}`;

    const outcome = await getDb().transaction(async (tx) => {
      if (d.id) {
        const dup = await tx.query('SELECT id FROM open_orders WHERE id = $1', [orderId]);
        if (dup.rows[0]) {
          return { status: 409 as const, error: 'Open order ID already exists' };
        }
      }

      let authorizerId: string | null = null;
      let boundJti: string | null = null;
      if (d.discountAmount > 0) {
        if (req.user!.role === 'ADMIN' || req.user!.can_authorize_discounts) {
          authorizerId = req.user!.id;
        } else {
          if (!d.discountAuthToken) {
            return { status: 403 as const, error: 'Discount authorization token is required for held orders' };
          }
          const claims = verifyDiscountAuthToken(d.discountAuthToken);
          if (
            !claims ||
            claims.targetType !== 'ORDER' ||
            claims.orderId !== orderId ||
            claims.cashierId !== req.user!.id ||
            d.discountAmount > claims.maxDiscountAmount
          ) {
            return { status: 403 as const, error: 'Invalid or mismatched order discount authorization token' };
          }
          if (!(await isAuthorizerActiveAndPrivileged(tx, claims.authorizerId))) {
            return { status: 403 as const, error: 'Discount authorizer is inactive or lacks permission' };
          }
          authorizerId = claims.authorizerId;
          boundJti = claims.jti;
        }
      }

      const result = await tx.query(
        `INSERT INTO open_orders (
          id, order_reference, customer_label, terminal_id, cashier_id, status,
          items, subtotal, discount_amount, discount_reason, discount_authorized_by,
          discount_authorization_jti, total_amount
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13)
        RETURNING *`,
        [
          orderId,
          orderRef,
          d.customerLabel || null,
          d.terminalId,
          req.user!.id,
          d.status,
          JSON.stringify(d.items),
          subtotal,
          d.discountAmount,
          d.discountReason ?? null,
          authorizerId,
          boundJti,
          totalAmount,
        ]
      );

      if (boundJti) {
        const bindRes = await tx.query(
          `UPDATE discount_authorizations
           SET bound_order_id = $1, order_was_bound = TRUE
           WHERE jti = $2
             AND target_type = 'ORDER'
             AND bound_order_id IS NULL
             AND bound_client_tx_id IS NULL
             AND cashier_id = $3
             AND authorizer_id = $4
             AND max_discount_amount >= $5
             AND expires_at > NOW()
             AND consumed_at IS NULL
             AND revoked_at IS NULL
           RETURNING jti`,
          [orderId, boundJti, req.user!.id, authorizerId, d.discountAmount]
        );
        if ((bindRes.rowCount ?? 0) === 0) {
          return { status: 403 as const, error: 'Discount authorization is expired, revoked, or already bound' };
        }
      }

      const created = result.rows[0];
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'OPEN_ORDER_CREATED',
          entityType: 'open_order',
          entityId: created.id,
          details: { order_reference: orderRef, status: d.status, total_amount: totalAmount },
          terminalId: d.terminalId,
        },
        tx
      );

      return { status: 201 as const, order: created };
    });

    if (outcome.status !== 201) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    const created = outcome.order;
    res.status(201).json({
      order: {
        ...created,
        subtotal: Number(created.subtotal),
        discount_amount: Number(created.discount_amount),
        total_amount: Number(created.total_amount),
      },
    });
  } catch (err) {
    next(err);
  }
});

const updateOrderSchema = z.object({
  customerLabel: z.string().trim().max(120).nullable().optional(),
  status: z.enum(['OPEN', 'HELD']).optional(),
  items: z.array(orderItemSchema).min(1).optional(),
  discountAmount: z.number().min(0).optional(),
  discountReason: z.string().trim().max(240).nullable().optional(),
  discountAuthorizedBy: z.string().uuid().nullable().optional(),
  discountAuthToken: z.string().min(16).max(2048).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

ordersRouter.patch('/:id', async (req, res, next) => {
  try {
    const parsed = updateOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid order update', details: parsed.error.flatten() });
      return;
    }

    const orderId = String(req.params.id);
    const d = parsed.data;

    const outcome = await getDb().transaction(async (tx) => {
      const existingRes = await tx.query('SELECT * FROM open_orders WHERE id = $1 FOR UPDATE', [orderId]);
      const existing = existingRes.rows[0];
      if (!existing) return { status: 404, error: 'Order not found' };

      if (existing.status !== 'OPEN' && existing.status !== 'HELD') {
        return { status: 400, error: `Cannot modify order in status ${existing.status}` };
      }

      if (req.user!.role === 'CASHIER' && existing.cashier_id !== req.user!.id) {
        return { status: 403, error: 'Cannot overwrite another cashier active order' };
      }

      if (d.expectedVersion !== undefined && Number(existing.version) !== d.expectedVersion) {
        return { status: 409, error: 'Order was updated elsewhere. Refresh order queue and retry.' };
      }

      const nextItems = d.items ?? existing.items;
      const subtotal = Number(
        (nextItems as Array<{ unitPrice: number; quantity: number }>)
          .reduce((s, i) => s + Number(i.unitPrice) * Number(i.quantity), 0)
          .toFixed(2)
      );
      const nextDiscount = d.discountAmount ?? Number(existing.discount_amount);
      const netAfterDiscount = Math.max(0, Number((subtotal - nextDiscount).toFixed(2)));
      const taxSettingRes = await tx.query<{ value: { rate: number; inclusive: boolean } }>(
        `SELECT value FROM settings WHERE key = 'tax_config'`
      );
      const taxConfig = taxSettingRes.rows[0]?.value ?? { rate: 0, inclusive: true };
      const taxRate = Number(taxConfig.rate || 0);
      const totalAmount =
        taxRate > 0 && !taxConfig.inclusive
          ? Number((netAfterDiscount + (netAfterDiscount * taxRate) / 100).toFixed(2))
          : netAfterDiscount;

      let nextAuthorizedBy: string | null = existing.discount_authorized_by ?? null;
      let nextJti: string | null = existing.discount_authorization_jti ?? null;

      if (nextDiscount <= 0) {
        if (nextJti) {
          await tx.query(
            `UPDATE discount_authorizations SET revoked_at = NOW()
             WHERE jti = $1 AND bound_order_id = $2 AND consumed_at IS NULL AND revoked_at IS NULL`,
            [nextJti, orderId]
          );
        }
        nextAuthorizedBy = null;
        nextJti = null;
      } else if (req.user!.role === 'ADMIN' || req.user!.can_authorize_discounts) {
        if (nextJti) {
          await tx.query(
            `UPDATE discount_authorizations SET revoked_at = NOW()
             WHERE jti = $1 AND bound_order_id = $2 AND consumed_at IS NULL AND revoked_at IS NULL`,
            [nextJti, orderId]
          );
        }
        nextAuthorizedBy = req.user!.id;
        nextJti = null;
      } else if (d.discountAuthToken) {
        const claims = verifyDiscountAuthToken(d.discountAuthToken);
        if (
          !claims ||
          claims.targetType !== 'ORDER' ||
          claims.orderId !== orderId ||
          claims.cashierId !== req.user!.id ||
          nextDiscount > claims.maxDiscountAmount
        ) {
          return { status: 403, error: 'Invalid or mismatched order discount authorization token' };
        }
        if (!(await isAuthorizerActiveAndPrivileged(tx, claims.authorizerId))) {
          return { status: 403, error: 'Discount authorizer is inactive or lacks permission' };
        }
        if (nextJti && nextJti !== claims.jti) {
          await tx.query(
            `UPDATE discount_authorizations SET revoked_at = NOW()
             WHERE jti = $1 AND bound_order_id = $2 AND consumed_at IS NULL AND revoked_at IS NULL`,
            [nextJti, orderId]
          );
        }
        const bindRes = await tx.query(
          `UPDATE discount_authorizations
           SET bound_order_id = $1, order_was_bound = TRUE
           WHERE jti = $2
             AND target_type = 'ORDER'
             AND bound_order_id IS NULL
             AND bound_client_tx_id IS NULL
             AND cashier_id = $3
             AND authorizer_id = $4
             AND max_discount_amount >= $5
             AND expires_at > NOW()
             AND consumed_at IS NULL
             AND revoked_at IS NULL
           RETURNING jti`,
          [orderId, claims.jti, req.user!.id, claims.authorizerId, nextDiscount]
        );
        if ((bindRes.rowCount ?? 0) === 0) {
          return { status: 403, error: 'Discount authorization is expired, revoked, or already bound' };
        }
        nextAuthorizedBy = claims.authorizerId;
        nextJti = claims.jti;
      } else if (nextDiscount <= Number(existing.discount_amount) && nextJti) {
        // Retain existing bound authorization without extending its original 15-minute expiry
      } else {
        return { status: 403, error: 'Discount authorization token is required to add or increase order discount' };
      }

      const updatedRes = await tx.query(
        `UPDATE open_orders SET
          customer_label = $1,
          status = $2,
          items = $3::jsonb,
          subtotal = $4,
          discount_amount = $5,
          discount_reason = $6,
          discount_authorized_by = $7,
          discount_authorization_jti = $8,
          total_amount = $9,
          version = version + 1,
          updated_at = NOW()
         WHERE id = $10
         RETURNING *`,
        [
          d.customerLabel === undefined ? existing.customer_label : d.customerLabel,
          d.status ?? existing.status,
          JSON.stringify(nextItems),
          subtotal,
          nextDiscount,
          d.discountReason === undefined ? existing.discount_reason : d.discountReason,
          nextAuthorizedBy,
          nextJti,
          totalAmount,
          orderId,
        ]
      );

      return { status: 200, order: updatedRes.rows[0] };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    const o = outcome.order;
    res.json({
      order: {
        ...o,
        subtotal: Number(o.subtotal),
        discount_amount: Number(o.discount_amount),
        total_amount: Number(o.total_amount),
      },
    });
  } catch (err) {
    next(err);
  }
});

const cancelOrderSchema = z.object({
  reason: z.string().trim().min(3).max(240),
});

ordersRouter.post('/:id/cancel', async (req, res, next) => {
  try {
    const parsed = cancelOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Cancellation reason (min 3 characters) is required' });
      return;
    }

    if (req.user!.role === 'CASHIER') {
      res.status(403).json({ error: 'Admin or Manager authorization is required to cancel an open order' });
      return;
    }

    const orderId = String(req.params.id);
    const outcome = await getDb().transaction(async (tx) => {
      const existingRes = await tx.query('SELECT * FROM open_orders WHERE id = $1 FOR UPDATE', [orderId]);
      const existing = existingRes.rows[0];
      if (!existing) return { status: 404, error: 'Order not found' };
      if (existing.status !== 'OPEN' && existing.status !== 'HELD') {
        return { status: 400, error: `Order is already ${existing.status}` };
      }

      await tx.query(
        `UPDATE open_orders SET
          status = 'CANCELLED',
          cancelled_by = $1,
          cancel_reason = $2,
          version = version + 1,
          updated_at = NOW()
         WHERE id = $3`,
        [req.user!.id, parsed.data.reason, orderId]
      );

      await tx.query(
        `UPDATE discount_authorizations
         SET revoked_at = NOW()
         WHERE bound_order_id = $1
           AND consumed_at IS NULL
           AND revoked_at IS NULL`,
        [orderId]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'OPEN_ORDER_CANCELLED',
          entityType: 'open_order',
          entityId: orderId,
          details: { order_reference: existing.order_reference, reason: parsed.data.reason },
          terminalId: req.terminalId,
        },
        tx
      );
      return { status: 200 };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({ message: 'Order cancelled' });
  } catch (err) {
    next(err);
  }
});
