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
  const [payRes, movRes] = await Promise.all([
    db.query<{ method: string; total: string }>(
      `SELECT p.method, COALESCE(SUM(p.amount), 0) AS total
       FROM payments p
       JOIN sales s ON s.id = p.sale_id
       WHERE s.shift_id = $1 AND p.status = 'PAID' AND s.status != 'REFUNDED'
       GROUP BY p.method`,
      [shiftId]
    ),
    db.query<{ type: string; total: string }>(
      `SELECT type, COALESCE(SUM(amount), 0) AS total
       FROM shift_cash_movements
       WHERE shift_id = $1
       GROUP BY type`,
      [shiftId]
    ),
  ]);

  let cashSales = 0;
  let mpesaSales = 0;
  let cardSales = 0;
  for (const row of payRes.rows) {
    if (row.method === 'CASH') cashSales = Number(row.total);
    if (row.method === 'MPESA') mpesaSales = Number(row.total);
    if (row.method === 'CARD') cardSales = Number(row.total);
  }

  let payouts = 0;
  let withdrawals = 0;
  let floatTopups = 0;
  for (const row of movRes.rows) {
    if (row.type === 'PAYOUT') payouts = Number(row.total);
    if (row.type === 'WITHDRAWAL') withdrawals = Number(row.total);
    if (row.type === 'FLOAT_TOPUP') floatTopups = Number(row.total);
  }

  const expectedClosingCash = Number(
    (openingFloat + cashSales + floatTopups - payouts - withdrawals).toFixed(2)
  );

  return {
    cash_sales: cashSales,
    mpesa_sales: mpesaSales,
    card_sales: cardSales,
    other_payments_total: Number((mpesaSales + cardSales).toFixed(2)),
    payouts,
    withdrawals,
    float_topups: floatTopups,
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
          status = 'CLOSED',
          closed_at = NOW(),
          actual_closing_cash = $1,
          expected_closing_cash = $2,
          cash_variance = $3,
          closing_notes = $4
         WHERE id = $5 RETURNING *`,
        [
          parsed.data.actualClosingCash,
          totals.expected_closing_cash,
          variance,
          parsed.data.closingNotes ?? null,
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
            expected_closing_cash: totals.expected_closing_cash,
            actual_closing_cash: parsed.data.actualClosingCash,
            cash_variance: variance,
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
    const where = ownOnly ? 'WHERE sh.cashier_id = $1' : '';
    const params = ownOnly ? [req.user!.id] : [];

    const shiftsRes = await db.query(
      `SELECT sh.*, u.full_name AS cashier_name, u.username AS cashier_username,
              ru.full_name AS reconciled_by_name
       FROM shifts sh
       JOIN users u ON u.id = sh.cashier_id
       LEFT JOIN users ru ON ru.id = sh.reconciled_by
       ${where}
       ORDER BY sh.opened_at DESC
       LIMIT 100`,
      params
    );

    const enriched = await Promise.all(
      shiftsRes.rows.map(async (sh) => {
        const totals = await computeShiftTotals(sh.id, Number(sh.opening_float), db);
        return {
          ...totals,
          ...sh,
          opening_float: Number(sh.opening_float),
          actual_closing_cash: sh.actual_closing_cash !== null ? Number(sh.actual_closing_cash) : null,
          expected_closing_cash:
            sh.expected_closing_cash !== null
              ? Number(sh.expected_closing_cash)
              : totals.expected_closing_cash,
          cash_variance: sh.cash_variance !== null ? Number(sh.cash_variance) : null,
        };
      })
    );

    res.json({ shifts: enriched });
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
      if (shift.status !== 'CLOSED') {
        return { status: 400 as const, error: 'Only CLOSED shifts can be reconciled' };
      }

      await tx.query(
        `UPDATE shifts SET status = 'RECONCILED', reconciled_by = $1, reconciled_at = NOW(), reconciliation_notes = $2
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
