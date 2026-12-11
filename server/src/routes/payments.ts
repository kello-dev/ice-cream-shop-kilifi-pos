import crypto from 'node:crypto';
import { Request, Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { DbExecutor, getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { deductRecipeIngredientsForSale } from '../services/inventoryService.js';
import { verifyPaystackSignature } from '../services/payments/paystack.js';
import { recordAudit } from '../utils/audit.js';
import { enqueueSyncOutbox, isHybridLocalEnabled } from '../services/hybridSyncService.js';
import { isMpesaRefUsed, lockMpesaRef, normalizeAndValidateMpesaRef } from '../utils/mpesaRef.js';
import { normalizeKenyanPhone } from '../utils/phone.js';
import { parseDateQueryParam, parseUuid } from '../utils/validation.js';

export const paymentsRouter = Router();

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyWebhookToken(req: Request): boolean {
  if (!env.daraja.webhookToken) {
    if (
      env.nodeEnv === 'test' ||
      process.env.DARAJA_ALLOW_UNAUTHENTICATED_WEBHOOKS_FOR_TEST === 'true'
    ) {
      return true;
    }
    console.error('Security rejection: DARAJA_WEBHOOK_TOKEN is not configured.');
    return false;
  }
  const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
  const headerToken = typeof req.headers['x-daraja-token'] === 'string' ? req.headers['x-daraja-token'] : '';
  return (
    (queryToken.length > 0 && safeTokenEqual(queryToken, env.daraja.webhookToken)) ||
    (headerToken.length > 0 && safeTokenEqual(headerToken, env.daraja.webhookToken))
  );
}

async function settleSaleIfFullyPaid(
  saleId: string,
  actorId: string | null,
  terminalId: string | null,
  tx: DbExecutor
): Promise<boolean> {
  // Lock sale row to prevent concurrent split-payment settlement races
  const saleRes = await tx.query<{ total_amount: string; status: string }>(
    'SELECT total_amount, status FROM sales WHERE id = $1 FOR UPDATE',
    [saleId]
  );
  const sale = saleRes.rows[0];
  if (!sale) return false;

  await tx.query(
    `UPDATE sale_split_allocations
     SET paid_amount = allocated_amount, status = 'PAID', updated_at = NOW()
     WHERE sale_id = $1
       AND status != 'PAID'
       AND payment_id IN (SELECT id FROM payments WHERE sale_id = $1 AND status = 'PAID')`,
    [saleId]
  );

  const paidRes = await tx.query<{ paid_sum: string }>(
    `SELECT COALESCE(SUM(amount), 0) AS paid_sum FROM payments WHERE sale_id = $1 AND status = 'PAID'`,
    [saleId]
  );
  const paidSum = Number(paidRes.rows[0]?.paid_sum || 0);
  const remainingDue = Number((Number(sale.total_amount) - paidSum).toFixed(4));
  if (remainingDue <= 0.01) {
    await tx.query(`UPDATE sales SET status = 'COMPLETED' WHERE id = $1`, [saleId]);
    await deductRecipeIngredientsForSale(saleId, actorId, terminalId, tx);
    return true;
  }
  return false;
}

// 1. Safaricom Daraja STK Push Callback Webhook
paymentsRouter.post('/webhooks/daraja', async (req, res, next) => {
  try {
    if (!verifyWebhookToken(req)) {
      res.status(401).json({ error: 'Unauthorized callback token' });
      return;
    }

    const callback = req.body?.Body?.stkCallback;
    if (!callback?.CheckoutRequestID || callback.ResultCode === undefined) {
      res.status(400).json({ error: 'Invalid Daraja STK callback payload' });
      return;
    }

    const checkoutId = String(callback.CheckoutRequestID);
    const resultCode = Number(callback.ResultCode);

    // Manual-only M-Pesa policy: STK callbacks never settle or modify payments/sales
    await recordAudit({
      action: 'MPESA_STK_CALLBACK_IGNORED',
      entityType: 'payment',
      details: { checkoutId, resultCode, policy: 'MANUAL_ONLY' },
    });

    res.json({ ResultCode: 0, ResultDesc: 'Ignored: manual-only M-Pesa policy active' });
  } catch (err) {
    next(err);
  }
});

// 2. Safaricom Daraja C2B Validation Webhook
paymentsRouter.post('/webhooks/c2b/validation', async (req, res) => {
  if (!verifyWebhookToken(req)) {
    res.status(401).json({ ResultCode: 'C2B00016', ResultDesc: 'Unauthorized' });
    return;
  }

  const transId = req.body?.TransID ? String(req.body.TransID).trim() : '';
  const rawAmt = req.body?.TransAmount !== undefined ? String(req.body.TransAmount).trim() : '';
  const transAmount = Number(rawAmt);

  if (!transId || !/^\d+(\.\d{1,2})?$/.test(rawAmt) || !Number.isFinite(transAmount) || transAmount <= 0) {
    res.json({ ResultCode: 'C2B00011', ResultDesc: 'Invalid Amount or Transaction ID' });
    return;
  }

  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

// 3. Safaricom Daraja C2B Buy Goods Confirmation Webhook
paymentsRouter.post('/webhooks/c2b/confirmation', async (req, res, next) => {
  try {
    if (!verifyWebhookToken(req)) {
      res.status(401).json({ error: 'Unauthorized callback token' });
      return;
    }

    const body = req.body || {};
    const transId = body.TransID ? String(body.TransID).trim() : '';
    const rawAmt = body.TransAmount !== undefined ? String(body.TransAmount).trim() : '';
    const transAmount = Number(rawAmt);

    if (
      !transId ||
      !/^\d+(\.\d{1,2})?$/.test(rawAmt) ||
      !Number.isFinite(transAmount) ||
      transAmount <= 0
    ) {
      res.status(400).json({ error: 'Invalid C2B confirmation payload' });
      return;
    }

    const rawMsisdn = body.MSISDN ? String(body.MSISDN).trim() : '';
    let normalizedMsisdn: string | null = null;
    if (rawMsisdn && /^\+?(254|0)(7|1)\d{8}$/.test(rawMsisdn)) {
      try {
        normalizedMsisdn = normalizeKenyanPhone(rawMsisdn);
      } catch {
        normalizedMsisdn = null;
      }
    }

    const billRef = body.BillRefNumber ? String(body.BillRefNumber).trim() : '';
    const incomingShortcode = body.BusinessShortCode ? String(body.BusinessShortCode).trim() : '';
    const expectedPaybill = env.daraja.paybillNumber ? env.daraja.paybillNumber.trim() : '';
    const shortcodeMatches = !expectedPaybill || incomingShortcode === expectedPaybill;

    await getDb().transaction(async (tx) => {
      // Duplicate callback protection inside transaction
      const [existingPay, existingUnmatched] = await Promise.all([
        tx.query('SELECT id FROM payments WHERE mpesa_receipt_number = $1', [transId]),
        tx.query('SELECT id FROM unmatched_mpesa_payments WHERE trans_id = $1', [transId]),
      ]);
      if (existingPay.rows[0] || existingUnmatched.rows[0]) {
        return;
      }

      // Manual-only M-Pesa policy: C2B callbacks never auto-match or auto-settle payments/sales.
      // Queue for explicit authorized human review and allocation.
      const mismatchNote = !shortcodeMatches
        ? `BusinessShortCode mismatch: expected "${expectedPaybill}", received "${incomingShortcode || 'missing'}"`
        : null;

      const unmRes = await tx.query<{ id: string }>(
        `INSERT INTO unmatched_mpesa_payments (
          trans_id, trans_amount, msisdn, first_name, middle_name, last_name,
          bill_ref_number, business_short_code, trans_time, status, notes, raw_payload
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'UNMATCHED', $10, $11::jsonb)
        ON CONFLICT (trans_id) DO NOTHING
        RETURNING id`,
        [
          transId,
          transAmount,
          rawMsisdn || null,
          body.FirstName ? String(body.FirstName) : null,
          body.MiddleName ? String(body.MiddleName) : null,
          body.LastName ? String(body.LastName) : null,
          billRef || null,
          incomingShortcode || null,
          body.TransTime ? String(body.TransTime) : null,
          mismatchNote,
          JSON.stringify(body),
        ]
      );
      if (unmRes.rows[0]) {
        await recordAudit(
          {
            action: !shortcodeMatches ? 'MPESA_C2B_SHORTCODE_MISMATCH' : 'MPESA_C2B_QUEUED_UNMATCHED',
            entityType: 'unmatched_mpesa_payment',
            entityId: unmRes.rows[0].id,
            details: {
              transId,
              transAmount,
              billRef,
              incomingShortcode: incomingShortcode || null,
            },
          },
          tx
        );
      }
    });

    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    next(err);
  }
});

// Paystack M-Pesa Charge Webhook (HMAC-SHA512 verified via x-paystack-signature)
paymentsRouter.post('/webhooks/paystack', async (req, res, next) => {
  try {
    const rawBody: Buffer | string | undefined =
      (req as any).rawBody ?? JSON.stringify(req.body);
    const sig =
      typeof req.headers['x-paystack-signature'] === 'string'
        ? req.headers['x-paystack-signature']
        : undefined;

    if (!verifyPaystackSignature(rawBody, sig)) {
      res.status(401).json({ error: 'Unauthorized Paystack signature' });
      return;
    }

    const event = String(req.body?.event || '');
    const data = req.body?.data;
    const reference = data?.reference ? String(data.reference) : '';

    if (!reference) {
      res.status(400).json({ error: 'Missing Paystack transaction reference' });
      return;
    }

    // Manual-only M-Pesa policy: Paystack webhooks never settle or modify payments/sales
    await recordAudit({
      action: 'PAYSTACK_CALLBACK_IGNORED',
      entityType: 'payment',
      details: { event, reference, policy: 'MANUAL_ONLY' },
    });

    res.json({ received: true, ignored: true, reason: 'Manual-only M-Pesa policy active' });
  } catch (err) {
    next(err);
  }
});

paymentsRouter.use(requireAuth);

// Public-safe M-Pesa configuration for POS UI (never exposes secrets)
paymentsRouter.get('/mpesa/config', (_req, res) => {
  res.json({
    paybillNumber: env.daraja.paybillNumber || null,
    stkPushEnabled: false,
    stkProvider: 'none',
    manualOnly: true,
    sendMoneyPhone: env.daraja.sendMoneyPhone || null,
    sendMoneyName: env.daraja.sendMoneyName || 'Ice Cream Shop Kilifi',
    env: env.daraja.env,
  });
});

// List Unmatched M-Pesa Payments (Admin & Manager)
paymentsRouter.get('/unmatched', requireRole('ADMIN', 'MANAGER'), async (_req, res, next) => {
  try {
    const result = await getDb().query(
      `SELECT u.*, usr.full_name AS allocated_by_name
       FROM unmatched_mpesa_payments u
       LEFT JOIN users usr ON usr.id = u.allocated_by
       ORDER BY u.received_at DESC
       LIMIT 100`
    );
    res.json({
      unmatched: result.rows.map((r) => ({ ...r, trans_amount: Number(r.trans_amount) })),
    });
  } catch (err) {
    next(err);
  }
});

const allocateSchema = z.object({
  paymentId: z.string().uuid(),
  notes: z.string().trim().max(300).optional(),
});

// Allocate an Unmatched M-Pesa payment to a specific PENDING payment
paymentsRouter.post('/unmatched/:id/allocate', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const parsed = allocateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid target paymentId is required' });
      return;
    }

    const unmatchedId = parseUuid(req.params.id);
    if (!unmatchedId) {
      res.status(400).json({ error: 'Invalid unmatched payment ID' });
      return;
    }
    const { paymentId, notes } = parsed.data;

    const outcome = await getDb().transaction(async (tx) => {
      const unmRes = await tx.query('SELECT * FROM unmatched_mpesa_payments WHERE id = $1 FOR UPDATE', [
        unmatchedId,
      ]);
      const unm = unmRes.rows[0];
      if (!unm) return { status: 404, error: 'Unmatched payment not found' };
      if (unm.status !== 'UNMATCHED') return { status: 400, error: `Already ${unm.status}` };

      const payRes = await tx.query(
        `SELECT p.*, s.status AS sale_status
         FROM payments p
         JOIN sales s ON s.id = p.sale_id
         WHERE p.id = $1
         FOR UPDATE OF p, s`,
        [paymentId]
      );
      const pay = payRes.rows[0];
      if (!pay) return { status: 404, error: 'Target payment not found' };
      if (pay.status === 'REFUNDED' || pay.sale_status === 'REFUNDED') {
        return { status: 400, error: 'Cannot allocate an unmatched payment to a refunded sale' };
      }
      if (pay.status === 'PAID') return { status: 400, error: 'Target payment is already PAID' };

      if (Math.abs(Number(unm.trans_amount) - Number(pay.amount)) > 0.01) {
        return {
          status: 400,
          error: `Amount mismatch: M-Pesa received KSh ${unm.trans_amount}, target payment is KSh ${pay.amount}`,
        };
      }

      const normalizedTransId = normalizeAndValidateMpesaRef(String(unm.trans_id || ''));
      if (!normalizedTransId) {
        return {
          status: 400,
          error: 'Unmatched M-Pesa transaction reference has an invalid format',
        };
      }

      await lockMpesaRef(tx, normalizedTransId);
      if (await isMpesaRefUsed(tx, normalizedTransId, pay.id)) {
        return {
          status: 409,
          error: `M-Pesa transaction reference ${normalizedTransId} has already been used`,
        };
      }

      await tx.query(
        `UPDATE payments SET
          status = 'PAID',
          verification_status = 'CONFIRMED',
          mpesa_receipt_number = $1,
          transaction_reference = $1,
          verified_by = $2,
          verified_at = NOW()
         WHERE id = $3`,
        [normalizedTransId, req.user!.id, pay.id]
      );

      await tx.query(
        `UPDATE unmatched_mpesa_payments SET
          status = 'ALLOCATED',
          matched_payment_id = $1,
          allocated_by = $2,
          allocated_at = NOW(),
          notes = $3
         WHERE id = $4`,
        [pay.id, req.user!.id, notes ?? null, unmatchedId]
      );

      const saleCompleted = await settleSaleIfFullyPaid(
        pay.sale_id,
        req.user!.id,
        req.terminalId ?? null,
        tx
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'MPESA_UNMATCHED_ALLOCATED',
          entityType: 'unmatched_mpesa_payment',
          entityId: unmatchedId,
          details: { transId: unm.trans_id, paymentId: pay.id, saleCompleted },
          terminalId: req.terminalId,
        },
        tx
      );

      return { status: 200, saleCompleted };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({ message: 'Unmatched M-Pesa payment allocated', saleCompleted: outcome.saleCompleted });
  } catch (err) {
    next(err);
  }
});

const verifyPaymentSchema = z
  .object({
    transactionReference: z.string().trim().min(1).max(120).optional(),
    confirmShopPhone: z.boolean().optional(),
    receivedAmount: z.number().positive().optional(),
    payerPhone: z.string().trim().max(24).optional(),
    transTime: z.string().datetime().optional(),
  })
  .refine((d) => Boolean(d.transactionReference) || d.confirmShopPhone === true, {
    message: 'Confirm payment on shop M-Pesa phone or provide a transaction reference',
  });

paymentsRouter.post('/:id/verify', requireRole('ADMIN', 'MANAGER', 'CASHIER'), async (req, res, next) => {
  try {
    const parsed = verifyPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Confirm payment on shop M-Pesa phone or provide a valid transaction reference' });
      return;
    }

    const paymentId = parseUuid(req.params.id);
    if (!paymentId) {
      res.status(400).json({ error: 'Invalid payment ID' });
      return;
    }
    const { transactionReference, confirmShopPhone, receivedAmount, payerPhone, transTime } = parsed.data;
    let normalizedRef: string | null = null;
    if (transactionReference !== undefined) {
      normalizedRef = normalizeAndValidateMpesaRef(transactionReference);
      if (!normalizedRef) {
        res.status(400).json({
          error: 'Invalid M-Pesa transaction reference format (use 5–64 alphanumeric characters, hyphens, or underscores)',
        });
        return;
      }
    }
    let normalizedPayerPhone: string | null = null;
    if (payerPhone) {
      try {
        normalizedPayerPhone = normalizeKenyanPhone(payerPhone);
      } catch (err: any) {
        res.status(400).json({ error: err.message });
        return;
      }
    }

    const outcome = await getDb().transaction(async (tx) => {
      // Lock payment row first (consistent lock order: payments -> sales)
      const paymentRes = await tx.query(
        `SELECT p.*, s.status AS sale_status, s.cashier_id AS sale_cashier_id
         FROM payments p
         JOIN sales s ON s.id = p.sale_id
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [paymentId]
      );
      const payment = paymentRes.rows[0];
      if (!payment) return { status: 404, error: 'Payment not found' };
      if (req.user!.role === 'CASHIER') {
        if (payment.method !== 'MPESA') {
          return { status: 403, error: 'Cashiers may only verify manual M-Pesa payments' };
        }
        if (payment.sale_cashier_id !== req.user!.id) {
          return { status: 403, error: 'Cashiers may only verify manual M-Pesa payments on their own sales' };
        }
      }
      if (payment.status === 'REFUNDED' || payment.sale_status === 'REFUNDED') {
        return { status: 400, error: 'Cannot verify a payment on a refunded sale' };
      }
      if (payment.status === 'FAILED') {
        return { status: 400, error: 'Cannot verify a payment that has already failed or been rejected' };
      }
      if (payment.status === 'PAID' || payment.verification_status === 'CONFIRMED') {
        return { status: 400, error: 'Payment is already confirmed as PAID' };
      }

      if (receivedAmount !== undefined && Math.abs(receivedAmount - Number(payment.amount)) > 0.01) {
        return {
          status: 400,
          error: `Amount mismatch: expected KSh ${payment.amount}, received KSh ${receivedAmount}`,
        };
      }

      // Prevent reuse of an M-Pesa transaction code across payments and in-house settlements (case-insensitive)
      if (payment.method === 'MPESA' && normalizedRef) {
        await lockMpesaRef(tx, normalizedRef);
        if (await isMpesaRefUsed(tx, normalizedRef, paymentId)) {
          return {
            status: 409,
            error: `M-Pesa transaction code ${normalizedRef} has already been used`,
          };
        }
      }

      await tx.query(
        `UPDATE payments SET
          status = 'PAID',
          verification_status = 'CONFIRMED',
          transaction_reference = COALESCE($1, transaction_reference),
          mpesa_receipt_number = CASE WHEN method = 'MPESA' AND $1 IS NOT NULL THEN $1 ELSE mpesa_receipt_number END,
          payer_phone = COALESCE($2, payer_phone),
          mpesa_trans_time = COALESCE($3::timestamptz, mpesa_trans_time),
          verified_by = $4,
          verified_at = NOW()
         WHERE id = $5`,
        [normalizedRef, normalizedPayerPhone, transTime ?? null, req.user!.id, paymentId]
      );
      const saleCompleted = await settleSaleIfFullyPaid(
        payment.sale_id,
        req.user!.id,
        req.terminalId ?? null,
        tx
      );
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'PAYMENT_MANUALLY_VERIFIED',
          entityType: 'payment',
          entityId: paymentId,
          details: {
            method: payment.method,
            mpesa_mode: payment.mpesa_mode,
            confirm_shop_phone: Boolean(confirmShopPhone),
            transaction_reference: normalizedRef,
            received_amount: receivedAmount ?? Number(payment.amount),
            sale_completed: saleCompleted,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      return { status: 200, saleCompleted };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({
      message: outcome.saleCompleted
        ? 'Payment verified and sale completed'
        : 'Payment leg verified; awaiting remaining split payment verification',
      saleCompleted: outcome.saleCompleted,
    });
  } catch (err) {
    next(err);
  }
});

paymentsRouter.post('/:id/fail', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid payment ID' });
      return;
    }
    const paymentId = idCheck.data;

    const outcome = await getDb().transaction(async (tx) => {
      const paymentRes = await tx.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
      const payment = paymentRes.rows[0];
      if (!payment) {
        return { status: 404 as const, error: 'Payment not found' };
      }

      const saleRes = await tx.query('SELECT id, status FROM sales WHERE id = $1 FOR UPDATE', [payment.sale_id]);
      const sale = saleRes.rows[0];
      if (!sale) {
        return { status: 404 as const, error: 'Associated sale not found' };
      }

      if (payment.status === 'PAID' || payment.status === 'REFUNDED' || sale.status === 'REFUNDED') {
        return {
          status: 409 as const,
          error: `Cannot mark ${payment.status} payment as FAILED`,
        };
      }
      if (payment.status !== 'PENDING') {
        return {
          status: 409 as const,
          error: `Cannot mark payment in status ${payment.status} as FAILED`,
        };
      }

      await tx.query(`UPDATE payments SET status = 'FAILED' WHERE id = $1`, [paymentId]);
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'PAYMENT_MARKED_FAILED',
          entityType: 'payment',
          entityId: paymentId,
          details: { sale_id: payment.sale_id, previous_status: payment.status },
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

    res.json({ message: 'Payment marked as FAILED' });
  } catch (err) {
    next(err);
  }
});

paymentsRouter.get('/in-house', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const statusParam = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
    const personParam = typeof req.query.person === 'string' ? req.query.person.trim() : '';
    const fromCheck = parseDateQueryParam(req.query.from, 'from');
    const toCheck = parseDateQueryParam(req.query.to, 'to');
    if (!fromCheck.ok || !toCheck.ok) {
      res.status(400).json({ error: !fromCheck.ok ? fromCheck.error : (!toCheck.ok ? toCheck.error : 'Invalid date') });
      return;
    }
    const fromParam = fromCheck.value;
    const toParam = toCheck.value;

    const conditions = [`p.method = 'IN_HOUSE'`, `s.status != 'REFUNDED'`];
    const params: any[] = [];

    if (statusParam === 'PAID' || statusParam === 'UNPAID' || statusParam === 'PARTIALLY_PAID') {
      params.push(statusParam);
      conditions.push(`COALESCE(p.in_house_status, CASE WHEN p.in_house_settled THEN 'PAID' ELSE 'UNPAID' END) = $${params.length}`);
    }
    if (personParam) {
      params.push(`%${personParam}%`);
      conditions.push(`p.in_house_person ILIKE $${params.length}`);
    }
    if (fromParam) {
      params.push(fromParam);
      conditions.push(`s.sold_at >= $${params.length}::timestamptz`);
    }
    if (toParam) {
      params.push(toParam);
      conditions.push(`s.sold_at <= $${params.length}::timestamptz`);
    }

    const resRows = await getDb().query(
      `SELECT p.id AS payment_id, p.sale_id, s.receipt_number, s.sold_at,
              p.in_house_person, p.transaction_reference,
              p.amount AS original_value,
              p.in_house_amount_paid AS amount_paid,
              GREATEST(p.amount - p.in_house_amount_paid, 0) AS outstanding_balance,
              COALESCE(p.in_house_status, CASE WHEN p.in_house_settled THEN 'PAID' ELSE 'UNPAID' END) AS in_house_status,
              p.in_house_settled, p.in_house_settled_at, p.in_house_settled_method,
              u.full_name AS cashier_name
       FROM payments p
       JOIN sales s ON s.id = p.sale_id
       JOIN users u ON u.id = s.cashier_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY s.sold_at DESC
       LIMIT 300`,
      params
    );

    const saleIds = resRows.rows.map((r) => r.sale_id);
    const payIds = resRows.rows.map((r) => r.payment_id);
    const itemsMap: Record<string, any[]> = {};
    const settlementsMap: Record<string, any[]> = {};

    if (saleIds.length > 0) {
      const [itemsRes, settleRes] = await Promise.all([
        getDb().query(`SELECT * FROM sale_items WHERE sale_id = ANY($1::uuid[])`, [saleIds]),
        getDb().query(
          `SELECT ihs.*, u.full_name AS received_by_name
           FROM in_house_settlements ihs
           JOIN users u ON u.id = ihs.received_by
           WHERE ihs.payment_id = ANY($1::uuid[])
           ORDER BY ihs.settled_at DESC`,
          [payIds]
        ),
      ]);
      for (const item of itemsRes.rows) {
        if (!itemsMap[item.sale_id]) itemsMap[item.sale_id] = [];
        itemsMap[item.sale_id].push({
          ...item,
          unit_price: Number(item.unit_price),
          line_total: Number(item.line_total),
        });
      }
      for (const st of settleRes.rows) {
        if (!settlementsMap[st.payment_id]) settlementsMap[st.payment_id] = [];
        settlementsMap[st.payment_id].push({
          ...st,
          amount: Number(st.amount),
        });
      }
    }

    res.json({
      records: resRows.rows.map((r) => ({
        ...r,
        original_value: Number(r.original_value),
        amount_paid: Number(r.amount_paid),
        outstanding_balance: Number(r.outstanding_balance),
        items: itemsMap[r.sale_id] || [],
        settlements: settlementsMap[r.payment_id] || [],
      })),
    });
  } catch (err) {
    next(err);
  }
});

const settleInHouseSchema = z.object({
  settledMethod: z.enum(['CASH', 'MPESA']),
  amount: z.number().finite().positive().optional(),
  transactionReference: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(300).optional(),
  clientSettlementId: z.string().uuid().optional(),
});

paymentsRouter.post('/:id/settle-in-house', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid payment ID' });
      return;
    }

    const parsed = settleInHouseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid settlement method (CASH or MPESA) and positive amount are required' });
      return;
    }

    const paymentId = idCheck.data;
    let normalizedSettlementRef: string | null = null;
    if (parsed.data.settledMethod === 'MPESA') {
      if (!parsed.data.transactionReference) {
        res.status(400).json({ error: 'A valid M-Pesa transaction reference is required for M-Pesa settlements' });
        return;
      }
      normalizedSettlementRef = normalizeAndValidateMpesaRef(parsed.data.transactionReference);
      if (!normalizedSettlementRef) {
        res.status(400).json({
          error: 'Invalid M-Pesa transaction reference format (use 5–64 alphanumeric characters, hyphens, or underscores)',
        });
        return;
      }
    } else if (parsed.data.transactionReference) {
      normalizedSettlementRef = parsed.data.transactionReference.trim().toUpperCase();
    }

    const outcome = await getDb().transaction(async (tx) => {
      if (parsed.data.clientSettlementId) {
        const dupRes = await tx.query(
          'SELECT id FROM in_house_settlements WHERE client_settlement_id = $1',
          [parsed.data.clientSettlementId]
        );
        if (dupRes.rows.length > 0) {
          return { status: 409, error: 'Duplicate settlement submission ignored' };
        }
      }

      const payRes = await tx.query(
        `SELECT p.*, s.status AS sale_status
         FROM payments p
         JOIN sales s ON s.id = p.sale_id
         WHERE p.id = $1
         FOR UPDATE OF p, s`,
        [paymentId]
      );
      const pay = payRes.rows[0];
      if (!pay) return { status: 404, error: 'Payment not found' };
      if (pay.status === 'REFUNDED' || pay.sale_status === 'REFUNDED') {
        return { status: 400, error: 'Cannot settle an in-house payment on a refunded sale' };
      }
      if (pay.method !== 'IN_HOUSE') {
        return { status: 400, error: 'Only IN-HOUSE consumption records can be settled here' };
      }

      if (parsed.data.settledMethod === 'MPESA' && normalizedSettlementRef) {
        await lockMpesaRef(tx, normalizedSettlementRef);
        if (await isMpesaRefUsed(tx, normalizedSettlementRef)) {
          return {
            status: 409,
            error: `M-Pesa transaction reference ${normalizedSettlementRef} has already been used`,
          };
        }
      }

      const originalValue = Number(pay.amount);
      const currentPaid = Number(pay.in_house_amount_paid || (pay.in_house_settled ? originalValue : 0));
      const outstanding = Number(Math.max(0, originalValue - currentPaid).toFixed(2));

      if (pay.in_house_settled || outstanding <= 0) {
        return { status: 400, error: 'In-house record is already fully settled' };
      }

      const settleAmount = Number((parsed.data.amount ?? outstanding).toFixed(2));
      if (settleAmount <= 0) {
        return { status: 400, error: 'Settlement amount must be greater than 0' };
      }
      if (settleAmount > outstanding + 0.0001) {
        return {
          status: 400,
          error: `Settlement amount (KSh ${settleAmount.toFixed(2)}) exceeds outstanding balance (KSh ${outstanding.toFixed(2)})`,
        };
      }

      const newPaid = Number(Math.min(originalValue, currentPaid + settleAmount).toFixed(2));
      const newRemaining = Number(Math.max(0, originalValue - newPaid).toFixed(2));
      const newStatus = newRemaining <= 0 ? 'PAID' : 'PARTIALLY_PAID';
      const isFullySettled = newStatus === 'PAID';

      const settlementIns = await tx.query(
        `INSERT INTO in_house_settlements (
          payment_id, sale_id, client_settlement_id, amount, settled_method, transaction_reference, received_by, notes
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *`,
        [
          paymentId,
          pay.sale_id,
          parsed.data.clientSettlementId ?? null,
          settleAmount,
          parsed.data.settledMethod,
          normalizedSettlementRef,
          req.user!.id,
          parsed.data.notes ?? null,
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
          newPaid,
          newStatus,
          isFullySettled,
          parsed.data.settledMethod,
          req.user!.id,
          normalizedSettlementRef,
          paymentId,
        ]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: isFullySettled ? 'IN_HOUSE_SETTLED' : 'IN_HOUSE_PARTIAL_SETTLEMENT',
          entityType: 'payment',
          entityId: paymentId,
          details: {
            in_house_person: pay.in_house_person,
            original_value: originalValue,
            settled_amount: settleAmount,
            total_paid: newPaid,
            outstanding_balance: newRemaining,
            in_house_status: newStatus,
            settled_method: parsed.data.settledMethod,
            transaction_reference: normalizedSettlementRef,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      if (isHybridLocalEnabled()) {
        const saleMeta = await tx.query<{ client_tx_id: string | null; receipt_number: string }>(
          'SELECT client_tx_id, receipt_number FROM sales WHERE id = $1',
          [pay.sale_id]
        );
        const clientSettlementId = parsed.data.clientSettlementId || settlementIns.rows[0].id || crypto.randomUUID();
        await enqueueSyncOutbox(tx, 'IN_HOUSE_SETTLEMENT', clientSettlementId, {
          clientSettlementId,
          paymentId,
          saleId: pay.sale_id,
          saleClientTxId: saleMeta.rows[0]?.client_tx_id ?? null,
          receiptNumber: saleMeta.rows[0]?.receipt_number ?? null,
          amount: settleAmount,
          settledMethod: parsed.data.settledMethod,
          transactionReference: normalizedSettlementRef ?? undefined,
          notes: parsed.data.notes ?? undefined,
          settledAt: new Date().toISOString(),
          actorId: req.user!.id,
        });
      }

      return {
        status: 200,
        settlement: settlementIns.rows[0],
        in_house_status: newStatus,
        amount_paid: newPaid,
        outstanding_balance: newRemaining,
      };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({
      message:
        outcome.in_house_status === 'PAID'
          ? 'In-house balance fully settled without duplicating revenue'
          : 'Partial in-house payment recorded',
      in_house_status: outcome.in_house_status,
      amount_paid: outcome.amount_paid,
      outstanding_balance: outcome.outstanding_balance,
      settlement: {
        ...outcome.settlement,
        amount: Number(outcome.settlement.amount),
      },
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Duplicate settlement submission ignored' });
      return;
    }
    next(err);
  }
});

// Automated Paystack verification is disabled under the manual-only M-Pesa policy
paymentsRouter.post('/:id/check-paystack', async (req, res, next) => {
  try {
    const paymentId = parseUuid(req.params.id);
    await recordAudit({
      actorId: req.user!.id,
      action: 'AUTOMATED_PAYMENT_CHECK_REJECTED',
      entityType: 'payment',
      entityId: paymentId,
      details: { endpoint: 'check-paystack', policy: 'MANUAL_ONLY' },
      terminalId: req.terminalId,
    });
    res.status(410).json({
      error: 'Automated Paystack payment verification is disabled. Confirm M-Pesa payments manually.',
    });
  } catch (err) {
    next(err);
  }
});

// Automated M-Pesa STK Push initiation/retry is disabled under the manual-only M-Pesa policy
paymentsRouter.post('/:id/initiate-stk', async (req, res, next) => {
  try {
    const paymentId = parseUuid(req.params.id);
    await recordAudit({
      actorId: req.user!.id,
      action: 'AUTOMATED_PAYMENT_INITIATION_REJECTED',
      entityType: 'payment',
      entityId: paymentId,
      details: { endpoint: 'initiate-stk', policy: 'MANUAL_ONLY' },
      terminalId: req.terminalId,
    });
    res.status(410).json({
      error: 'M-Pesa STK Push is disabled. All M-Pesa payments must be confirmed manually.',
    });
  } catch (err) {
    next(err);
  }
});
