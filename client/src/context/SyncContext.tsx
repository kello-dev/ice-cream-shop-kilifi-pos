import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest, apiRequestWithEtag } from '../api/client';
import { LAST_SYNC_OK_KEY } from '../utils/offlineAuth';
import {
  addSyncLog,
  getPendingOfflineExpenditures,
  getPendingOfflinePurchases,
  getPendingOfflineSales,
  loadCatalogCache,
  markOfflineExpenditureError,
  markOfflinePurchaseError,
  markOfflineSaleError,
  removePendingOfflineExpenditure,
  removePendingOfflinePurchase,
  removePendingOfflineSale,
  resetOfflineExpenditureRetry,
  resetOfflinePurchaseRetry,
  resetOfflineSaleRetry,
  saveCatalogCache,
  updateOfflineSaleDiscountAuth,
} from '../db/indexedDb';
import {
  Category,
  Flavour,
  PendingOfflineExpenditure,
  PendingOfflinePurchase,
  PendingOfflineSale,
  Product,
  ShopSettings,
} from '../types';
import { applyOfflineStockDeltas } from '../utils/offlineStockMerge';
import { useAuth } from './AuthContext';

export type GlobalSyncStatus =
  | 'ONLINE'
  | 'OFFLINE'
  | 'SYNCHRONISING'
  | 'SYNC_FAILED'
  | 'PENDING_RECORDS';

export interface HybridStatusInfo {
  hybridMode: boolean;
  enrolled: boolean;
  revoked: boolean;
  deviceId: string | null;
  deviceName: string | null;
  terminalCode: string | null;
  remoteServerUrl: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  outbox: {
    pending: number;
    failed: number;
    syncing: number;
    conflict: number;
  };
  hasLocalUsers: boolean;
  appVersion: string;
  dbEngine: string;
  windowsInstallerUrl?: string | null;
}

interface SyncContextValue {
  isOnline: boolean;
  categories: Category[];
  flavours: Flavour[];
  products: Product[];
  suppliers: any[];
  settings: ShopSettings;
  pendingSales: PendingOfflineSale[];
  pendingPurchases: PendingOfflinePurchase[];
  pendingExpenditures: PendingOfflineExpenditure[];
  totalPendingCount: number;
  failedCount: number;
  syncState: GlobalSyncStatus;
  syncing: boolean;
  lastSyncedAt: string | null;
  lastSuccessfulSyncAt: string | null;
  hybridStatus: HybridStatusInfo | null;
  refreshHybridStatus: () => Promise<void>;
  triggerHybridSync: () => Promise<void>;
  refreshCatalog: () => Promise<void>;
  refreshPending: () => Promise<void>;
  syncNow: (forceAll?: boolean) => Promise<void>;
  retryItem: (kind: 'SALE' | 'PURCHASE' | 'EXPENDITURE', id: string) => Promise<void>;
  discardFailedItem: (kind: 'SALE' | 'PURCHASE' | 'EXPENDITURE', id: string) => Promise<void>;
  approveOfflineSaleDiscount: (clientTxId: string, username: string, password: string) => Promise<void>;
}

const DEFAULT_SETTINGS: ShopSettings = {
  shop_info: {
    name: 'Ice Cream Shop Kilifi',
    tagline: 'Scoops of Happiness, Sweet Memories.',
    currency: 'KSh',
    address: 'Kilifi, Kenya',
  },
  tax_config: {
    rate: 0,
    inclusive: true,
    label: 'VAT',
  },
};

const SyncContext = createContext<SyncContextValue | null>(null);

export function SyncProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const syncInFlightRef = useRef(false);
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [categories, setCategories] = useState<Category[]>([]);
  const [rawFlavours, setRawFlavours] = useState<Flavour[]>([]);
  const [rawProducts, setRawProducts] = useState<Product[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [settings, setSettings] = useState<ShopSettings>(DEFAULT_SETTINGS);
  const [pendingSales, setPendingSales] = useState<PendingOfflineSale[]>([]);
  const [pendingPurchases, setPendingPurchases] = useState<PendingOfflinePurchase[]>([]);
  const [pendingExpenditures, setPendingExpenditures] = useState<PendingOfflineExpenditure[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastSuccessfulSyncAt, setLastSuccessfulSyncAt] = useState<string | null>(() =>
    localStorage.getItem(LAST_SYNC_OK_KEY)
  );
  const [hybridStatus, setHybridStatus] = useState<HybridStatusInfo | null>(null);
  const catalogEtagRef = useRef<string | null>(null);

  const refreshHybridStatus = useCallback(async () => {
    try {
      const status = await apiRequest<HybridStatusInfo>('/hybrid/status');
      setHybridStatus(status);
      if (status.lastSyncedAt) {
        setLastSuccessfulSyncAt(status.lastSyncedAt);
        localStorage.setItem(LAST_SYNC_OK_KEY, status.lastSyncedAt);
      }
    } catch {
      // Ignore if unreachable
    }
  }, []);

  const refreshPending = useCallback(async () => {
    const [sales, purchases, expenditures] = await Promise.all([
      getPendingOfflineSales(),
      getPendingOfflinePurchases(),
      getPendingOfflineExpenditures(),
    ]);
    setPendingSales(sales);
    setPendingPurchases(purchases);
    setPendingExpenditures(expenditures);
  }, []);

  const refreshCatalog = useCallback(async () => {
    if (!user) return;
    try {
      if (navigator.onLine) {
        const result = await apiRequestWithEtag<{
          categories: Category[];
          flavours: Flavour[];
          products: Product[];
          settings: Partial<ShopSettings>;
          syncedAt: string;
        }>('/catalog', catalogEtagRef.current);
        if (result.notModified) {
          catalogEtagRef.current = result.etag;
          setLastSyncedAt(new Date().toISOString());
          return;
        }
        const res = result.data;
        catalogEtagRef.current = result.etag;
        let cachedSuppliers: any[] = [];
        if (user.role === 'ADMIN' || (user.role === 'MANAGER' && user.can_manage_suppliers_purchases)) {
          try {
            const supRes = await apiRequest<{ suppliers: any[] }>('/purchases/suppliers');
            cachedSuppliers = supRes.suppliers || [];
          } catch {
            // Keep previously cached suppliers if unreachable
          }
        }
        const mergedSettings: ShopSettings = {
          shop_info: res.settings.shop_info ?? DEFAULT_SETTINGS.shop_info,
          tax_config: res.settings.tax_config ?? DEFAULT_SETTINGS.tax_config,
        };
        setCategories(res.categories);
        setRawFlavours(res.flavours);
        setRawProducts(res.products);
        if (cachedSuppliers.length > 0) setSuppliers(cachedSuppliers);
        setSettings(mergedSettings);
        setLastSyncedAt(res.syncedAt);
        await saveCatalogCache({
          categories: res.categories,
          flavours: res.flavours,
          products: res.products,
          settings: mergedSettings,
          suppliers: cachedSuppliers.length > 0 ? cachedSuppliers : undefined,
        });
        return;
      }
    } catch {
      // Fall back to IndexedDB cache when offline or server unreachable
    }

    const cached = await loadCatalogCache();
    if (cached) {
      setCategories(cached.categories);
      setRawFlavours(cached.flavours);
      setRawProducts(cached.products);
      setSuppliers(cached.suppliers || []);
      setSettings(cached.settings);
      setLastSyncedAt(cached.updatedAt);
    }
  }, [user]);

  // Apply local provisional stock adjustments from pending offline sales & purchases
  const { products, flavours } = useMemo(
    () => applyOfflineStockDeltas(rawProducts, rawFlavours, pendingSales, pendingPurchases),
    [rawProducts, rawFlavours, pendingSales, pendingPurchases]
  );

  const syncNow = useCallback(
    async (forceAll = false) => {
      if (!user || !navigator.onLine || syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      try {
        const [salesQueue, purchaseQueue, expQueue] = await Promise.all([
          getPendingOfflineSales(),
          getPendingOfflinePurchases(),
          getPendingOfflineExpenditures(),
        ]);

        const now = Date.now();
        const dueSales = forceAll
          ? salesQueue
          : salesQueue.filter((q) => !q.nextRetryAt || new Date(q.nextRetryAt).getTime() <= now);
        const duePurchases = forceAll
          ? purchaseQueue
          : purchaseQueue.filter((q) => !q.nextRetryAt || new Date(q.nextRetryAt).getTime() <= now);
        const dueExps = forceAll
          ? expQueue
          : expQueue.filter((q) => !q.nextRetryAt || new Date(q.nextRetryAt).getTime() <= now);

        if (dueSales.length === 0 && duePurchases.length === 0 && dueExps.length === 0) return;

        setSyncing(true);
        let anySuccess = false;
        // 1. Sync Sales (Cash, In-House, Offline Pending M-Pesa, Split Bills)
        if (dueSales.length > 0) {
          try {
            const payload = {
              transactions: dueSales.map((q) => ({
                clientTxId: q.clientTxId,
                receiptNumber: q.receiptNumber,
                terminalId: q.terminalId,
                items: q.items.map((i) => ({
                  productId: i.productId,
                  flavourId: i.flavourId,
                  hasToppings: i.hasToppings,
                  quantity: i.quantity,
                  unitPrice: i.unitPrice,
                })),
                discountAmount: q.discountAmount,
                discountReason: q.discountReason,
                discountAuthorizedBy: q.discountAuthorizedBy,
                discountAuthToken: q.discountAuthToken ?? undefined,
                cashierId: q.cashierId,
                creatorAuthToken: q.creatorAuthToken ?? undefined,
                paymentMethod:
                  q.paymentMethod === 'SPLIT' ? undefined : q.paymentMethod,
                payments: q.payments,
                splitAllocations: q.splitAllocations,
                amountTendered: q.amountTendered,
                soldAt: q.soldAt,
              })),
            };

            const res = await apiRequest<{
              results: Array<{
                clientTxId: string;
                status:
                  | 'SYNCED'
                  | 'DEDUPLICATED'
                  | 'CONFLICT'
                  | 'NEEDS_DISCOUNT_APPROVAL'
                  | 'REAUTH_REQUIRED'
                  | 'ERROR';
                receiptNumber?: string;
                syncNotes?: string | null;
                error?: string;
              }>;
            }>('/sync/transactions', {
              method: 'POST',
              body: JSON.stringify(payload),
            });

            for (const r of res.results) {
              if (r.status === 'SYNCED' || r.status === 'DEDUPLICATED') {
                await removePendingOfflineSale(r.clientTxId);
                await addSyncLog('SUCCESS', `${r.receiptNumber || r.clientTxId}: ${r.status}`);
                anySuccess = true;
              } else if (r.status === 'CONFLICT') {
                await removePendingOfflineSale(r.clientTxId);
                await addSyncLog(
                  'CONFLICT',
                  `${r.receiptNumber || r.clientTxId}: Synced with stock/price conflict notice (${r.syncNotes || 'conflict'})`
                );
                anySuccess = true;
              } else if (r.status === 'NEEDS_DISCOUNT_APPROVAL' || r.status === 'REAUTH_REQUIRED') {
                await markOfflineSaleError(
                  r.clientTxId,
                  r.error || 'Action required before sync',
                  r.status
                );
                await addSyncLog('ERROR', `${r.clientTxId}: ${r.error || r.status}`);
              } else {
                await markOfflineSaleError(r.clientTxId, r.error || 'Sync failed', 'ERROR');
                await addSyncLog('ERROR', `${r.clientTxId}: ${r.error || 'Sync failed'}`);
              }
            }
          } catch (err: any) {
            for (const q of dueSales) {
              await markOfflineSaleError(q.clientTxId, err?.message || 'Network error');
            }
            await addSyncLog('ERROR', `Sales sync batch failed: ${err?.message || 'Network error'}`);
          }
        }

        // 2. Sync Purchases
        if (duePurchases.length > 0) {
          try {
            const res = await apiRequest<{
              results: Array<{
                clientPurchaseId: string;
                status: 'SYNCED' | 'DEDUPLICATED' | 'ERROR';
                error?: string;
              }>;
            }>('/sync/purchases', {
              method: 'POST',
              body: JSON.stringify({
                purchases: duePurchases.map((p) => ({
                  clientPurchaseId: p.clientPurchaseId,
                  productId: p.productId,
                  supplierId: p.supplierId,
                  packetsPurchased: p.packetsPurchased,
                  scoopsPerPacket: p.scoopsPerPacket,
                  purchaseUnit: p.purchaseUnit,
                  subtotal: p.subtotal,
                  totalCost: p.totalCost,
                  vatTreatment: p.vatTreatment,
                  vatRate: p.vatRate,
                  purchaseDate: p.purchaseDate,
                  notes: p.notes,
                })),
              }),
            });

            for (const r of res.results) {
              if (r.status === 'SYNCED' || r.status === 'DEDUPLICATED') {
                await removePendingOfflinePurchase(r.clientPurchaseId);
                await addSyncLog('SUCCESS', `Purchase ${r.clientPurchaseId.slice(0, 8)}: ${r.status}`);
                anySuccess = true;
              } else {
                await markOfflinePurchaseError(r.clientPurchaseId, r.error || 'Purchase sync failed');
                await addSyncLog('ERROR', `Purchase ${r.clientPurchaseId.slice(0, 8)}: ${r.error}`);
              }
            }
          } catch (err: any) {
            for (const p of duePurchases) {
              await markOfflinePurchaseError(p.clientPurchaseId, err?.message || 'Network error');
            }
            await addSyncLog('ERROR', `Purchases sync batch failed: ${err?.message || 'Network error'}`);
          }
        }

        // 3. Sync Daily Expenditures
        if (dueExps.length > 0) {
          try {
            const res = await apiRequest<{
              results: Array<{
                clientExpenseId: string;
                status: 'SYNCED' | 'DEDUPLICATED' | 'ERROR';
                error?: string;
              }>;
            }>('/sync/expenditures', {
              method: 'POST',
              body: JSON.stringify({
                expenditures: dueExps.map((e) => ({
                  clientExpenseId: e.clientExpenseId,
                  purchasedByName: e.purchasedByName,
                  description: e.description,
                  category: e.category,
                  quantity: e.quantity,
                  unitOfMeasure: e.unitOfMeasure,
                  unitCost: e.unitCost,
                  receiptReference: e.receiptReference,
                  notes: e.notes,
                  submittedAt: e.submittedAt,
                })),
              }),
            });

            for (const r of res.results) {
              if (r.status === 'SYNCED' || r.status === 'DEDUPLICATED') {
                await removePendingOfflineExpenditure(r.clientExpenseId);
                await addSyncLog('SUCCESS', `Expenditure ${r.clientExpenseId.slice(0, 8)}: ${r.status}`);
                anySuccess = true;
              } else {
                await markOfflineExpenditureError(r.clientExpenseId, r.error || 'Expenditure sync failed');
                await addSyncLog('ERROR', `Expenditure ${r.clientExpenseId.slice(0, 8)}: ${r.error}`);
              }
            }
          } catch (err: any) {
            for (const e of dueExps) {
              await markOfflineExpenditureError(e.clientExpenseId, err?.message || 'Network error');
            }
            await addSyncLog('ERROR', `Expenditures sync batch failed: ${err?.message || 'Network error'}`);
          }
        }

        if (anySuccess) {
          const ts = new Date().toISOString();
          setLastSuccessfulSyncAt(ts);
          localStorage.setItem(LAST_SYNC_OK_KEY, ts);
        }

        await refreshPending();
        await refreshCatalog();
      } finally {
        syncInFlightRef.current = false;
        setSyncing(false);
      }
    },
    [user, refreshPending, refreshCatalog]
  );

  const retryItem = useCallback(
    async (kind: 'SALE' | 'PURCHASE' | 'EXPENDITURE', id: string) => {
      if (kind === 'SALE') await resetOfflineSaleRetry(id);
      if (kind === 'PURCHASE') await resetOfflinePurchaseRetry(id);
      if (kind === 'EXPENDITURE') await resetOfflineExpenditureRetry(id);
      await refreshPending();
      await syncNow(true);
    },
    [refreshPending, syncNow]
  );

  const discardFailedItem = useCallback(
    async (kind: 'SALE' | 'PURCHASE' | 'EXPENDITURE', id: string) => {
      if (kind === 'SALE') await removePendingOfflineSale(id);
      if (kind === 'PURCHASE') await removePendingOfflinePurchase(id);
      if (kind === 'EXPENDITURE') await removePendingOfflineExpenditure(id);
      await addSyncLog('CONFLICT', `Discarded queued ${kind.toLowerCase()} ${id.slice(0, 8)} by user`);
      await refreshPending();
    },
    [refreshPending]
  );

  const approveOfflineSaleDiscount = useCallback(
    async (clientTxId: string, username: string, password: string) => {
      const sales = await getPendingOfflineSales();
      const target = sales.find((s) => s.clientTxId === clientTxId);
      if (!target) throw new Error('Pending offline sale not found');
      const res = await apiRequest<{
        authorizedBy: { id: string };
        discountAuthToken: string;
      }>('/auth/authorize-discount', {
        method: 'POST',
        body: JSON.stringify({
          username,
          password,
          targetType: 'SALE',
          clientTxId: target.clientTxId,
          ...(target.cashierId ? { cashierId: target.cashierId } : {}),
          maxDiscountAmount: target.discountAmount,
        }),
      });
      await updateOfflineSaleDiscountAuth(clientTxId, res.discountAuthToken, res.authorizedBy.id);
      await refreshPending();
      await syncNow(true);
    },
    [refreshPending, syncNow]
  );

  const triggerHybridSync = useCallback(async () => {
    if (!user) return;
    setSyncing(true);
    try {
      await apiRequest('/hybrid/sync', { method: 'POST' });
      await refreshHybridStatus();
      await refreshCatalog();
    } finally {
      setSyncing(false);
    }
  }, [user, refreshHybridStatus, refreshCatalog]);

  useEffect(() => {
    if (!user || !hybridStatus?.hybridMode) return;
    const hybridTimer = window.setInterval(() => {
      refreshHybridStatus();
    }, 20000);
    return () => window.clearInterval(hybridTimer);
  }, [user, hybridStatus?.hybridMode, refreshHybridStatus]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      syncNow(true);
      if (hybridStatus?.hybridMode && hybridStatus.enrolled && !hybridStatus.revoked) {
        triggerHybridSync().catch(() => {});
      }
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [syncNow, hybridStatus, triggerHybridSync]);

  useEffect(() => {
    if (!user) return;
    const timer = window.setInterval(() => {
      if (navigator.onLine) {
        syncNow(false);
      }
    }, 30000);
    return () => window.clearInterval(timer);
  }, [user, syncNow]);

  useEffect(() => {
    refreshHybridStatus();
    if (user) {
      refreshCatalog();
      refreshPending();
    }
  }, [user, refreshCatalog, refreshPending, refreshHybridStatus]);

  const hybridPending = hybridStatus?.hybridMode
    ? (hybridStatus.outbox?.pending ?? 0) + (hybridStatus.outbox?.syncing ?? 0)
    : 0;
  const hybridFailed = hybridStatus?.hybridMode ? hybridStatus.outbox?.failed ?? 0 : 0;

  const totalPendingCount =
    pendingSales.length + pendingPurchases.length + pendingExpenditures.length + hybridPending;
  const failedCount =
    pendingSales.filter(
      (s) =>
        s.syncStatus === 'ERROR' ||
        s.syncStatus === 'NEEDS_DISCOUNT_APPROVAL' ||
        s.syncStatus === 'REAUTH_REQUIRED'
    ).length +
    pendingPurchases.filter((p) => p.syncStatus === 'ERROR').length +
    pendingExpenditures.filter((e) => e.syncStatus === 'ERROR').length +
    hybridFailed;

  const syncState: GlobalSyncStatus = syncing
    ? 'SYNCHRONISING'
    : !isOnline
    ? 'OFFLINE'
    : failedCount > 0 || Boolean(hybridStatus?.hybridMode && hybridStatus.lastError)
    ? 'SYNC_FAILED'
    : totalPendingCount > 0
    ? 'PENDING_RECORDS'
    : 'ONLINE';

  return (
    <SyncContext.Provider
      value={{
        isOnline,
        categories,
        flavours,
        products,
        suppliers,
        settings,
        pendingSales,
        pendingPurchases,
        pendingExpenditures,
        totalPendingCount,
        failedCount,
        syncState,
        syncing,
        lastSyncedAt,
        lastSuccessfulSyncAt,
        hybridStatus,
        refreshHybridStatus,
        triggerHybridSync,
        refreshCatalog,
        refreshPending,
        syncNow,
        retryItem,
        discardFailedItem,
        approveOfflineSaleDiscount,
      }}
    >
      {children}
    </SyncContext.Provider>
  );
}

export function useSync() {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSync must be used within SyncProvider');
  return ctx;
}
