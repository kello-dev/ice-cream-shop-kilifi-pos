import { DbExecutor } from '../db/pool.js';
import { convertToConsumptionUnit, round4, round6 } from '../utils/units.js';

export interface StockMovementInput {
  ingredientId: string;
  movementType:
    | 'PURCHASE_RECEIPT'
    | 'SALE_DEDUCTION'
    | 'SALE_REVERSAL'
    | 'WASTAGE_EXPIRED'
    | 'WASTAGE_SPOILED'
    | 'WASTAGE_PREP'
    | 'WASTAGE_DAMAGED'
    | 'STOCK_COUNT_ADJUSTMENT'
    | 'MANUAL_ADJUSTMENT';
  quantityDelta: number; // in consumption_unit
  unitCostSnapshot?: number;
  reason?: string | null;
  saleId?: string | null;
  saleItemId?: string | null;
  goodsReceiptId?: string | null;
  actorId?: string | null;
  terminalId?: string | null;
}

export async function recordIngredientMovement(
  input: StockMovementInput,
  tx: DbExecutor
): Promise<{ balanceAfter: number }> {
  const ingRes = await tx.query<{
    id: string;
    current_stock: string;
    purchase_cost: string;
    conversion_factor: string;
  }>(
    'SELECT id, current_stock, purchase_cost, conversion_factor FROM ingredients WHERE id = $1 FOR UPDATE',
    [input.ingredientId]
  );
  const ing = ingRes.rows[0];
  if (!ing) {
    throw new Error(`Ingredient not found: ${input.ingredientId}`);
  }

  const currentStock = Number(ing.current_stock);
  const balanceAfter = round4(currentStock + input.quantityDelta);
  const defaultUnitCost = round6(Number(ing.purchase_cost) / Number(ing.conversion_factor || 1));
  const unitCost = input.unitCostSnapshot ?? defaultUnitCost;

  await tx.query(
    'UPDATE ingredients SET current_stock = $1, updated_at = NOW() WHERE id = $2',
    [balanceAfter, input.ingredientId]
  );

  await tx.query(
    `INSERT INTO ingredient_stock_movements (
      ingredient_id, movement_type, quantity_delta, unit_cost_snapshot, balance_after,
      reason, sale_id, sale_item_id, goods_receipt_id, actor_id, terminal_id
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      input.ingredientId,
      input.movementType,
      round4(input.quantityDelta),
      unitCost,
      balanceAfter,
      input.reason ?? null,
      input.saleId ?? null,
      input.saleItemId ?? null,
      input.goodsReceiptId ?? null,
      input.actorId ?? null,
      input.terminalId ?? null,
    ]
  );

  return { balanceAfter };
}

/**
 * Idempotently deducts active recipe ingredients for a COMPLETED sale.
 * If SALE_DEDUCTION movements already exist for this sale_id, does nothing.
 */
export async function deductRecipeIngredientsForSale(
  saleId: string,
  actorId: string | null,
  terminalId: string | null,
  tx: DbExecutor
): Promise<void> {
  const existingRes = await tx.query<{ id: string }>(
    `SELECT id FROM ingredient_stock_movements
     WHERE sale_id = $1 AND movement_type = 'SALE_DEDUCTION' LIMIT 1`,
    [saleId]
  );
  if (existingRes.rows.length > 0) {
    return; // Already deducted (idempotent guard)
  }

  const itemsRes = await tx.query<{
    id: string;
    product_id: string;
    quantity: number;
    recipe_version_id: string | null;
  }>(
    'SELECT id, product_id, quantity, recipe_version_id FROM sale_items WHERE sale_id = $1',
    [saleId]
  );

  for (const item of itemsRes.rows) {
    let versionId = item.recipe_version_id;
    let servingsYield = 1;

    if (!versionId) {
      const recipeRes = await tx.query<{ active_version_id: string | null }>(
        'SELECT active_version_id FROM recipes WHERE product_id = $1 AND is_active = TRUE LIMIT 1',
        [item.product_id]
      );
      versionId = recipeRes.rows[0]?.active_version_id ?? null;
    }

    if (!versionId) continue;

    const verRes = await tx.query<{ servings_yield: string; cost_per_serving: string }>(
      'SELECT servings_yield, cost_per_serving FROM recipe_versions WHERE id = $1',
      [versionId]
    );
    if (!verRes.rows[0]) continue;
    servingsYield = Number(verRes.rows[0].servings_yield || 1);

    // Ensure sale_item retains the exact recipe version & cost snapshot
    if (!item.recipe_version_id) {
      await tx.query(
        `UPDATE sale_items
         SET recipe_version_id = $1, recipe_cost_per_serving_snapshot = $2
         WHERE id = $3`,
        [versionId, Number(verRes.rows[0].cost_per_serving), item.id]
      );
    }

    const rviRes = await tx.query<{
      ingredient_id: string;
      quantity: string;
      unit: string;
      unit_cost_snapshot: string;
      consumption_unit: string;
      purchase_unit: string;
      conversion_factor: string;
    }>(
      `SELECT rvi.ingredient_id, rvi.quantity, rvi.unit, rvi.unit_cost_snapshot,
              i.consumption_unit, i.purchase_unit, i.conversion_factor
       FROM recipe_version_ingredients rvi
       JOIN ingredients i ON i.id = rvi.ingredient_id
       WHERE rvi.recipe_version_id = $1`,
      [versionId]
    );

    for (const rvi of rviRes.rows) {
      const qtyInConsumptionUnit = convertToConsumptionUnit(
        Number(rvi.quantity),
        rvi.unit,
        rvi.consumption_unit,
        rvi.purchase_unit,
        Number(rvi.conversion_factor)
      );
      const consumed = round4((qtyInConsumptionUnit / servingsYield) * item.quantity);
      if (consumed <= 0) continue;

      await recordIngredientMovement(
        {
          ingredientId: rvi.ingredient_id,
          movementType: 'SALE_DEDUCTION',
          quantityDelta: -consumed,
          unitCostSnapshot: Number(rvi.unit_cost_snapshot),
          reason: `Sale deduction (qty ${item.quantity})`,
          saleId,
          saleItemId: item.id,
          actorId,
          terminalId,
        },
        tx
      );
    }
  }
}

/**
 * Idempotently reverses SALE_DEDUCTION movements when a sale is refunded or voided.
 */
export async function reverseRecipeIngredientsForSale(
  saleId: string,
  reason: string,
  actorId: string | null,
  terminalId: string | null,
  tx: DbExecutor
): Promise<void> {
  const existingRev = await tx.query<{ id: string }>(
    `SELECT id FROM ingredient_stock_movements
     WHERE sale_id = $1 AND movement_type = 'SALE_REVERSAL' LIMIT 1`,
    [saleId]
  );
  if (existingRev.rows.length > 0) return;

  const deductions = await tx.query<{
    ingredient_id: string;
    quantity_delta: string;
    unit_cost_snapshot: string;
    sale_item_id: string | null;
  }>(
    `SELECT ingredient_id, quantity_delta, unit_cost_snapshot, sale_item_id
     FROM ingredient_stock_movements
     WHERE sale_id = $1 AND movement_type = 'SALE_DEDUCTION'`,
    [saleId]
  );

  for (const d of deductions.rows) {
    const reversalQty = Math.abs(Number(d.quantity_delta));
    if (reversalQty <= 0) continue;

    await recordIngredientMovement(
      {
        ingredientId: d.ingredient_id,
        movementType: 'SALE_REVERSAL',
        quantityDelta: reversalQty,
        unitCostSnapshot: Number(d.unit_cost_snapshot),
        reason: `Refund/Void reversal: ${reason}`,
        saleId,
        saleItemId: d.sale_item_id,
        actorId,
        terminalId,
      },
      tx
    );
  }
}
