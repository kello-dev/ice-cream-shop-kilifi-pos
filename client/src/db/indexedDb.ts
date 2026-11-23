import { openDB, DBSchema, IDBPDatabase } from 'idb';
import { Category, Flavour, PendingOfflineSale, Product, ShopSettings } from '../types';

interface KilifiPosDB extends DBSchema {
  catalog_cache: {
    key: string;
    value: {
      id: string;
      categories: Category[];
      flavours: Flavour[];
      products: Product[];
      settings: ShopSettings;
      updatedAt: string;
    };
  };
  pending_sales: {
    key: string;
    value: PendingOfflineSale;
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
    dbPromise = openDB<KilifiPosDB>('kilifi-pos-db', 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('catalog_cache')) {
          db.createObjectStore('catalog_cache', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('pending_sales')) {
          db.createObjectStore('pending_sales', { keyPath: 'clientTxId' });
        }
        if (!db.objectStoreNames.contains('sync_logs')) {
          db.createObjectStore('sync_logs', { keyPath: 'id', autoIncrement: true });
        }
      },
    });
  }
  return dbPromise;
}

export async function saveCatalogCache(data: {
  categories: Category[];
  flavours: Flavour[];
  products: Product[];
  settings: ShopSettings;
}): Promise<void> {
  const db = await getIdb();
  await db.put('catalog_cache', {
    id: 'current',
    ...data,
    updatedAt: new Date().toISOString(),
  });
}

export async function loadCatalogCache() {
  const db = await getIdb();
  return db.get('catalog_cache', 'current');
}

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

export async function markOfflineSaleError(clientTxId: string, error: string): Promise<void> {
  const db = await getIdb();
  const existing = await db.get('pending_sales', clientTxId);
  if (existing) {
    existing.syncStatus = 'ERROR';
    existing.lastError = error;
    await db.put('pending_sales', existing);
  }
}

export async function addSyncLog(status: 'SUCCESS' | 'CONFLICT' | 'ERROR', message: string): Promise<void> {
  const db = await getIdb();
  await db.add('sync_logs', {
    timestamp: new Date().toISOString(),
    status,
    message,
  });
}

export async function getSyncLogs() {
  const db = await getIdb();
  const all = await db.getAll('sync_logs');
  return all.reverse().slice(0, 30);
}
