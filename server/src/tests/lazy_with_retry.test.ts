import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_AT_KEY,
  clearPosShellCachesAndUnregisterSw,
  isChunkLoadError,
  lazyWithRetry,
} from '../../../client/src/utils/lazyWithRetry.js';
import {
  hasPendingAppUpdate,
  setActiveCartItemCount,
  setActiveTransactionBusy,
  setPendingAppUpdate,
} from '../../../client/src/utils/desktopUpdater.js';
import {
  checkForNewVersionAndReloadIfSafe,
  resetVersionCheckThrottleForTests,
} from '../../../client/src/utils/versionCheck.js';

function setupBrowserEnv(opts: { onLine?: boolean; existingReloadAt?: string | null } = {}) {
  const sessionStore = new Map<string, string>();
  if (opts.existingReloadAt) {
    sessionStore.set(CHUNK_RELOAD_AT_KEY, opts.existingReloadAt);
  }
  const localStore = new Map<string, string>([
    ['kilifi_auth_token', 'keep-user-token'],
    ['kilifi_terminal_id', 'T-COUNTER1'],
  ]);
  const cacheStore = new Map<string, string>([
    ['kilifi-pos-old123', 'old-shell'],
    ['kilifi-pos-prev456', 'prev-shell'],
    ['unrelated-other-cache', 'must-stay'],
  ]);
  let reloadCalls = 0;
  const unregisteredScripts: string[] = [];

  const mockRegistrations = [
    {
      scope: 'https://ice-cream-shop-kilifi-pos.onrender.com/',
      active: { scriptURL: 'https://ice-cream-shop-kilifi-pos.onrender.com/sw.js' },
      unregister: async () => {
        unregisteredScripts.push('/sw.js');
        return true;
      },
    },
    {
      scope: 'https://ice-cream-shop-kilifi-pos.onrender.com/other/',
      active: { scriptURL: 'https://ice-cream-shop-kilifi-pos.onrender.com/other-sw.js' },
      unregister: async () => {
        unregisteredScripts.push('/other-sw.js');
        return true;
      },
    },
  ];

  const cacheApi = {
    keys: async () => Array.from(cacheStore.keys()),
    delete: async (k: string) => cacheStore.delete(k),
  };
  (globalThis as any).caches = cacheApi;
  (globalThis as any).window = {
    location: {
      origin: 'https://ice-cream-shop-kilifi-pos.onrender.com',
      reload: () => {
        reloadCalls += 1;
      },
    },
    caches: cacheApi,
    sessionStorage: {
      getItem: (k: string) => sessionStore.get(k) ?? null,
      setItem: (k: string, v: string) => sessionStore.set(k, v),
      removeItem: (k: string) => sessionStore.delete(k),
    },
    localStorage: {
      getItem: (k: string) => localStore.get(k) ?? null,
      setItem: (k: string, v: string) => localStore.set(k, v),
      removeItem: (k: string) => localStore.delete(k),
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      onLine: opts.onLine ?? true,
      serviceWorker: {
        getRegistrations: async () => mockRegistrations,
      },
    },
  });

  return {
    getReloadCalls: () => reloadCalls,
    cacheStore,
    localStore,
    sessionStore,
    unregisteredScripts,
  };
}

function triggerSuspenseInit(lazyComp: any): Promise<any> {
  try {
    return Promise.resolve(lazyComp._init(lazyComp._payload));
  } catch (thrown) {
    // React.lazy throws a pending Thenable on first render; wait on its _result promise
    if (thrown && typeof (thrown as any).then === 'function') {
      return Promise.resolve(thrown);
    }
    if (lazyComp._payload && typeof lazyComp._payload._result?.then === 'function') {
      return lazyComp._payload._result;
    }
    return Promise.reject(thrown);
  }
}

describe('Stale-chunk recovery & Service Worker cache hardening', () => {
  it('1. Stale ShiftsPage chunk triggers targeted POS cache cleanup, SW unregister, and reload', async () => {
    const env = setupBrowserEnv({ onLine: true });
    const ShiftsPage = lazyWithRetry('ShiftsPage', async () => {
      throw new TypeError(
        'Failed to fetch dynamically imported module: https://ice-cream-shop-kilifi-pos.onrender.com/assets/ShiftsPage-CF_Lgyfr.js'
      );
    });

    let settled = false;
    triggerSuspenseInit(ShiftsPage).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(settled).toBe(false);
    expect(env.getReloadCalls()).toBe(1);
    expect(env.cacheStore.has('kilifi-pos-old123')).toBe(false);
    expect(env.cacheStore.has('kilifi-pos-prev456')).toBe(false);
    expect(env.cacheStore.has('unrelated-other-cache')).toBe(true);
    expect(env.unregisteredScripts).toEqual(['/sw.js']);
    expect(env.localStore.get('kilifi_auth_token')).toBe('keep-user-token');
    expect(env.localStore.get('kilifi_terminal_id')).toBe('T-COUNTER1');
    expect(env.sessionStore.get(CHUNK_RELOAD_AT_KEY)).toBeTruthy();
  });

  it('2. Stale UsersPage chunk triggers targeted POS cache cleanup and reload', async () => {
    const env = setupBrowserEnv({ onLine: true });
    const UsersPage = lazyWithRetry('UsersPage', async () => {
      throw new TypeError(
        'Failed to fetch dynamically imported module: https://ice-cream-shop-kilifi-pos.onrender.com/assets/UsersPage-DJWxvI9C.js'
      );
    });

    triggerSuspenseInit(UsersPage);
    await new Promise((r) => setTimeout(r, 30));

    expect(env.getReloadCalls()).toBe(1);
    expect(env.cacheStore.has('kilifi-pos-old123')).toBe(false);
    expect(env.unregisteredScripts).toEqual(['/sw.js']);
  });

  it('3. Repeated chunk failures within cooldown prevent infinite reload loop and allow retry after cooldown', async () => {
    const recentTs = String(Date.now() - 2000);
    const envRecent = setupBrowserEnv({ onLine: true, existingReloadAt: recentTs });
    const ShiftsRecent = lazyWithRetry('ShiftsPage', async () => {
      throw new Error('Failed to fetch dynamically imported module: /assets/ShiftsPage-CF_Lgyfr.js');
    });

    await expect(triggerSuspenseInit(ShiftsRecent)).rejects.toThrow(
      /Failed to fetch dynamically imported module/
    );
    expect(envRecent.getReloadCalls()).toBe(0);
    expect(envRecent.cacheStore.has('kilifi-pos-old123')).toBe(true);

    const expiredTs = String(Date.now() - CHUNK_RELOAD_COOLDOWN_MS - 1000);
    const envExpired = setupBrowserEnv({ onLine: true, existingReloadAt: expiredTs });
    const ShiftsExpired = lazyWithRetry('ShiftsPage', async () => {
      throw new Error('Failed to fetch dynamically imported module: /assets/ShiftsPage-CF_Lgyfr.js');
    });

    triggerSuspenseInit(ShiftsExpired);
    await new Promise((r) => setTimeout(r, 30));
    expect(envExpired.getReloadCalls()).toBe(1);
  });

  it('4. Offline chunk error preserves cached POS shell, localStorage, and does not reload', async () => {
    const env = setupBrowserEnv({ onLine: false });
    const ReportsPage = lazyWithRetry('ReportsPage', async () => {
      throw new Error('Failed to fetch dynamically imported module: /assets/ReportsPage-1234.js');
    });

    await expect(triggerSuspenseInit(ReportsPage)).rejects.toThrow(
      /Failed to fetch dynamically imported module/
    );
    expect(env.getReloadCalls()).toBe(0);
    expect(env.cacheStore.has('kilifi-pos-old123')).toBe(true);
    expect(env.localStore.get('kilifi_auth_token')).toBe('keep-user-token');
    expect(isChunkLoadError(new Error('Failed to fetch dynamically imported module'))).toBe(true);
  });

  it('5. Service Worker install precaches index.html with cache=reload and activate deletes only obsolete kilifi-pos-* caches', async () => {
    const swPath = path.resolve(process.cwd(), '../client/public/sw.js');
    const swCode = fs.readFileSync(swPath, 'utf8');
    const currentCacheName = swCode.match(/const CACHE_NAME = '([^']+)';/)?.[1] || 'kilifi-pos-v1';

    const listeners = new Map<string, (e: any) => void>();
    const addedRequests: Array<{ url: string; cache?: string }> = [];
    const deletedCaches: string[] = [];
    let skipWaitingCalled = false;
    let clientsClaimCalled = false;

    const sandbox = {
      URL,
      Request: class MockRequest {
        url: string;
        cache?: string;
        constructor(url: string, init?: { cache?: string }) {
          this.url = url;
          this.cache = init?.cache;
        }
      },
      Response: class MockResponse {},
      caches: {
        open: async () => ({
          add: async (req: any) => {
            addedRequests.push(
              typeof req === 'string' ? { url: req } : { url: req.url, cache: req.cache }
            );
          },
          put: async () => {},
        }),
        keys: async () => ['kilifi-pos-oldest', 'kilifi-pos-prev', currentCacheName, 'other-app-cache'],
        delete: async (k: string) => {
          deletedCaches.push(k);
          return true;
        },
        match: async () => null,
      },
      fetch: async (url: string) => {
        if (url === '/sw-precache-manifest.json') {
          return { ok: true, json: async () => ['/assets/ShiftsPage-B4E4TWQI.js'] };
        }
        return { ok: false };
      },
      self: {
        location: { origin: 'https://ice-cream-shop-kilifi-pos.onrender.com' },
        addEventListener: (type: string, fn: (e: any) => void) => listeners.set(type, fn),
        skipWaiting: () => {
          skipWaitingCalled = true;
        },
        clients: {
          matchAll: async () => [],
          claim: async () => {
            clientsClaimCalled = true;
          },
        },
      },
      Promise,
      AbortController,
      setTimeout,
      clearTimeout,
    };

    vm.runInNewContext(swCode, sandbox);

    let installPromise: Promise<void> = Promise.resolve();
    listeners.get('install')!({
      waitUntil: (p: Promise<void>) => {
        installPromise = p;
      },
    });
    await installPromise;

    const indexReq = addedRequests.find((r) => r.url === '/index.html');
    expect(indexReq).toBeTruthy();
    expect(indexReq?.cache).toBe('reload');
    expect(addedRequests.some((r) => r.url === '/assets/ShiftsPage-B4E4TWQI.js')).toBe(true);
    expect(skipWaitingCalled).toBe(true);

    let activatePromise: Promise<void> = Promise.resolve();
    listeners.get('activate')!({
      waitUntil: (p: Promise<void>) => {
        activatePromise = p;
      },
    });
    await activatePromise;

    expect(deletedCaches).toEqual(['kilifi-pos-oldest']);
    expect(clientsClaimCalled).toBe(true);
    expect(typeof clearPosShellCachesAndUnregisterSw).toBe('function');
  });

  it('6. Service Worker activate preserves previous kilifi-pos-* caches even when a single client tab is open', async () => {
    const swPath = path.resolve(process.cwd(), '../client/public/sw.js');
    const swCode = fs.readFileSync(swPath, 'utf8');
    const currentCacheName = swCode.match(/const CACHE_NAME = '([^']+)';/)?.[1] || 'kilifi-pos-v1';

    const listeners = new Map<string, (e: any) => void>();
    const deletedCaches: string[] = [];

    const sandbox = {
      URL,
      Request: class MockRequest {
        url: string;
        constructor(url: string) {
          this.url = url;
        }
      },
      Response: class MockResponse {},
      caches: {
        open: async () => ({ add: async () => {}, put: async () => {} }),
        keys: async () => [currentCacheName, 'kilifi-pos-old'],
        delete: async (k: string) => {
          deletedCaches.push(k);
          return true;
        },
        match: async () => null,
      },
      fetch: async () => ({ ok: false }),
      self: {
        location: { origin: 'https://ice-cream-shop-kilifi-pos.onrender.com' },
        addEventListener: (type: string, fn: (e: any) => void) => listeners.set(type, fn),
        skipWaiting: () => {},
        clients: {
          matchAll: async () => [{ id: 'single-open-tab' }],
          claim: async () => {},
        },
      },
      Promise,
      AbortController,
      setTimeout,
      clearTimeout,
    };

    vm.runInNewContext(swCode, sandbox);
    let activatePromise: Promise<void> = Promise.resolve();
    listeners.get('activate')!({
      waitUntil: (p: Promise<void>) => {
        activatePromise = p;
      },
    });
    await activatePromise;

    expect(deletedCaches).toEqual([]);
  });

  it('7. versionCheck never reloads during active cart or pending payment, and reloads safely when idle', async () => {
    const env = setupBrowserEnv({ onLine: true });
    (globalThis as any).sessionStorage = (globalThis as any).window.sessionStorage;
    (globalThis as any).document = {
      querySelectorAll: () => [
        { getAttribute: () => '/assets/index-OLD12345.js' },
      ],
    };
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async () =>
      new Response(
        JSON.stringify({ version: 'newhash123', entryScript: '/assets/index-NEW67890.js' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );

    try {
      setActiveCartItemCount(2);
      expect(await checkForNewVersionAndReloadIfSafe(true)).toBe(false);
      expect(env.getReloadCalls()).toBe(0);

      setActiveCartItemCount(0);
      setActiveTransactionBusy(true);
      expect(await checkForNewVersionAndReloadIfSafe(true)).toBe(false);
      expect(env.getReloadCalls()).toBe(0);

      setActiveTransactionBusy(false);
      expect(await checkForNewVersionAndReloadIfSafe(true)).toBe(true);
      expect(env.getReloadCalls()).toBe(1);
      expect(env.cacheStore.has('kilifi-pos-old123')).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      delete (globalThis as any).document;
      delete (globalThis as any).sessionStorage;
    }
  });

  it('8. lazyWithRetry defers refresh and preserves caches when an active cart or payment is in progress', async () => {
    const env = setupBrowserEnv({ onLine: true });
    (globalThis as any).sessionStorage = (globalThis as any).window.sessionStorage;
    try {
      setActiveCartItemCount(1);
      setPendingAppUpdate(false);

      const ShiftsBusy = lazyWithRetry('ShiftsPage', async () => {
        throw new Error('Failed to fetch dynamically imported module: /assets/ShiftsPage-CF_Lgyfr.js');
      });

      await assertRejectsLike(triggerSuspenseInit(ShiftsBusy));
      expect(env.getReloadCalls()).toBe(0);
      expect(env.cacheStore.has('kilifi-pos-old123')).toBe(true);
      expect(hasPendingAppUpdate()).toBe(true);
    } finally {
      setActiveCartItemCount(0);
      setPendingAppUpdate(false);
      delete (globalThis as any).sessionStorage;
    }
  });

  it('9. versionCheck throttles route-transition checks to avoid unnecessary network requests', async () => {
    setupBrowserEnv({ onLine: true });
    (globalThis as any).sessionStorage = (globalThis as any).window.sessionStorage;
    (globalThis as any).document = {
      querySelectorAll: () => [{ getAttribute: () => '/assets/index-SAME.js' }],
    };
    resetVersionCheckThrottleForTests();

    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({ version: 'same', entryScript: '/assets/index-SAME.js' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    try {
      await checkForNewVersionAndReloadIfSafe(false);
      await checkForNewVersionAndReloadIfSafe(false);
      await checkForNewVersionAndReloadIfSafe(false);
      expect(fetchCount).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
      delete (globalThis as any).document;
      delete (globalThis as any).sessionStorage;
    }
  });
});

async function assertRejectsLike(p: Promise<unknown>) {
  await expect(p).rejects.toThrow(/Failed to fetch dynamically imported module/);
}
