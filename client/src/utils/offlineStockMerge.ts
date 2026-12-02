import type {
  Flavour,
  PendingOfflinePurchase,
  PendingOfflineSale,
  Product,
} from '../types';

export function applyOfflineStockDeltas(
  rawProducts: Product[],
  rawFlavours: Flavour[],
  pendingSales: PendingOfflineSale[],
  pendingPurchases: PendingOfflinePurchase[]
): { products: Product[]; flavours: Flavour[] } {
  if (pendingSales.length === 0 && pendingPurchases.length === 0) {
    return { products: rawProducts, flavours: rawFlavours };
  }

  const productById = new Map<string, Product>(rawProducts.map((p) => [p.id, p]));
  const deltaByProduct: Record<string, number> = {};
  const deltaByFlavour: Record<string, number> = {};

  for (const s of pendingSales) {
    for (const item of s.items) {
      deltaByProduct[item.productId] = (deltaByProduct[item.productId] || 0) - item.quantity;
      const linkedFlavourId = item.flavourId || productById.get(item.productId)?.flavour_id;
      if (linkedFlavourId) {
        deltaByFlavour[linkedFlavourId] = (deltaByFlavour[linkedFlavourId] || 0) - item.quantity;
      }
    }
  }

  for (const p of pendingPurchases) {
    const scoops = Math.round(Number(p.packetsPurchased || 0) * Number(p.scoopsPerPacket || 1));
    deltaByProduct[p.productId] = (deltaByProduct[p.productId] || 0) + scoops;
    const linkedFlavourId = productById.get(p.productId)?.flavour_id;
    if (linkedFlavourId) {
      deltaByFlavour[linkedFlavourId] = (deltaByFlavour[linkedFlavourId] || 0) + scoops;
    }
  }

  const products = rawProducts.map((prod) => {
    const delta = deltaByProduct[prod.id] || 0;
    if (delta === 0) return prod;
    const nextUnits = Math.max(0, Number(prod.stock_units || 0) + delta);
    return { ...prod, stock_units: nextUnits, in_stock: nextUnits > 0 };
  });

  const flavours = rawFlavours.map((flav) => {
    const delta = deltaByFlavour[flav.id] || 0;
    if (delta === 0) return flav;
    return { ...flav, stock_units: Math.max(0, Number(flav.stock_units || 0) + delta) };
  });

  return { products, flavours };
}
