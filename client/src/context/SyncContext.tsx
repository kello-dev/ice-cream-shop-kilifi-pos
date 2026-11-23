import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { apiRequest } from '../api/client';
import {
  addSyncLog,
  getPendingOfflineSales,
  loadCatalogCache,
  markOfflineSaleError,
  removePendingOfflineSale,
  saveCatalogCache,
} from '../db/indexedDb';
import { Category, Flavour, PendingOfflineSale, Product, ShopSettings } from '../types';
import { useAuth } from './AuthContext';

interface SyncContextValue {
  isOnline: boolean;
  categories: Category[];
  flavours: Flavour[];
  products: Product[];
  settings: ShopSettings;
  pendingSales: PendingOfflineSale[];
  syncing: boolean;
  lastSyncedAt: string | null;
  refreshCatalog: () => Promise<void>;
  refreshPending: () => Promise<void>;
  syncNow: () => Promise<void>;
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
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [categories, setCategories] = useState<Category[]>([]);
  const [flavours, setFlavours] = useState<Flavour[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [settings, setSettings] = useState<ShopSettings>(DEFAULT_SETTINGS);
  const [pendingSales, setPendingSales] = useState<PendingOfflineSale[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  const refreshPending = useCallback(async () => {
    const list = await getPendingOfflineSales();
    setPendingSales(list);
  }, []);

  const refreshCatalog = useCallback(async () => {
    if (!user) return;
    try {
      if (navigator.onLine) {
        const res = await apiRequest<{
          categories: Category[];
          flavours: Flavour[];
          products: Product[];
          settings: Partial<ShopSettings>;
          syncedAt: string;
        }>('/catalog');
        const mergedSettings: ShopSettings = {
          shop_info: res.settings.shop_info ?? DEFAULT_SETTINGS.shop_info,
          tax_config: res.settings.tax_config ?? DEFAULT_SETTINGS.tax_config,
        };
        setCategories(res.categories);
        setFlavours(res.flavours);
        setProducts(res.products);
        setSettings(mergedSettings);
        setLastSyncedAt(res.syncedAt);
        await saveCatalogCache({
          categories: res.categories,
          flavours: res.flavours,
          products: res.products,
          settings: mergedSettings,
        });
        return;
      }
    } catch {
      // Fall back to IndexedDB cache when offline or server unreachable
    }

    const cached = await loadCatalogCache();
    if (cached) {
      setCategories(cached.categories);
      setFlavours(cached.flavours);
      setProducts(cached.products);
      setSettings(cached.settings);
      setLastSyncedAt(cached.updatedAt);
    }
  }, [user]);

  const syncNow = useCallback(async () => {
    if (!user || !navigator.onLine || syncing) return;
    const queue = await getPendingOfflineSales();
    if (queue.length === 0) return;

    setSyncing(true);
    try {
      const payload = {
        transactions: queue.map((q) => ({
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
          paymentMethod: 'CASH' as const,
          amountTendered: q.amountTendered,
          soldAt: q.soldAt,
        })),
      };

      const res = await apiRequest<{
        results: Array<{
          clientTxId: string;
          status: 'SYNCED' | 'DEDUPLICATED' | 'CONFLICT' | 'ERROR';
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
        } else if (r.status === 'CONFLICT') {
          await removePendingOfflineSale(r.clientTxId);
          await addSyncLog(
            'CONFLICT',
            `${r.receiptNumber || r.clientTxId}: Synced with notice (${r.syncNotes || 'conflict'})`
          );
        } else {
          await markOfflineSaleError(r.clientTxId, r.error || 'Sync failed');
          await addSyncLog('ERROR', `${r.clientTxId}: ${r.error || 'Sync failed'}`);
        }
      }

      await refreshPending();
      await refreshCatalog();
    } catch (err: any) {
      await addSyncLog('ERROR', err?.message || 'Network error during sync');
    } finally {
      setSyncing(false);
    }
  }, [user, syncing, refreshPending, refreshCatalog]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      syncNow();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [syncNow]);

  useEffect(() => {
    if (user) {
      refreshCatalog();
      refreshPending();
    }
  }, [user, refreshCatalog, refreshPending]);

  return (
    <SyncContext.Provider
      value={{
        isOnline,
        categories,
        flavours,
        products,
        settings,
        pendingSales,
        syncing,
        lastSyncedAt,
        refreshCatalog,
        refreshPending,
        syncNow,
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
