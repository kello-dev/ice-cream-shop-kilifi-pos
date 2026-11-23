const WEIGHT_TO_G: Record<string, number> = {
  g: 1,
  gram: 1,
  grams: 1,
  kg: 1000,
  kilogram: 1000,
  kilograms: 1000,
};

const VOLUME_TO_ML: Record<string, number> = {
  ml: 1,
  millilitre: 1,
  millilitres: 1,
  milliliter: 1,
  milliliters: 1,
  l: 1000,
  litre: 1000,
  litres: 1000,
  liter: 1000,
  liters: 1000,
};

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function round6(n: number): number {
  return Math.round(n * 1000000) / 1000000;
}

export function normalizeUnit(unit: string): string {
  return unit.trim().toLowerCase();
}

export function inferConversionFactor(purchaseUnit: string, consumptionUnit: string): number {
  const p = normalizeUnit(purchaseUnit);
  const c = normalizeUnit(consumptionUnit);
  if (p === c) return 1;
  if (WEIGHT_TO_G[p] && WEIGHT_TO_G[c]) {
    return round6(WEIGHT_TO_G[p] / WEIGHT_TO_G[c]);
  }
  if (VOLUME_TO_ML[p] && VOLUME_TO_ML[c]) {
    return round6(VOLUME_TO_ML[p] / VOLUME_TO_ML[c]);
  }
  return 1;
}

export function convertToConsumptionUnit(
  quantity: number,
  fromUnit: string,
  ingredientConsumptionUnit: string,
  ingredientPurchaseUnit?: string,
  ingredientConversionFactor?: number
): number {
  const from = normalizeUnit(fromUnit);
  const target = normalizeUnit(ingredientConsumptionUnit);

  if (from === target) return round4(quantity);

  if (WEIGHT_TO_G[from] && WEIGHT_TO_G[target]) {
    return round4((quantity * WEIGHT_TO_G[from]) / WEIGHT_TO_G[target]);
  }

  if (VOLUME_TO_ML[from] && VOLUME_TO_ML[target]) {
    return round4((quantity * VOLUME_TO_ML[from]) / VOLUME_TO_ML[target]);
  }

  if (
    ingredientPurchaseUnit &&
    ingredientConversionFactor &&
    from === normalizeUnit(ingredientPurchaseUnit)
  ) {
    return round4(quantity * ingredientConversionFactor);
  }

  throw new Error(`Cannot convert unit "${fromUnit}" to "${ingredientConsumptionUnit}"`);
}
