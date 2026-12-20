import { type ComponentType, lazy } from 'react';
import { isPosTransactionBusy, setPendingAppUpdate } from './desktopUpdater';

export const CHUNK_RELOAD_AT_KEY = 'kilifi_chunk_reload_at';
export const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    /Failed to fetch dynamically imported module/i.test(msg) ||
    /Importing a module script failed/i.test(msg) ||
    /error loading dynamically imported module/i.test(msg) ||
    /ChunkLoadError/i.test(msg) ||
    /Loading chunk [\w-]+ failed/i.test(msg)
  );
}

/**
 * Clears only obsolete POS application-shell caches (kilifi-pos-*) and
 * unregisters only this app's own /sw.js Service Worker registrations.
 * Never touches IndexedDB, localStorage, SQLite, or business data.
 */
export async function clearPosShellCachesAndUnregisterSw(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      const posOrigin = window.location.origin;
      const ownRegs = regs.filter((reg) => {
        const scriptUrl =
          reg.active?.scriptURL || reg.waiting?.scriptURL || reg.installing?.scriptURL || '';
        if (scriptUrl) {
          try {
            const parsed = new URL(scriptUrl);
            return parsed.origin === posOrigin && parsed.pathname === '/sw.js';
          } catch {
            return false;
          }
        }
        try {
          return new URL(reg.scope).origin === posOrigin;
        } catch {
          return false;
        }
      });
      await Promise.allSettled(ownRegs.map((r) => r.unregister()));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.allSettled(
        keys.filter((k) => k.startsWith('kilifi-pos-')).map((k) => caches.delete(k))
      );
    }
  } catch {
    // Ignore cleanup errors so recovery reload can still proceed
  }
}

/**
 * Wraps React.lazy so stale-chunk failures after a deployment clear obsolete
 * POS shell caches and trigger a cooldown-guarded page reload (when online)
 * instead of trapping the user on an old cached index.html.
 */
export function lazyWithRetry<T extends ComponentType<any>>(
  _key: string,
  factory: () => Promise<{ default: T }>
) {
  return lazy(async () => {
    try {
      const mod = await factory();
      try {
        window.sessionStorage?.removeItem(CHUNK_RELOAD_AT_KEY);
      } catch {
        // ignore storage errors
      }
      return mod;
    } catch (err) {
      const canReload =
        typeof window !== 'undefined' &&
        (typeof navigator === 'undefined' || navigator.onLine !== false) &&
        isChunkLoadError(err);

      if (canReload) {
        if (isPosTransactionBusy()) {
          setPendingAppUpdate(true);
          throw err;
        }
        let shouldReload = false;
        try {
          const lastReloadAt = Number(window.sessionStorage?.getItem(CHUNK_RELOAD_AT_KEY) || '0');
          if (!Number.isFinite(lastReloadAt) || Date.now() - lastReloadAt >= CHUNK_RELOAD_COOLDOWN_MS) {
            window.sessionStorage?.setItem(CHUNK_RELOAD_AT_KEY, String(Date.now()));
            shouldReload = true;
          }
        } catch {
          // If sessionStorage is unavailable, do not risk an infinite reload loop
          shouldReload = false;
        }
        if (shouldReload) {
          await clearPosShellCachesAndUnregisterSw();
          window.location.reload();
          return new Promise<{ default: T }>(() => {});
        }
      }
      throw err;
    }
  });
}
