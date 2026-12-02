import type { PendingOfflinePurchase, PendingOfflineSale } from '../types';

export function matchesAppliedDateRange(
  isoDate: string | undefined | null,
  appliedFrom: string,
  appliedTo: string
): boolean {
  if (!isoDate) return true;
  const t = new Date(isoDate).getTime();
  if (Number.isNaN(t)) return true;
  if (appliedFrom && t < new Date(`${appliedFrom}T00:00:00`).getTime()) return false;
  if (appliedTo && t > new Date(`${appliedTo}T23:59:59.999`).getTime()) return false;
  return true;
}

export function computeStockStatus(closing: number, threshold: number): 'OUT OF STOCK' | 'LOW STOCK' | 'IN STOCK' {
  if (closing <= 0) return 'OUT OF STOCK';
  if (threshold > 0 && closing <= threshold) return 'LOW STOCK';
  return 'IN STOCK';
}

export interface StockReportExportInput {
  isOnline: boolean;
  appliedFrom: string;
  appliedTo: string;
  cachedStockRows: any[];
  syncPending?: () => Promise<void>;
  fetchLiveOverview: (queryString: string) => Promise<{ stockBalance?: any[]; [key: string]: any }>;
  getPendingSales: () => Promise<PendingOfflineSale[]>;
  getPendingPurchases: () => Promise<PendingOfflinePurchase[]>;
  lastSyncedAt: string | null;
}

export interface StockReportExportPrepared {
  rows: any[];
  refreshedOverview: any | null;
  usedLiveServer: boolean;
  isOffline: boolean;
  pendingSalesCount: number;
  pendingPurchasesCount: number;
  totalPendingApplied: number;
  dateRangeLabel: string;
  lastSyncedAt: string | null;
}

export async function prepareStockReportExportData(
  input: StockReportExportInput
): Promise<StockReportExportPrepared> {
  const qs = new URLSearchParams();
  if (input.appliedFrom) qs.set('from', new Date(`${input.appliedFrom}T00:00:00`).toISOString());
  if (input.appliedTo) qs.set('to', new Date(`${input.appliedTo}T23:59:59.999`).toISOString());

  let baseRows: any[] = input.cachedStockRows || [];
  let refreshedOverview: any | null = null;
  let usedLiveServer = false;
  let effectiveLastSyncedAt = input.lastSyncedAt;

  if (input.isOnline) {
    if (input.syncPending) {
      try {
        await input.syncPending();
      } catch {
        // Proceed to refresh from server; any unsynced items remain in IndexedDB
      }
    }
    try {
      const live = await input.fetchLiveOverview(qs.toString());
      if (live && Array.isArray(live.stockBalance)) {
        baseRows = live.stockBalance;
        refreshedOverview = live;
        usedLiveServer = true;
        effectiveLastSyncedAt = new Date().toISOString();
      }
    } catch {
      // Fall back to cached snapshot when live fetch fails
    }
  }

  const [rawPendingSales, rawPendingPurchases] = await Promise.all([
    input.getPendingSales(),
    input.getPendingPurchases(),
  ]);

  // Deduplicate pending queues by client ID so no offline transaction is ever counted twice
  const uniquePendingSales = Array.from(
    new Map(rawPendingSales.map((s) => [s.clientTxId, s])).values()
  ).filter((s) => matchesAppliedDateRange(s.soldAt, input.appliedFrom, input.appliedTo));

  const uniquePendingPurchases = Array.from(
    new Map(rawPendingPurchases.map((p) => [p.clientPurchaseId, p])).values()
  ).filter((p) =>
    matchesAppliedDateRange(p.purchaseDate || p.createdAt, input.appliedFrom, input.appliedTo)
  );

  const offlineSoldByProduct = new Map<string, number>();
  for (const s of uniquePendingSales) {
    for (const it of s.items) {
      offlineSoldByProduct.set(
        it.productId,
        (offlineSoldByProduct.get(it.productId) || 0) + Number(it.quantity || 0)
      );
    }
  }

  const offlinePurchasedByProduct = new Map<string, number>();
  for (const p of uniquePendingPurchases) {
    const addedUnits = Number(p.packetsPurchased || 0) * Number(p.scoopsPerPacket || 1);
    offlinePurchasedByProduct.set(
      p.productId,
      (offlinePurchasedByProduct.get(p.productId) || 0) + addedUnits
    );
  }

  const rows = baseRows.map((r) => {
    const extraSold = offlineSoldByProduct.get(r.product_id) || 0;
    const extraPurchased = offlinePurchasedByProduct.get(r.product_id) || 0;
    const purchasedQty = Number(r.purchased_qty || 0) + extraPurchased;
    const soldQty = Number(r.sold_qty || 0) + extraSold;
    const closingStock = Math.max(0, Number(r.closing_stock || 0) + extraPurchased - extraSold);
    const threshold = Number(r.low_stock_threshold ?? 0);

    return {
      ...r,
      purchased_qty: purchasedQty,
      sold_qty: soldQty,
      closing_stock: closingStock,
      status: computeStockStatus(closingStock, threshold),
      reconstruction_status: r.reconstruction_status || 'COMPLETE',
      reconstruction_note: r.reconstruction_note || null,
    };
  });

  const dateRangeLabel =
    input.appliedFrom || input.appliedTo
      ? `${input.appliedFrom || 'Start'} to ${input.appliedTo || 'Today'}`
      : 'All Dates';

  return {
    rows,
    refreshedOverview,
    usedLiveServer,
    isOffline: !usedLiveServer,
    pendingSalesCount: uniquePendingSales.length,
    pendingPurchasesCount: uniquePendingPurchases.length,
    totalPendingApplied: uniquePendingSales.length + uniquePendingPurchases.length,
    dateRangeLabel,
    lastSyncedAt: effectiveLastSyncedAt,
  };
}
