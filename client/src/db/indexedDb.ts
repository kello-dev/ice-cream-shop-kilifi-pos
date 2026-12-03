import { openDB, DBSchema, IDBPDatabase } from 'idb';
import {
  Category,
  Flavour,
  OpenOrder,
  PendingOfflineExpenditure,
  PendingOfflinePurchase,
  PendingOfflineSale,
  Product,
  ShopSettings,
} from '../types';

interface KilifiPosDB extends DBSchema {
  catalog_cache: {
    key: string;
    value: {
      id: string;
      categories: Category[];
      flavours: Flavour[];
      products: Product[];
      settings: ShopSettings;
      suppliers?: any[];
      updatedAt: string;
    };
  };
  pending_sales: {
    key: string;
    value: PendingOfflineSale;
  };
  pending_purchases: {
    key: string;
    value: PendingOfflinePurchase;
  };
  pending_expenditures: {
    key: string;
    value: PendingOfflineExpenditure;
  };
  open_orders: {
    key: string;
    value: OpenOrder;
  };
  data_cache: {
    key: string;
    value: {
      key: string;
      data: any;
      updatedAt: string;
    };
  };
  sync_logs: {
    key: number;
    value: {
      id?: number;
      timestamp: string;
      status: 'SUCCESS' | 'CONFLICT' | 'ERROR';
      message: string;
    };
  };
}

let dbPromise: Promise<IDBPDatabase<KilifiPosDB>> | null = null;

function getIdb() {
  if (!dbPromise) {
    dbPromise = openDB<KilifiPosDB>('kilifi-pos-db', 2, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('catalog_cache')) {
          db.createObjectStore('catalog_cache', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('pending_sales')) {
          db.createObjectStore('pending_sales', { keyPath: 'clientTxId' });
        }
        if (!db.objectStoreNames.contains('pending_purchases')) {
          db.createObjectStore('pending_purchases', { keyPath: 'clientPurchaseId' });
        }
        if (!db.objectStoreNames.contains('pending_expenditures')) {
          db.createObjectStore('pending_expenditures', { keyPath: 'clientExpenseId' });
        }
        if (!db.objectStoreNames.contains('open_orders')) {
          db.createObjectStore('open_orders', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('data_cache')) {
          db.createObjectStore('data_cache', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('sync_logs')) {
          db.createObjectStore('sync_logs', { keyPath: 'id', autoIncrement: true });
        }
      },
      blocking() {
        dbPromise?.then((db) => db.close()).catch(() => {});
        dbPromise = null;
      },
      terminated() {
        dbPromise = null;
      },
    });
  }
  return dbPromise;
}

function withIdbTimeout<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error('IndexedDB operation timed out')), ms)
    ),
  ]);
}

export async function saveCatalogCache(data: {
  categories: Category[];
  flavours: Flavour[];
  products: Product[];
  settings: ShopSettings;
  suppliers?: any[];
}): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('catalog_cache', 'current');
  await db.put('catalog_cache', {
    id: 'current',
    ...data,
    suppliers: data.suppliers ?? existing?.suppliers ?? [],
    updatedAt: new Date().toISOString(),
  });
}

export async function loadCatalogCache() {
  const db = await getIdb();
  return db.get('catalog_cache', 'current');
}

export async function saveDataCache(key: string, data: any): Promise<void> {
  const db = await withIdbTimeout(getIdb());
  await withIdbTimeout(
    db.put('data_cache', {
      key,
      data,
      updatedAt: new Date().toISOString(),
    })
  );
}

export async function loadDataCache<T = any>(
  key: string
): Promise<{ data: T; updatedAt: string } | undefined> {
  try {
    const db = await withIdbTimeout(getIdb());
    const entry = await withIdbTimeout(db.get('data_cache', key));
    return entry ? { data: entry.data as T, updatedAt: entry.updatedAt } : undefined;
  } catch {
    return undefined;
  }
}

// Pending Sales
export async function enqueueOfflineSale(sale: PendingOfflineSale): Promise<void> {
  const db = await getIdb();
  await db.put('pending_sales', sale);
}

export async function getPendingOfflineSales(): Promise<PendingOfflineSale[]> {
  const db = await getIdb();
  return db.getAll('pending_sales');
}

export async function removePendingOfflineSale(clientTxId: string): Promise<void> {
  const db = await getIdb();
  await db.delete('pending_sales', clientTxId);
}

export async function markOfflineSaleError(
  clientTxId: string,
  error: string,
  status: 'ERROR' | 'CONFLICT' | 'NEEDS_DISCOUNT_APPROVAL' | 'REAUTH_REQUIRED' = 'ERROR'
): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('pending_sales', clientTxId);
  if (existing) {
    const retryCount = (existing.retryCount || 0) + 1;
    const backoffMs =
      status === 'NEEDS_DISCOUNT_APPROVAL' || status === 'REAUTH_REQUIRED'
        ? 365 * 24 * 60 * 60 * 1000 // Pause background auto-retry until supervisor/cashier resolves
        : Math.min(300000, Math.pow(2, Math.min(retryCount, 6)) * 5000);
    existing.syncStatus = status;
    existing.retryCount = retryCount;
    existing.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
    existing.lastError = error;
    await db.put('pending_sales', existing);
  }
}

export async function updateOfflineSaleDiscountAuth(
  clientTxId: string,
  discountAuthToken: string,
  discountAuthorizedBy: string
): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('pending_sales', clientTxId);
  if (existing) {
    existing.discountAuthToken = discountAuthToken;
    existing.discountAuthorizedBy = discountAuthorizedBy;
    existing.syncStatus = 'PENDING';
    existing.nextRetryAt = undefined;
    existing.lastError = undefined;
    await db.put('pending_sales', existing);
  }
}

export async function resetOfflineSaleRetry(clientTxId: string): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('pending_sales', clientTxId);
  if (existing) {
    existing.syncStatus = 'PENDING';
    existing.nextRetryAt = undefined;
    existing.lastError = undefined;
    await db.put('pending_sales', existing);
  }
}

// Pending Purchases
export async function enqueueOfflinePurchase(purchase: PendingOfflinePurchase): Promise<void> {
  const db = await getIdb();
  await db.put('pending_purchases', purchase);
}

export async function getPendingOfflinePurchases(): Promise<PendingOfflinePurchase[]> {
  const db = await getIdb();
  return db.getAll('pending_purchases');
}

export async function removePendingOfflinePurchase(clientPurchaseId: string): Promise<void> {
  const db = await getIdb();
  await db.delete('pending_purchases', clientPurchaseId);
}

export async function markOfflinePurchaseError(clientPurchaseId: string, error: string): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('pending_purchases', clientPurchaseId);
  if (existing) {
    const retryCount = (existing.retryCount || 0) + 1;
    const backoffMs = Math.min(300000, Math.pow(2, Math.min(retryCount, 6)) * 5000);
    existing.syncStatus = 'ERROR';
    existing.retryCount = retryCount;
    existing.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
    existing.lastError = error;
    await db.put('pending_purchases', existing);
  }
}

export async function resetOfflinePurchaseRetry(clientPurchaseId: string): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('pending_purchases', clientPurchaseId);
  if (existing) {
    existing.syncStatus = 'PENDING';
    existing.nextRetryAt = undefined;
    existing.lastError = undefined;
    await db.put('pending_purchases', existing);
  }
}

// Pending Expenditures
export async function enqueueOfflineExpenditure(exp: PendingOfflineExpenditure): Promise<void> {
  const db = await getIdb();
  await db.put('pending_expenditures', exp);
}

export async function getPendingOfflineExpenditures(): Promise<PendingOfflineExpenditure[]> {
  const db = await getIdb();
  return db.getAll('pending_expenditures');
}

export async function removePendingOfflineExpenditure(clientExpenseId: string): Promise<void> {
  const db = await getIdb();
  await db.delete('pending_expenditures', clientExpenseId);
}

export async function markOfflineExpenditureError(clientExpenseId: string, error: string): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('pending_expenditures', clientExpenseId);
  if (existing) {
    const retryCount = (existing.retryCount || 0) + 1;
    const backoffMs = Math.min(300000, Math.pow(2, Math.min(retryCount, 6)) * 5000);
    existing.syncStatus = 'ERROR';
    existing.retryCount = retryCount;
    existing.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
    existing.lastError = error;
    await db.put('pending_expenditures', existing);
  }
}

export async function resetOfflineExpenditureRetry(clientExpenseId: string): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('pending_expenditures', clientExpenseId);
  if (existing) {
    existing.syncStatus = 'PENDING';
    existing.nextRetryAt = undefined;
    existing.lastError = undefined;
    await db.put('pending_expenditures', existing);
  }
}

// Local Open Orders (survive offline close/reopen)
export async function saveLocalOpenOrder(order: OpenOrder): Promise<void> {
  const db = await getIdb();
  await db.put('open_orders', order);
}

export async function getLocalOpenOrders(): Promise<OpenOrder[]> {
  const db = await getIdb();
  const all = await db.getAll('open_orders');
  return all.filter((o) => o.status === 'OPEN' || o.status === 'HELD');
}

export async function removeLocalOpenOrder(id: string): Promise<void> {
  const db = await getIdb();
  await db.delete('open_orders', id);
}

export async function replaceLocalOpenOrders(orders: OpenOrder[]): Promise<void> {
  const db = await getIdb();
  const tx = db.transaction('open_orders', 'readwrite');
  const existing = await tx.store.getAll();
  for (const e of existing) {
    if (!e.id.startsWith('local-')) {
      await tx.store.delete(e.id);
    }
  }
  for (const o of orders) {
    await tx.store.put(o);
  }
  await tx.done;
}

// Bounded Sync Logs (max 100 entries so IndexedDB never grows unbounded)
export async function addSyncLog(status: 'SUCCESS' | 'CONFLICT' | 'ERROR', message: string): Promise<void> {
  const db = await getIdb();
  await db.add('sync_logs', {
    timestamp: new Date().toISOString(),
    status,
    message,
  });
  const keys = await db.getAllKeys('sync_logs');
  if (keys.length > 100) {
    const toDelete = keys.slice(0, keys.length - 100);
    const tx = db.transaction('sync_logs', 'readwrite');
    for (const k of toDelete) {
      await tx.store.delete(k);
    }
    await tx.done;
  }
}

export async function getSyncLogs() {
  const db = await getIdb();
  const all = await db.getAll('sync_logs');
  return all.reverse().slice(0, 50);
}

/**
 * Clears non-essential cached UI/sync/order state on logout or user switch
 * while preserving queued offline sales, purchases, and expenditures.
 */
export async function clearNonEssentialSessionCaches(): Promise<void> {
  try {
    const db = await withIdbTimeout(getIdb());
    const tx = db.transaction(['data_cache', 'sync_logs', 'open_orders'], 'readwrite');
    await Promise.all([
      tx.objectStore('data_cache').clear(),
      tx.objectStore('sync_logs').clear(),
      tx.objectStore('open_orders').clear(),
    ]);
    await tx.done;
  } catch {
    // Ignore IndexedDB unavailability in restricted/test environments
  }
}
