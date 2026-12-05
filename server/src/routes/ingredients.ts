import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordIngredientMovement } from '../services/inventoryService.js';
import { inferConversionFactor, round6 } from '../utils/units.js';
import { recordAudit } from '../utils/audit.js';
import { parseUuid } from '../utils/validation.js';

export const ingredientsRouter = Router();

ingredientsRouter.use(requireAuth);

function canManageInventory(user: Express.Request['user']) {
  return Boolean(user && (user.role === 'ADMIN' || user.can_manage_inventory));
}

ingredientsRouter.get('/', async (req, res, next) => {
  try {
    const canViewFinancialCost = req.user!.role === 'ADMIN' || req.user!.role === 'MANAGER';
    const result = await getDb().query(
      `SELECT i.*, s.name AS supplier_name
       FROM ingredients i
       LEFT JOIN suppliers s ON s.id = i.supplier_id
       ORDER BY i.name ASC`
    );

    const ingredients = result.rows.map((row) => {
      const purchaseCost = Number(row.purchase_cost);
      const conversionFactor = Number(row.conversion_factor || 1);
      const currentStock = Number(row.current_stock);
      const reorderLevel = Number(row.reorder_level);
      const base = {
        ...row,
        pack_size: Number(row.pack_size),
        conversion_factor: conversionFactor,
        current_stock: currentStock,
        reorder_level: reorderLevel,
        is_low_stock: currentStock <= reorderLevel,
      };
      if (!canViewFinancialCost) {
        const { purchase_cost: _pc, ...withoutCost } = base;
        return withoutCost;
      }
      return {
        ...base,
        purchase_cost: purchaseCost,
        cost_per_consumption_unit: round6(purchaseCost / conversionFactor),
      };
    });

    res.json({ ingredients });
  } catch (err) {
    next(err);
  }
});

const createIngredientSchema = z.object({
  sku: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  category: z.string().trim().min(1).max(64).default('General'),
  supplier_id: z.string().uuid().nullable().optional(),
  purchase_unit: z.string().trim().min(1).max(32),
  consumption_unit: z.string().trim().min(1).max(32),
  pack_size: z.number().positive().default(1),
  conversion_factor: z.number().positive().optional(),
  purchase_cost: z.number().min(0).default(0),
  current_stock: z.number().min(0).default(0),
  reorder_level: z.number().min(0).default(0),
  expiry_date: z.string().nullable().optional(),
});

ingredientsRouter.post('/', async (req, res, next) => {
  try {
    if (!canManageInventory(req.user)) {
      res.status(403).json({ error: 'Not authorized to manage ingredients' });
      return;
    }

    const parsed = createIngredientSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid ingredient payload', details: parsed.error.flatten() });
      return;
    }

    const d = parsed.data;
    const factor = d.conversion_factor ?? inferConversionFactor(d.purchase_unit, d.consumption_unit);

    const created = await getDb().transaction(async (tx) => {
      const insertRes = await tx.query(
        `INSERT INTO ingredients (
          sku, name, description, category, supplier_id,
          purchase_unit, consumption_unit, pack_size, conversion_factor,
          purchase_cost, current_stock, reorder_level, expiry_date
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        RETURNING *`,
        [
          d.sku,
          d.name,
          d.description ?? null,
          d.category,
          d.supplier_id ?? null,
          d.purchase_unit,
          d.consumption_unit,
          d.pack_size,
          factor,
          d.purchase_cost,
          d.current_stock,
          d.reorder_level,
          d.expiry_date || null,
        ]
      );
      const row = insertRes.rows[0];

      if (d.current_stock > 0) {
        await tx.query(
          `INSERT INTO ingredient_stock_movements (
            ingredient_id, movement_type, quantity_delta, unit_cost_snapshot, balance_after, reason, actor_id, terminal_id
          ) VALUES ($1, 'MANUAL_ADJUSTMENT', $2, $3, $4, 'Initial stock on creation', $5, $6)`,
          [
            row.id,
            d.current_stock,
            round6(d.purchase_cost / factor),
            d.current_stock,
            req.user!.id,
            req.terminalId ?? null,
          ]
        );
      }

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'INGREDIENT_CREATED',
          entityType: 'ingredient',
          entityId: row.id,
          details: { sku: row.sku, name: row.name },
          terminalId: req.terminalId,
        },
        tx
      );

      return row;
    });

    res.status(201).json({ ingredient: created });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Ingredient SKU or name already exists' });
      return;
    }
    next(err);
  }
});

const updateIngredientSchema = z.object({
  sku: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  category: z.string().trim().min(1).max(64).optional(),
  supplier_id: z.string().uuid().nullable().optional(),
  purchase_unit: z.string().trim().min(1).max(32).optional(),
  consumption_unit: z.string().trim().min(1).max(32).optional(),
  pack_size: z.number().positive().optional(),
  conversion_factor: z.number().positive().optional(),
  purchase_cost: z.number().min(0).optional(),
  reorder_level: z.number().min(0).optional(),
  expiry_date: z.string().nullable().optional(),
  is_active: z.boolean().optional(),
});

ingredientsRouter.patch('/:id', async (req, res, next) => {
  try {
    if (!canManageInventory(req.user)) {
      res.status(403).json({ error: 'Not authorized to update ingredients' });
      return;
    }

    const parsed = updateIngredientSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid ingredient update', details: parsed.error.flatten() });
      return;
    }

    const id = parseUuid(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid ingredient ID' });
      return;
    }
    const existingRes = await getDb().query('SELECT * FROM ingredients WHERE id = $1', [id]);
    const existing = existingRes.rows[0];
    if (!existing) {
      res.status(404).json({ error: 'Ingredient not found' });
      return;
    }

    const d = parsed.data;
    const updatedRes = await getDb().query(
      `UPDATE ingredients SET
        sku = $1, name = $2, description = $3, category = $4, supplier_id = $5,
        purchase_unit = $6, consumption_unit = $7, pack_size = $8, conversion_factor = $9,
        purchase_cost = $10, reorder_level = $11, expiry_date = $12, is_active = $13, updated_at = NOW()
       WHERE id = $14 RETURNING *`,
      [
        d.sku ?? existing.sku,
        d.name ?? existing.name,
        d.description === undefined ? existing.description : d.description,
        d.category ?? existing.category,
        d.supplier_id === undefined ? existing.supplier_id : d.supplier_id,
        d.purchase_unit ?? existing.purchase_unit,
        d.consumption_unit ?? existing.consumption_unit,
        d.pack_size ?? existing.pack_size,
        d.conversion_factor ?? existing.conversion_factor,
        d.purchase_cost ?? existing.purchase_cost,
        d.reorder_level ?? existing.reorder_level,
        d.expiry_date === undefined ? existing.expiry_date : d.expiry_date || null,
        d.is_active ?? existing.is_active,
        id,
      ]
    );

    await recordAudit({
      actorId: req.user!.id,
      action: 'INGREDIENT_UPDATED',
      entityType: 'ingredient',
      entityId: id,
      details: d,
      terminalId: req.terminalId,
    });

    res.json({ ingredient: updatedRes.rows[0] });
  } catch (err) {
    next(err);
  }
});

const wastageSchema = z.object({
  wastageType: z.enum(['WASTAGE_EXPIRED', 'WASTAGE_SPOILED', 'WASTAGE_PREP', 'WASTAGE_DAMAGED']),
  quantity: z.number().positive(),
  reason: z.string().trim().min(3).max(300),
});

ingredientsRouter.post('/:id/wastage', async (req, res, next) => {
  try {
    if (!canManageInventory(req.user)) {
      res.status(403).json({ error: 'Not authorized to record wastage' });
      return;
    }

    const parsed = wastageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Wastage type, positive quantity, and reason are required' });
      return;
    }

    const id = parseUuid(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid ingredient ID' });
      return;
    }
    const result = await getDb().transaction(async (tx) => {
      const mov = await recordIngredientMovement(
        {
          ingredientId: id,
          movementType: parsed.data.wastageType,
          quantityDelta: -parsed.data.quantity,
          reason: parsed.data.reason,
          actorId: req.user!.id,
          terminalId: req.terminalId ?? null,
        },
        tx
      );
      await recordAudit(
        {
          actorId: req.user!.id,
          action: parsed.data.wastageType,
          entityType: 'ingredient',
          entityId: id,
          details: { quantity: parsed.data.quantity, reason: parsed.data.reason, balanceAfter: mov.balanceAfter },
          terminalId: req.terminalId,
        },
        tx
      );
      return mov;
    });

    res.json({ message: 'Wastage recorded', balanceAfter: result.balanceAfter });
  } catch (err) {
    next(err);
  }
});

const adjustSchema = z.object({
  newStockQuantity: z.number().min(0),
  movementType: z.enum(['STOCK_COUNT_ADJUSTMENT', 'MANUAL_ADJUSTMENT']).default('STOCK_COUNT_ADJUSTMENT'),
  reason: z.string().trim().min(3).max(300),
});

ingredientsRouter.post('/:id/adjust', async (req, res, next) => {
  try {
    if (!canManageInventory(req.user)) {
      res.status(403).json({ error: 'Not authorized to adjust stock' });
      return;
    }

    const parsed = adjustSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid new stock quantity and reason are required' });
      return;
    }

    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid ingredient ID' });
      return;
    }
    const id = idCheck.data;
    const result = await getDb().transaction(async (tx) => {
      const ingRes = await tx.query<{ current_stock: string }>(
        'SELECT current_stock FROM ingredients WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (!ingRes.rows[0]) {
        return null;
      }
      const delta = parsed.data.newStockQuantity - Number(ingRes.rows[0].current_stock);
      const mov = await recordIngredientMovement(
        {
          ingredientId: id,
          movementType: parsed.data.movementType,
          quantityDelta: delta,
          reason: parsed.data.reason,
          actorId: req.user!.id,
          terminalId: req.terminalId ?? null,
        },
        tx
      );
      await recordAudit(
        {
          actorId: req.user!.id,
          action: parsed.data.movementType,
          entityType: 'ingredient',
          entityId: id,
          details: { delta, newStock: mov.balanceAfter, reason: parsed.data.reason },
          terminalId: req.terminalId,
        },
        tx
      );
      return mov;
    });

    if (!result) {
      res.status(404).json({ error: 'Ingredient not found' });
      return;
    }

    res.json({ message: 'Stock adjusted', balanceAfter: result.balanceAfter });
  } catch (err) {
    next(err);
  }
});

ingredientsRouter.get('/movements', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const rawIngredientId = typeof req.query.ingredientId === 'string' && req.query.ingredientId ? req.query.ingredientId : null;
    const ingredientId = rawIngredientId ? parseUuid(rawIngredientId) : null;
    if (rawIngredientId && !ingredientId) {
      res.status(400).json({ error: 'Invalid ingredientId' });
      return;
    }
    const params: any[] = [];
    const where = ingredientId ? (params.push(ingredientId), 'WHERE m.ingredient_id = $1') : '';
    const result = await getDb().query(
      `SELECT m.*, i.name AS ingredient_name, i.sku, i.consumption_unit, u.full_name AS actor_name
       FROM ingredient_stock_movements m
       JOIN ingredients i ON i.id = m.ingredient_id
       LEFT JOIN users u ON u.id = m.actor_id
       ${where}
       ORDER BY m.created_at DESC
       LIMIT 300`,
      params
    );

    res.json({
      movements: result.rows.map((r) => ({
        ...r,
        quantity_delta: Number(r.quantity_delta),
        unit_cost_snapshot: Number(r.unit_cost_snapshot),
        balance_after: Number(r.balance_after),
      })),
    });
  } catch (err) {
    next(err);
  }
});
