import { Router } from 'express';
import { z } from 'zod';
import { getDb, isSqliteDb } from '../db/pool.js';
import { periodExpr } from '../db/sqlDialect.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../utils/audit.js';
import { enqueueSyncOutbox, isHybridLocalEnabled } from '../services/hybridSyncService.js';
import crypto from 'node:crypto';
import { parseDateQueryParam } from '../utils/validation.js';

export const expendituresRouter = Router();

expendituresRouter.use(requireAuth);

const createExpenditureSchema = z.object({
  purchasedByName: z.string().trim().min(2).max(120),
  description: z.string().trim().min(2).max(240),
  category: z.string().trim().min(2).max(64),
  quantity: z.number().finite().positive().max(100000),
  unitOfMeasure: z.string().trim().min(1).max(32),
  unitCost: z.number().finite().min(0).max(10000000),
  receiptReference: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(500).optional(),
  clientExpenseId: z.string().uuid().optional(),
});

expendituresRouter.get('/', async (req, res, next) => {
  try {
    const isCashier = req.user!.role === 'CASHIER';
    const statusParam = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
    const categoryParam = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const purchasedByParam = typeof req.query.purchasedBy === 'string' ? req.query.purchasedBy.trim() : '';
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
    const fromParam = fromCheck.value;
    const toParam = toCheck.value;

    const conditions: string[] = [];
    const params: any[] = [];

    if (isCashier) {
      params.push(req.user!.id);
      conditions.push(`de.submitted_by = $${params.length}`);
    }
    if (statusParam === 'PENDING_APPROVAL' || statusParam === 'APPROVED' || statusParam === 'REJECTED') {
      params.push(statusParam);
      conditions.push(`de.status = $${params.length}`);
    }
    if (categoryParam) {
      params.push(categoryParam);
      conditions.push(`LOWER(de.category) = LOWER($${params.length})`);
    }
    if (purchasedByParam) {
      params.push(`%${purchasedByParam}%`);
      conditions.push(`de.purchased_by_name ILIKE $${params.length}`);
    }
    if (fromParam) {
      params.push(fromParam);
      conditions.push(`de.submitted_at >= $${params.length}::timestamptz`);
    }
    if (toParam) {
      params.push(toParam);
      conditions.push(`de.submitted_at <= $${params.length}::timestamptz`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await getDb().query(
      `SELECT de.*, su.full_name AS submitted_by_name, ru.full_name AS reviewed_by_name
       FROM daily_expenditures de
       JOIN users su ON su.id = de.submitted_by
       LEFT JOIN users ru ON ru.id = de.reviewed_by
       ${where}
       ORDER BY de.submitted_at DESC
       LIMIT 300`,
      params
    );

    res.json({
      expenditures: result.rows.map((r) => ({
        ...r,
        quantity: Number(r.quantity),
        unit_cost: Number(r.unit_cost),
        total_cost: Number(r.total_cost),
      })),
    });
  } catch (err) {
    next(err);
  }
});

expendituresRouter.post('/', async (req, res, next) => {
  try {
    const parsed = createExpenditureSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid expenditure payload', details: parsed.error.flatten() });
      return;
    }

    const d = parsed.data;
    const totalCost = Number((d.quantity * d.unitCost).toFixed(2));

    const outcome = await getDb().transaction(async (tx) => {
      if (d.clientExpenseId) {
        const dup = await tx.query('SELECT id FROM daily_expenditures WHERE client_expense_id = $1', [
          d.clientExpenseId,
        ]);
        if (dup.rows.length > 0) {
          return { status: 409, error: 'Duplicate expenditure submission ignored' };
        }
      }

      const ins = await tx.query(
        `INSERT INTO daily_expenditures (
          client_expense_id, purchased_by_name, description, category,
          quantity, unit_of_measure, unit_cost, total_cost,
          receipt_reference, notes, status, submitted_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING_APPROVAL', $11)
        RETURNING *`,
        [
          d.clientExpenseId ?? null,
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
        ]
      );
      const row = ins.rows[0];

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'EXPENDITURE_SUBMITTED',
          entityType: 'daily_expenditure',
          entityId: row.id,
          details: {
            purchased_by_name: d.purchasedByName,
            description: d.description,
            category: d.category,
            total_cost: totalCost,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      if (isHybridLocalEnabled()) {
        const clientExpenseId = d.clientExpenseId || crypto.randomUUID();
        await enqueueSyncOutbox(tx, 'EXPENDITURE', clientExpenseId, {
          clientExpenseId,
          purchasedByName: d.purchasedByName,
          description: d.description,
          category: d.category,
          quantity: d.quantity,
          unitOfMeasure: d.unitOfMeasure,
          unitCost: d.unitCost,
          receiptReference: d.receiptReference ?? undefined,
          notes: d.notes ?? undefined,
          expenseDate: new Date().toISOString(),
          actorId: req.user!.id,
        });
      }

      return { status: 201, expenditure: row };
    });

    if (outcome.status !== 201) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    const e = outcome.expenditure;
    res.status(201).json({
      expenditure: {
        ...e,
        quantity: Number(e.quantity),
        unit_cost: Number(e.unit_cost),
        total_cost: Number(e.total_cost),
      },
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Duplicate expenditure submission ignored' });
      return;
    }
    next(err);
  }
});

const reviewSchema = z.object({
  note: z.string().trim().max(300).optional(),
});

async function handleReview(
  idParam: string,
  targetStatus: 'APPROVED' | 'REJECTED',
  reviewerId: string,
  note: string | undefined,
  terminalId?: string
) {
  const idCheck = z.string().uuid().safeParse(idParam);
  if (!idCheck.success) return { status: 400, error: 'Invalid expenditure ID' };

  return getDb().transaction(async (tx) => {
    const res = await tx.query('SELECT * FROM daily_expenditures WHERE id = $1 FOR UPDATE', [idCheck.data]);
    const exp = res.rows[0];
    if (!exp) return { status: 404, error: 'Expenditure record not found' };
    if (exp.status !== 'PENDING_APPROVAL') {
      return { status: 400, error: `Expenditure has already been ${exp.status}` };
    }

    const upd = await tx.query(
      `UPDATE daily_expenditures SET
        status = $1,
        reviewed_by = $2,
        reviewed_at = NOW(),
        review_note = $3
       WHERE id = $4
       RETURNING *`,
      [targetStatus, reviewerId, note ?? null, exp.id]
    );

    await recordAudit(
      {
        actorId: reviewerId,
        action: targetStatus === 'APPROVED' ? 'EXPENDITURE_APPROVED' : 'EXPENDITURE_REJECTED',
        entityType: 'daily_expenditure',
        entityId: exp.id,
        details: {
          description: exp.description,
          category: exp.category,
          total_cost: Number(exp.total_cost),
          note: note ?? null,
        },
        terminalId,
      },
      tx
    );

    return { status: 200, expenditure: upd.rows[0] };
  });
}

expendituresRouter.post('/:id/approve', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = reviewSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid review note' });
      return;
    }
    const outcome = await handleReview(
      String(req.params.id),
      'APPROVED',
      req.user!.id,
      parsed.data.note,
      req.terminalId
    );
    if (outcome.status !== 200 || !('expenditure' in outcome)) {
      res.status(outcome.status).json({ error: 'error' in outcome ? outcome.error : 'Review failed' });
      return;
    }
    const e = outcome.expenditure;
    res.json({
      expenditure: {
        ...e,
        quantity: Number(e.quantity),
        unit_cost: Number(e.unit_cost),
        total_cost: Number(e.total_cost),
      },
    });
  } catch (err) {
    next(err);
  }
});

expendituresRouter.post('/:id/reject', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = reviewSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid review note' });
      return;
    }
    const outcome = await handleReview(
      String(req.params.id),
      'REJECTED',
      req.user!.id,
      parsed.data.note,
      req.terminalId
    );
    if (outcome.status !== 200 || !('expenditure' in outcome)) {
      res.status(outcome.status).json({ error: 'error' in outcome ? outcome.error : 'Review failed' });
      return;
    }
    const e = outcome.expenditure;
    res.json({
      expenditure: {
        ...e,
        quantity: Number(e.quantity),
        unit_cost: Number(e.unit_cost),
        total_cost: Number(e.total_cost),
      },
    });
  } catch (err) {
    next(err);
  }
});

expendituresRouter.get('/reports', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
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
    const from = fromCheck.value;
    const to = toCheck.value;
    const params: any[] = [];
    const dateConds: string[] = [];
    if (from) {
      params.push(from);
      dateConds.push(`submitted_at >= $${params.length}::timestamptz`);
    }
    if (to) {
      params.push(to);
      dateConds.push(`submitted_at <= $${params.length}::timestamptz`);
    }
    const dateFilter = dateConds.length > 0 ? `AND ${dateConds.join(' AND ')}` : '';
    const db = getDb();

    const [totalsRes, dailyRes, weeklyRes, monthlyRes, categoryRes, personRes] = await Promise.all([
      db.query(
        `SELECT
           COALESCE(SUM(total_cost) FILTER (WHERE status = 'APPROVED'), 0)::float AS approved_total,
           COUNT(*) FILTER (WHERE status = 'APPROVED')::int AS approved_count,
           COALESCE(SUM(total_cost) FILTER (WHERE status = 'PENDING_APPROVAL'), 0)::float AS pending_total,
           COUNT(*) FILTER (WHERE status = 'PENDING_APPROVAL')::int AS pending_count,
           COALESCE(SUM(total_cost) FILTER (WHERE status = 'REJECTED'), 0)::float AS rejected_total,
           COUNT(*) FILTER (WHERE status = 'REJECTED')::int AS rejected_count
         FROM daily_expenditures
         WHERE 1=1 ${dateFilter}`,
        params
      ),
      db.query(
        `SELECT ${periodExpr('submitted_at', 'day', isSqliteDb(db))} AS period,
                COUNT(*)::int AS count,
                COALESCE(SUM(total_cost), 0)::float AS total
         FROM daily_expenditures
         WHERE status = 'APPROVED' ${dateFilter}
         GROUP BY 1 ORDER BY 1 DESC LIMIT 30`,
        params
      ),
      db.query(
        `SELECT ${periodExpr('submitted_at', 'week', isSqliteDb(db))} AS period,
                COUNT(*)::int AS count,
                COALESCE(SUM(total_cost), 0)::float AS total
         FROM daily_expenditures
         WHERE status = 'APPROVED' ${dateFilter}
         GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
        params
      ),
      db.query(
        `SELECT ${periodExpr('submitted_at', 'month', isSqliteDb(db))} AS period,
                COUNT(*)::int AS count,
                COALESCE(SUM(total_cost), 0)::float AS total
         FROM daily_expenditures
         WHERE status = 'APPROVED' ${dateFilter}
         GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
        params
      ),
      db.query(
        `SELECT category, COUNT(*)::int AS count, COALESCE(SUM(total_cost), 0)::float AS total
         FROM daily_expenditures
         WHERE status = 'APPROVED' ${dateFilter}
         GROUP BY category ORDER BY total DESC`,
        params
      ),
      db.query(
        `SELECT purchased_by_name, COUNT(*)::int AS count, COALESCE(SUM(total_cost), 0)::float AS total
         FROM daily_expenditures
         WHERE status = 'APPROVED' ${dateFilter}
         GROUP BY purchased_by_name ORDER BY total DESC`,
        params
      ),
    ]);

    res.json({
      totals: totalsRes.rows[0],
      dailyExpenditure: dailyRes.rows,
      weeklyExpenditure: weeklyRes.rows,
      monthlyExpenditure: monthlyRes.rows,
      categoryBreakdown: categoryRes.rows,
      byPerson: personRes.rows,
    });
  } catch (err) {
    next(err);
  }
});
