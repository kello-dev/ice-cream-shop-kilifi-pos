import { Router } from 'express';
import { z } from 'zod';
import { DbExecutor, getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { convertToConsumptionUnit, round4, round6 } from '../utils/units.js';
import { recordAudit } from '../utils/audit.js';

export const recipesRouter = Router();

recipesRouter.use(requireAuth);
recipesRouter.use(requireRole('ADMIN', 'MANAGER'));

function canManageRecipes(user: Express.Request['user']) {
  return Boolean(user && (user.role === 'ADMIN' || user.can_manage_recipes));
}

const recipeIngredientSchema = z.object({
  ingredientId: z.string().uuid(),
  quantity: z.number().positive(),
  unit: z.string().trim().min(1).max(32),
});

const createOrUpdateRecipeSchema = z.object({
  name: z.string().trim().min(1).max(140),
  productId: z.string().uuid().nullable().optional(),
  servingsYield: z.number().positive().default(1),
  instructions: z.string().trim().max(4000).nullable().optional(),
  ingredients: z.array(recipeIngredientSchema).min(1),
});

async function createRecipeVersion(
  recipeId: string,
  versionNumber: number,
  data: z.infer<typeof createOrUpdateRecipeSchema>,
  actorId: string,
  tx: DbExecutor
) {
  let totalRecipeCost = 0;
  const resolvedRows: Array<{
    ingredientId: string;
    quantity: number;
    unit: string;
    unitCostSnapshot: number;
    lineCost: number;
  }> = [];

  for (const item of data.ingredients) {
    const ingRes = await tx.query<{
      id: string;
      purchase_cost: string;
      conversion_factor: string;
      purchase_unit: string;
      consumption_unit: string;
    }>(
      'SELECT id, purchase_cost, conversion_factor, purchase_unit, consumption_unit FROM ingredients WHERE id = $1',
      [item.ingredientId]
    );
    const ing = ingRes.rows[0];
    if (!ing) {
      throw new Error(`Ingredient not found: ${item.ingredientId}`);
    }

    const conversionFactor = Number(ing.conversion_factor || 1);
    const costPerConsumptionUnit = round6(Number(ing.purchase_cost) / conversionFactor);
    const qtyInConsumptionUnit = convertToConsumptionUnit(
      item.quantity,
      item.unit,
      ing.consumption_unit,
      ing.purchase_unit,
      conversionFactor
    );
    const lineCost = round4(qtyInConsumptionUnit * costPerConsumptionUnit);
    totalRecipeCost = round4(totalRecipeCost + lineCost);

    resolvedRows.push({
      ingredientId: item.ingredientId,
      quantity: round4(item.quantity),
      unit: item.unit,
      unitCostSnapshot: costPerConsumptionUnit,
      lineCost,
    });
  }

  const costPerServing = round4(totalRecipeCost / data.servingsYield);

  const verRes = await tx.query<{ id: string }>(
    `INSERT INTO recipe_versions (
      recipe_id, version_number, servings_yield, instructions, total_recipe_cost, cost_per_serving, created_by
    ) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      recipeId,
      versionNumber,
      data.servingsYield,
      data.instructions ?? null,
      totalRecipeCost,
      costPerServing,
      actorId,
    ]
  );
  const versionId = verRes.rows[0].id;

  for (const row of resolvedRows) {
    await tx.query(
      `INSERT INTO recipe_version_ingredients (
        recipe_version_id, ingredient_id, quantity, unit, unit_cost_snapshot, line_cost
      ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [versionId, row.ingredientId, row.quantity, row.unit, row.unitCostSnapshot, row.lineCost]
    );
  }

  await tx.query(
    'UPDATE recipes SET active_version_id = $1, updated_at = NOW() WHERE id = $2',
    [versionId, recipeId]
  );

  return { versionId, versionNumber, totalRecipeCost, costPerServing };
}

recipesRouter.get('/', async (_req, res, next) => {
  try {
    const recipesRes = await getDb().query(
      `SELECT r.*, p.name AS product_name, p.base_price AS selling_price,
              rv.version_number, rv.servings_yield, rv.instructions,
              rv.total_recipe_cost, rv.cost_per_serving, rv.created_at AS version_created_at
       FROM recipes r
       LEFT JOIN products p ON p.id = r.product_id
       LEFT JOIN recipe_versions rv ON rv.id = r.active_version_id
       ORDER BY r.updated_at DESC`
    );

    const versionIds = recipesRes.rows.map((r) => r.active_version_id).filter(Boolean);
    const ingMap: Record<string, any[]> = {};
    if (versionIds.length > 0) {
      const rviRes = await getDb().query(
        `SELECT rvi.*, i.name AS ingredient_name, i.sku, i.consumption_unit
         FROM recipe_version_ingredients rvi
         JOIN ingredients i ON i.id = rvi.ingredient_id
         WHERE rvi.recipe_version_id = ANY($1::uuid[])`,
        [versionIds]
      );
      for (const row of rviRes.rows) {
        if (!ingMap[row.recipe_version_id]) ingMap[row.recipe_version_id] = [];
        ingMap[row.recipe_version_id].push({
          ...row,
          quantity: Number(row.quantity),
          unit_cost_snapshot: Number(row.unit_cost_snapshot),
          line_cost: Number(row.line_cost),
        });
      }
    }

    const recipes = recipesRes.rows.map((r) => {
      const sellingPrice = r.selling_price !== null ? Number(r.selling_price) : null;
      const costPerServing = r.cost_per_serving !== null ? Number(r.cost_per_serving) : 0;
      const grossProfit = sellingPrice !== null ? round4(sellingPrice - costPerServing) : null;
      const grossMarginPct =
        sellingPrice && sellingPrice > 0
          ? Number((((sellingPrice - costPerServing) / sellingPrice) * 100).toFixed(2))
          : null;

      return {
        ...r,
        servings_yield: Number(r.servings_yield || 1),
        total_recipe_cost: Number(r.total_recipe_cost || 0),
        cost_per_serving: costPerServing,
        selling_price: sellingPrice,
        estimated_gross_profit: grossProfit,
        estimated_gross_margin_pct: grossMarginPct,
        ingredients: ingMap[r.active_version_id] || [],
      };
    });

    res.json({ recipes });
  } catch (err) {
    next(err);
  }
});

recipesRouter.get('/:id/versions', async (req, res, next) => {
  try {
    const recipeIdCheck = z.string().uuid().safeParse(req.params.id);
    if (!recipeIdCheck.success) {
      res.status(400).json({ error: 'Invalid recipe ID' });
      return;
    }
    const recipeId = recipeIdCheck.data;
    const versionsRes = await getDb().query(
      `SELECT rv.*, u.full_name AS created_by_name
       FROM recipe_versions rv
       LEFT JOIN users u ON u.id = rv.created_by
       WHERE rv.recipe_id = $1
       ORDER BY rv.version_number DESC`,
      [recipeId]
    );

    const versionIds = versionsRes.rows.map((v) => v.id);
    const ingMap: Record<string, any[]> = {};
    if (versionIds.length > 0) {
      const rviRes = await getDb().query(
        `SELECT rvi.*, i.name AS ingredient_name, i.sku
         FROM recipe_version_ingredients rvi
         JOIN ingredients i ON i.id = rvi.ingredient_id
         WHERE rvi.recipe_version_id = ANY($1::uuid[])`,
        [versionIds]
      );
      for (const row of rviRes.rows) {
        if (!ingMap[row.recipe_version_id]) ingMap[row.recipe_version_id] = [];
        ingMap[row.recipe_version_id].push({
          ...row,
          quantity: Number(row.quantity),
          unit_cost_snapshot: Number(row.unit_cost_snapshot),
          line_cost: Number(row.line_cost),
        });
      }
    }

    res.json({
      versions: versionsRes.rows.map((v) => ({
        ...v,
        servings_yield: Number(v.servings_yield),
        total_recipe_cost: Number(v.total_recipe_cost),
        cost_per_serving: Number(v.cost_per_serving),
        ingredients: ingMap[v.id] || [],
      })),
    });
  } catch (err) {
    next(err);
  }
});

recipesRouter.post('/', async (req, res, next) => {
  try {
    if (!canManageRecipes(req.user)) {
      res.status(403).json({ error: 'Not authorized to create recipes' });
      return;
    }

    const parsed = createOrUpdateRecipeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid recipe payload', details: parsed.error.flatten() });
      return;
    }

    const created = await getDb().transaction(async (tx) => {
      const rRes = await tx.query<{ id: string }>(
        `INSERT INTO recipes (name, product_id, is_active, created_by)
         VALUES ($1, $2, TRUE, $3) RETURNING id`,
        [parsed.data.name, parsed.data.productId ?? null, req.user!.id]
      );
      const recipeId = rRes.rows[0].id;
      const version = await createRecipeVersion(recipeId, 1, parsed.data, req.user!.id, tx);

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'RECIPE_CREATED',
          entityType: 'recipe',
          entityId: recipeId,
          details: { name: parsed.data.name, version: 1, costPerServing: version.costPerServing },
          terminalId: req.terminalId,
        },
        tx
      );

      return { recipeId, ...version };
    });

    res.status(201).json(created);
  } catch (err: any) {
    if (err?.message?.startsWith('Cannot convert unit')) {
      res.status(400).json({ error: err.message });
      return;
    }
    next(err);
  }
});

recipesRouter.put('/:id', async (req, res, next) => {
  try {
    if (!canManageRecipes(req.user)) {
      res.status(403).json({ error: 'Not authorized to edit recipes' });
      return;
    }

    const parsed = createOrUpdateRecipeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid recipe payload', details: parsed.error.flatten() });
      return;
    }

    const recipeIdCheck = z.string().uuid().safeParse(req.params.id);
    if (!recipeIdCheck.success) {
      res.status(400).json({ error: 'Invalid recipe ID' });
      return;
    }
    const recipeId = recipeIdCheck.data;
    const updated = await getDb().transaction(async (tx) => {
      const existingRes = await tx.query<{ id: string }>('SELECT id FROM recipes WHERE id = $1', [recipeId]);
      if (!existingRes.rows[0]) {
        return null;
      }

      await tx.query(
        'UPDATE recipes SET name = $1, product_id = $2, updated_at = NOW() WHERE id = $3',
        [parsed.data.name, parsed.data.productId ?? null, recipeId]
      );

      const maxVerRes = await tx.query<{ max_ver: number }>(
        'SELECT COALESCE(MAX(version_number), 0)::int AS max_ver FROM recipe_versions WHERE recipe_id = $1',
        [recipeId]
      );
      const nextVersion = Number(maxVerRes.rows[0].max_ver) + 1;
      const version = await createRecipeVersion(recipeId, nextVersion, parsed.data, req.user!.id, tx);

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'RECIPE_VERSION_CREATED',
          entityType: 'recipe',
          entityId: recipeId,
          details: { version: nextVersion, costPerServing: version.costPerServing },
          terminalId: req.terminalId,
        },
        tx
      );

      return { recipeId, ...version };
    });

    if (!updated) {
      res.status(404).json({ error: 'Recipe not found' });
      return;
    }

    res.json(updated);
  } catch (err: any) {
    if (err?.message?.startsWith('Cannot convert unit')) {
      res.status(400).json({ error: err.message });
      return;
    }
    next(err);
  }
});

recipesRouter.post('/:id/duplicate', async (req, res, next) => {
  try {
    if (!canManageRecipes(req.user)) {
      res.status(403).json({ error: 'Not authorized to duplicate recipes' });
      return;
    }

    const sourceIdCheck = z.string().uuid().safeParse(req.params.id);
    if (!sourceIdCheck.success) {
      res.status(400).json({ error: 'Invalid recipe ID' });
      return;
    }
    const sourceId = sourceIdCheck.data;
    const duplicated = await getDb().transaction(async (tx) => {
      const srcRes = await tx.query<any>('SELECT * FROM recipes WHERE id = $1', [sourceId]);
      const src = srcRes.rows[0];
      if (!src || !src.active_version_id) return null;

      const verRes = await tx.query<any>('SELECT * FROM recipe_versions WHERE id = $1', [
        src.active_version_id,
      ]);
      const srcVer = verRes.rows[0];
      const rviRes = await tx.query<any>(
        'SELECT ingredient_id, quantity, unit FROM recipe_version_ingredients WHERE recipe_version_id = $1',
        [src.active_version_id]
      );

      const newRecipeRes = await tx.query<{ id: string }>(
        `INSERT INTO recipes (name, product_id, is_active, created_by)
         VALUES ($1, NULL, TRUE, $2) RETURNING id`,
        [`${src.name} (Copy)`, req.user!.id]
      );
      const newId = newRecipeRes.rows[0].id;

      const ver = await createRecipeVersion(
        newId,
        1,
        {
          name: `${src.name} (Copy)`,
          productId: null,
          servingsYield: Number(srcVer.servings_yield),
          instructions: srcVer.instructions,
          ingredients: rviRes.rows.map((r) => ({
            ingredientId: r.ingredient_id,
            quantity: Number(r.quantity),
            unit: r.unit,
          })),
        },
        req.user!.id,
        tx
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'RECIPE_DUPLICATED',
          entityType: 'recipe',
          entityId: newId,
          details: { source_recipe_id: sourceId, name: `${src.name} (Copy)` },
          terminalId: req.terminalId,
        },
        tx
      );

      return { recipeId: newId, ...ver };
    });

    if (!duplicated) {
      res.status(404).json({ error: 'Source recipe not found' });
      return;
    }
    res.status(201).json(duplicated);
  } catch (err) {
    next(err);
  }
});

recipesRouter.patch('/:id/status', async (req, res, next) => {
  try {
    if (!canManageRecipes(req.user)) {
      res.status(403).json({ error: 'Not authorized to update recipe status' });
      return;
    }
    const isActive = Boolean(req.body?.is_active);
    const recipeIdCheck = z.string().uuid().safeParse(req.params.id);
    if (!recipeIdCheck.success) {
      res.status(400).json({ error: 'Invalid recipe ID' });
      return;
    }
    const recipeId = recipeIdCheck.data;
    await getDb().query('UPDATE recipes SET is_active = $1, updated_at = NOW() WHERE id = $2', [
      isActive,
      recipeId,
    ]);
    res.json({ message: 'Recipe status updated' });
  } catch (err) {
    next(err);
  }
});
