import { Router } from 'express';
import { z } from 'zod';
import { DbExecutor, getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../utils/audit.js';
import { enqueueSyncOutbox, isHybridLocalEnabled } from '../services/hybridSyncService.js';
import crypto from 'node:crypto';

export const shiftsRouter = Router();

shiftsRouter.use(requireAuth);

function canManageShifts(user: Express.Request['user']) {
  return Boolean(user && (user.role === 'ADMIN' || (user.role === 'MANAGER' && user.can_manage_shifts)));
}

async function computeShiftTotals(shiftId: string, openingFloat: number, db: DbExecutor) {
  const payRes = await db.query<{
    method: string;
    payment_status: string;
    sale_status: string;
    total: string;
  }>(
    `SELECT p.method, p.status AS payment_status, s.status AS sale_status, COALESCE(SUM(p.amount), 0) AS total
     FROM payments p
     JOIN sales s ON s.id = p.sale_id
     WHERE s.shift_id = $1
     GROUP BY p.method, p.status, s.status`,
    [shiftId]
  );

  const movRes = await db.query<{ type: string; total: string }>(
    `SELECT type, COALESCE(SUM(amount), 0) AS total
     FROM shift_cash_movements
     WHERE shift_id = $1
     GROUP BY type`,
    [shiftId]
  );

  let grossCashSales = 0;
  let cashRefunds = 0;
  let mpesaSales = 0;
  let cardSales = 0;
  for (const row of payRes.rows) {
    const amt = Number(row.total || 0);
    if (row.method === 'CASH') {
      if (row.payment_status === 'PAID' || row.payment_status === 'REFUNDED') {
        grossCashSales += amt;
      }
      if (row.payment_status === 'REFUNDED' || row.sale_status === 'REFUNDED') {
        cashRefunds += amt;
      }
    } else if (row.method === 'MPESA' && row.payment_status === 'PAID' && row.sale_status !== 'REFUNDED') {
      mpesaSales += amt;
    } else if (row.method === 'CARD' && row.payment_status === 'PAID' && row.sale_status !== 'REFUNDED') {
      cardSales += amt;
    }
  }

  let payouts = 0;
  let withdrawals = 0;
  let floatTopups = 0;
  for (const row of movRes.rows) {
    if (row.type === 'PAYOUT') payouts = Number(row.total);
    if (row.type === 'WITHDRAWAL') withdrawals = Number(row.total);
    if (row.type === 'FLOAT_TOPUP') floatTopups = Number(row.total);
  }

  const cashMovementsNet = Number((floatTopups - payouts - withdrawals).toFixed(2));
  const expectedClosingCash = Number(
    (openingFloat + grossCashSales - cashRefunds + cashMovementsNet).toFixed(2)
  );

  return {
    cash_sales: Number(grossCashSales.toFixed(2)),
    cash_refunds: Number(cashRefunds.toFixed(2)),
    net_cash_sales: Number((grossCashSales - cashRefunds).toFixed(2)),
    mpesa_sales: Number(mpesaSales.toFixed(2)),
    card_sales: Number(cardSales.toFixed(2)),
    other_payments_total: Number((mpesaSales + cardSales).toFixed(2)),
    payouts: Number(payouts.toFixed(2)),
    withdrawals: Number(withdrawals.toFixed(2)),
    float_topups: Number(floatTopups.toFixed(2)),
    cash_movements_net: cashMovementsNet,
    expected_closing_cash: expectedClosingCash,
  };
}

shiftsRouter.get('/current', async (req, res, next) => {
  try {
    const db = getDb();
    const shiftRes = await db.query(
      `SELECT * FROM shifts WHERE cashier_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1`,
      [req.user!.id]
    );
    const shift = shiftRes.rows[0];
    if (!shift) {
      res.json({ shift: null });
      return;
    }

    const totals = await computeShiftTotals(shift.id, Number(shift.opening_float), db);
    const movementsRes = await db.query(
      'SELECT * FROM shift_cash_movements WHERE shift_id = $1 ORDER BY created_at DESC',
      [shift.id]
    );

    res.json({
      shift: {
        ...shift,
        opening_float: Number(shift.opening_float),
        ...totals,
        movements: movementsRes.rows.map((m) => ({ ...m, amount: Number(m.amount) })),
      },
    });
  } catch (err) {
    next(err);
  }
});

const openShiftSchema = z.object({
  openingFloat: z.number().min(0),
  terminalId: z.string().trim().min(1).max(64).default('WEB-POS-1'),
});

shiftsRouter.post('/open', async (req, res, next) => {
  try {
    const parsed = openShiftSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid opening cash float is required' });
      return;
    }

    const outcome = await getDb().transaction(async (tx) => {
      await tx.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [req.user!.id]);

      const existing = await tx.query(
        `SELECT id FROM shifts WHERE cashier_id = $1 AND status = 'OPEN'`,
        [req.user!.id]
      );
      if (existing.rows[0]) {
        return { status: 409 as const, error: 'You already have an open shift' };
      }

      const inserted = await tx.query(
        `INSERT INTO shifts (cashier_id, terminal_id, status, opening_float)
         VALUES ($1, $2, 'OPEN', $3) RETURNING *`,
        [req.user!.id, parsed.data.terminalId, parsed.data.openingFloat]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'SHIFT_OPENED',
          entityType: 'shift',
          entityId: inserted.rows[0].id,
          details: { opening_float: parsed.data.openingFloat },
          terminalId: parsed.data.terminalId,
        },
        tx
      );

      if (isHybridLocalEnabled()) {
        const clientEventId = inserted.rows[0].id;
        await enqueueSyncOutbox(tx, 'SHIFT', clientEventId, {
          clientEventId,
          action: 'OPEN',
          shiftId: inserted.rows[0].id,
          cashierId: req.user!.id,
          terminalId: parsed.data.terminalId,
          openingFloat: parsed.data.openingFloat,
          openedAt: inserted.rows[0].opened_at || new Date().toISOString(),
        });
      }

      return { status: 201 as const, shift: inserted.rows[0] };
    });

    if (outcome.status !== 201) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.status(201).json({
      shift: { ...outcome.shift, opening_float: Number(outcome.shift.opening_float) },
    });
  } catch (err) {
    next(err);
  }
});

const cashMovementSchema = z.object({
  type: z.enum(['PAYOUT', 'WITHDRAWAL', 'FLOAT_TOPUP']),
  amount: z.number().positive(),
  reason: z.string().trim().min(3).max(240),
});

shiftsRouter.post('/:id/cash-movement', async (req, res, next) => {
  try {
    const parsed = cashMovementSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Type, positive amount, and reason are required' });
      return;
    }

    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid shift ID' });
      return;
    }
    const shiftId = idCheck.data;

    const outcome = await getDb().transaction(async (tx) => {
      const shiftRes = await tx.query('SELECT * FROM shifts WHERE id = $1 FOR UPDATE', [shiftId]);
      const shift = shiftRes.rows[0];
      if (!shift) {
        return { status: 404 as const, error: 'Shift not found' };
      }
      if (shift.cashier_id !== req.user!.id && !canManageShifts(req.user)) {
        return { status: 403 as const, error: 'Cannot modify another cashier shift' };
      }
      if (shift.status !== 'OPEN') {
        return { status: 400 as const, error: 'Can only record cash movements on an OPEN shift' };
      }

      const movRes = await tx.query(
        `INSERT INTO shift_cash_movements (shift_id, type, amount, reason, actor_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [shiftId, parsed.data.type, parsed.data.amount, parsed.data.reason, req.user!.id]
      );
      const movement = movRes.rows[0];

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'SHIFT_CASH_MOVEMENT',
          entityType: 'shift',
          entityId: shiftId,
          details: {
            movement_id: movement.id,
            type: parsed.data.type,
            amount: parsed.data.amount,
            reason: parsed.data.reason,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      if (isHybridLocalEnabled()) {
        const clientEventId = movement.id;
        await enqueueSyncOutbox(tx, 'SHIFT', clientEventId, {
          clientEventId,
          action: 'CASH_MOVEMENT',
          shiftId,
          movementId: movement.id,
          type: parsed.data.type,
          amount: parsed.data.amount,
          reason: parsed.data.reason,
          actorId: req.user!.id,
          createdAt: movement.created_at || new Date().toISOString(),
        });
      }

      return { status: 201 as const, movement };
    });

    if (outcome.status !== 201) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.status(201).json({
      movement: { ...outcome.movement, amount: Number(outcome.movement.amount) },
    });
  } catch (err) {
    next(err);
  }
});

const closeShiftSchema = z.object({
  actualClosingCash: z.number().min(0),
  closingNotes: z.string().trim().max(400).optional(),
});

shiftsRouter.post('/:id/close', async (req, res, next) => {
  try {
    const parsed = closeShiftSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid actual closing cash is required' });
      return;
    }

    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid shift ID' });
      return;
    }
    const shiftId = idCheck.data;

    const outcome = await getDb().transaction(async (tx) => {
      const shiftRes = await tx.query('SELECT * FROM shifts WHERE id = $1 FOR UPDATE', [shiftId]);
      const shift = shiftRes.rows[0];
      if (!shift) {
        return { status: 404 as const, error: 'Shift not found' };
      }
      if (shift.cashier_id !== req.user!.id && !canManageShifts(req.user)) {
        return { status: 403 as const, error: 'Cannot close another cashier shift' };
      }
      if (shift.status !== 'OPEN') {
        return { status: 409 as const, error: 'Shift is already closed' };
      }

      const totals = await computeShiftTotals(shiftId, Number(shift.opening_float), tx);
      const variance = Number((parsed.data.actualClosingCash - totals.expected_closing_cash).toFixed(2));

      const updated = await tx.query(
        `UPDATE shifts SET
          status = 'PENDING_ADMIN_APPROVAL',
          approval_status = 'PENDING_ADMIN_APPROVAL',
          closed_at = NOW(),
          actual_closing_cash = $1,
          expected_closing_cash = $2,
          cash_variance = $3,
          closing_notes = $4,
          cash_sales_total = $5,
          cash_refunds_total = $6,
          cash_movements_net = $7
         WHERE id = $8 RETURNING *`,
        [
          parsed.data.actualClosingCash,
          totals.expected_closing_cash,
          variance,
          parsed.data.closingNotes ?? null,
          totals.cash_sales,
          totals.cash_refunds,
          totals.cash_movements_net,
          shiftId,
        ]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'SHIFT_CLOSED',
          entityType: 'shift',
          entityId: shiftId,
          details: {
            status: 'PENDING_ADMIN_APPROVAL',
            expected_closing_cash: totals.expected_closing_cash,
            actual_closing_cash: parsed.data.actualClosingCash,
            cash_variance: variance,
            cash_sales: totals.cash_sales,
            cash_refunds: totals.cash_refunds,
            cash_movements_net: totals.cash_movements_net,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      if (isHybridLocalEnabled()) {
        const clientEventId = crypto.randomUUID();
        await enqueueSyncOutbox(tx, 'SHIFT', clientEventId, {
          clientEventId,
          action: 'CLOSE',
          shiftId,
          actualClosingCash: parsed.data.actualClosingCash,
          closingNotes: parsed.data.closingNotes ?? undefined,
          closedAt: updated.rows[0].closed_at || new Date().toISOString(),
          actorId: req.user!.id,
        });
      }

      return { status: 200 as const, totals, updated: updated.rows[0] };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({
      shift: {
        ...outcome.totals,
        ...outcome.updated,
        opening_float: Number(outcome.updated.opening_float),
        actual_closing_cash: Number(outcome.updated.actual_closing_cash),
        expected_closing_cash: Number(outcome.updated.expected_closing_cash),
        cash_variance: Number(outcome.updated.cash_variance),
      },
    });
  } catch (err) {
    next(err);
  }
});

shiftsRouter.get('/', async (req, res, next) => {
  try {
    const db = getDb();
    const ownOnly = !canManageShifts(req.user);
    const statusFilter =
      typeof req.query.status === 'string' && req.query.status.trim()
        ? req.query.status.trim().toUpperCase()
        : null;

    const clauses: string[] = [];
    const params: any[] = [];
    if (ownOnly) {
      params.push(req.user!.id);
      clauses.push(`sh.cashier_id = $${params.length}`);
    }
    if (statusFilter) {
      params.push(statusFilter);
      clauses.push(`sh.status = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const shiftsRes = await db.query(
      `SELECT sh.*, u.full_name AS cashier_name, u.username AS cashier_username,
              ru.full_name AS reconciled_by_name,
              au.full_name AS approved_by_name,
              rju.full_name AS rejected_by_name
       FROM shifts sh
       JOIN users u ON u.id = sh.cashier_id
       LEFT JOIN users ru ON ru.id = sh.reconciled_by
       LEFT JOIN users au ON au.id = sh.approved_by
       LEFT JOIN users rju ON rju.id = sh.rejected_by
       ${where}
       ORDER BY sh.opened_at DESC
       LIMIT 100`,
      params
    );

    const enriched: any[] = [];
    for (const sh of shiftsRes.rows) {
      const totals = await computeShiftTotals(sh.id, Number(sh.opening_float), db);
      enriched.push({
        ...totals,
        ...sh,
        opening_float: Number(sh.opening_float),
        actual_closing_cash: sh.actual_closing_cash !== null ? Number(sh.actual_closing_cash) : null,
        expected_closing_cash:
          sh.expected_closing_cash !== null
            ? Number(sh.expected_closing_cash)
            : totals.expected_closing_cash,
        cash_variance: sh.cash_variance !== null ? Number(sh.cash_variance) : null,
        approval_status: sh.approval_status ?? (sh.status === 'RECONCILED' ? 'APPROVED' : sh.status),
      });
    }

    res.json({ shifts: enriched });
  } catch (err) {
    next(err);
  }
});

const approveShiftSchema = z.object({
  explanation: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(500).optional(),
});

shiftsRouter.post('/:id/approve', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid shift ID' });
      return;
    }
    const parsed = approveShiftSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid approval payload' });
      return;
    }

    const shiftId = idCheck.data;
    const explanation = (parsed.data.explanation ?? parsed.data.notes ?? '').trim();

    const outcome = await getDb().transaction(async (tx) => {
      const shiftRes = await tx.query('SELECT * FROM shifts WHERE id = $1 FOR UPDATE', [shiftId]);
      const shift = shiftRes.rows[0];
      if (!shift) {
        return { status: 404 as const, error: 'Shift not found' };
      }
      if (shift.status === 'RECONCILED' || shift.approval_status === 'APPROVED') {
        return { status: 409 as const, error: 'Shift is already approved' };
      }
      if (shift.status === 'REJECTED' || shift.approval_status === 'REJECTED') {
        return { status: 409 as const, error: 'Shift has already been rejected' };
      }
      if (shift.status !== 'PENDING_ADMIN_APPROVAL' && shift.status !== 'CLOSED') {
        return { status: 400 as const, error: 'Only closed shifts pending approval can be approved' };
      }

      const variance = Number(shift.cash_variance ?? 0);
      if (Math.abs(variance) > 0.009 && explanation.length < 3) {
        return {
          status: 400 as const,
          error: 'An explanation (at least 3 characters) is required when approving a shift with a cash shortage or overage',
        };
      }

      const updated = await tx.query(
        `UPDATE shifts SET
          status = 'RECONCILED',
          approval_status = 'APPROVED',
          approved_by = $1,
          approved_at = NOW(),
          approval_notes = $2,
          reconciled_by = $1,
          reconciled_at = NOW(),
          reconciliation_notes = $3
         WHERE id = $4 RETURNING *`,
        [req.user!.id, explanation || null, explanation || 'Approved by Admin', shiftId]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'SHIFT_APPROVED',
          entityType: 'shift',
          entityId: shiftId,
          details: {
            expected_closing_cash: Number(shift.expected_closing_cash ?? 0),
            actual_closing_cash: Number(shift.actual_closing_cash ?? 0),
            cash_variance: variance,
            explanation: explanation || null,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      return { status: 200 as const, shift: updated.rows[0] };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({
      message: 'Shift approved successfully',
      shift: outcome.shift,
    });
  } catch (err) {
    next(err);
  }
});

const rejectShiftSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  explanation: z.string().trim().max(500).optional(),
});

shiftsRouter.post('/:id/reject', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid shift ID' });
      return;
    }
    const parsed = rejectShiftSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid rejection payload' });
      return;
    }

    const shiftId = idCheck.data;
    const reasonText = (parsed.data.reason ?? parsed.data.explanation ?? '').trim();
    if (reasonText.length < 3) {
      res.status(400).json({ error: 'A rejection explanation (at least 3 characters) is required' });
      return;
    }

    const outcome = await getDb().transaction(async (tx) => {
      const shiftRes = await tx.query('SELECT * FROM shifts WHERE id = $1 FOR UPDATE', [shiftId]);
      const shift = shiftRes.rows[0];
      if (!shift) {
        return { status: 404 as const, error: 'Shift not found' };
      }
      if (shift.status === 'RECONCILED' || shift.approval_status === 'APPROVED') {
        return { status: 409 as const, error: 'Approved shifts cannot be rejected' };
      }
      if (shift.status === 'REJECTED' || shift.approval_status === 'REJECTED') {
        return { status: 409 as const, error: 'Shift is already rejected' };
      }
      if (shift.status !== 'PENDING_ADMIN_APPROVAL' && shift.status !== 'CLOSED') {
        return { status: 400 as const, error: 'Only closed shifts pending approval can be rejected' };
      }

      const updated = await tx.query(
        `UPDATE shifts SET
          status = 'REJECTED',
          approval_status = 'REJECTED',
          rejected_by = $1,
          rejected_at = NOW(),
          rejection_reason = $2
         WHERE id = $3 RETURNING *`,
        [req.user!.id, reasonText, shiftId]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'SHIFT_REJECTED',
          entityType: 'shift',
          entityId: shiftId,
          details: {
            reason: reasonText,
            expected_closing_cash: Number(shift.expected_closing_cash ?? 0),
            actual_closing_cash: Number(shift.actual_closing_cash ?? 0),
            cash_variance: Number(shift.cash_variance ?? 0),
          },
          terminalId: req.terminalId,
        },
        tx
      );

      return { status: 200 as const, shift: updated.rows[0] };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({
      message: 'Shift rejected and returned for review',
      shift: outcome.shift,
    });
  } catch (err) {
    next(err);
  }
});

shiftsRouter.post('/:id/reconcile', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    if (!canManageShifts(req.user)) {
      res.status(403).json({ error: 'Not authorized to reconcile shifts' });
      return;
    }
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid shift ID' });
      return;
    }
    const shiftId = idCheck.data;
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim() : null;

    const outcome = await getDb().transaction(async (tx) => {
      const shiftRes = await tx.query('SELECT * FROM shifts WHERE id = $1 FOR UPDATE', [shiftId]);
      const shift = shiftRes.rows[0];
      if (!shift) {
        return { status: 404 as const, error: 'Shift not found' };
      }
      if (shift.status === 'RECONCILED') {
        return { status: 409 as const, error: 'Shift is already reconciled' };
      }
      if (shift.status === 'REJECTED' || shift.approval_status === 'REJECTED') {
        return { status: 409 as const, error: 'Rejected shifts cannot be reconciled' };
      }
      if (shift.status !== 'CLOSED' && shift.status !== 'PENDING_ADMIN_APPROVAL') {
        return { status: 400 as const, error: 'Only CLOSED or PENDING_ADMIN_APPROVAL shifts can be reconciled' };
      }

      const requiresAdminApproval =
        shift.status === 'PENDING_ADMIN_APPROVAL' || shift.approval_status === 'PENDING_ADMIN_APPROVAL';
      if (requiresAdminApproval) {
        if (req.user!.role !== 'ADMIN') {
          return {
            status: 403 as const,
            error: 'Only an Admin can approve or reconcile shifts pending Admin approval',
          };
        }
        const variance = Number(shift.cash_variance ?? 0);
        if (Math.abs(variance) > 0.009 && (!notes || notes.length < 3)) {
          return {
            status: 400 as const,
            error:
              'An explanation (at least 3 characters) is required when approving a shift with a cash shortage or overage',
          };
        }
      }

      await tx.query(
        `UPDATE shifts SET
          status = 'RECONCILED',
          approval_status = COALESCE(NULLIF(approval_status, 'PENDING_ADMIN_APPROVAL'), 'APPROVED'),
          approved_by = COALESCE(approved_by, $1),
          approved_at = COALESCE(approved_at, NOW()),
          approval_notes = COALESCE(approval_notes, $2),
          reconciled_by = $1,
          reconciled_at = NOW(),
          reconciliation_notes = $2
         WHERE id = $3`,
        [req.user!.id, notes, shiftId]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'SHIFT_RECONCILED',
          entityType: 'shift',
          entityId: shiftId,
          details: { notes },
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

    res.json({ message: 'Shift reconciled successfully' });
  } catch (err) {
    next(err);
  }
});
