import { ComponentType, lazy } from 'react';

const RELOAD_PREFIX = 'kilifi_chunk_reload_';

function isChunkLoadError(err: unknown): boolean {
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
 * Wraps React.lazy so stale-chunk failures after a deployment trigger one
 * automatic page reload (when online) instead of crashing into ErrorBoundary.
 */
export function lazyWithRetry<T extends ComponentType<any>>(
  key: string,
  factory: () => Promise<{ default: T }>
) {
  return lazy(async () => {
    const storageKey = `${RELOAD_PREFIX}${key}`;
    try {
      const mod = await factory();
      try {
        window.sessionStorage?.removeItem(storageKey);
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
        let alreadyReloaded = false;
        try {
          alreadyReloaded = window.sessionStorage?.getItem(storageKey) === '1';
          if (!alreadyReloaded) {
            window.sessionStorage?.setItem(storageKey, '1');
            window.location.reload();
            return new Promise<{ default: T }>(() => {});
          }
        } catch {
          // if sessionStorage is unavailable, do not risk an infinite reload loop
        }
      }
      throw err;
    }
  });
}
