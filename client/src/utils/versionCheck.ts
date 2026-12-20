import { isPosTransactionBusy, setPendingAppUpdate } from './desktopUpdater';
import {
  CHUNK_RELOAD_AT_KEY,
  CHUNK_RELOAD_COOLDOWN_MS,
  clearPosShellCachesAndUnregisterSw,
} from './lazyWithRetry';

export interface VersionManifest {
  version: string;
  entryScript?: string | null;
  builtAt?: string;
}

const VERSION_CHECK_THROTTLE_MS = 120_000;
let lastVersionCheckAt = 0;

export function resetVersionCheckThrottleForTests(): void {
  lastVersionCheckAt = 0;
}

export function getLoadedEntryScript(): string | null {
  if (typeof document === 'undefined') return null;
  const scripts = Array.from(document.querySelectorAll('script[src]'));
  for (const s of scripts) {
    const src = s.getAttribute('src') || '';
    if (/\/assets\/index-[^/]+\.js$/i.test(src)) {
      return src;
    }
  }
  return null;
}

export function canSafelyAutoReload(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  if (isPosTransactionBusy()) return false;
  try {
    const lastReloadAt = Number(window.sessionStorage?.getItem(CHUNK_RELOAD_AT_KEY) || '0');
    if (Number.isFinite(lastReloadAt) && lastReloadAt > 0 && Date.now() - lastReloadAt < CHUNK_RELOAD_COOLDOWN_MS) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

export async function checkForNewVersionAndReloadIfSafe(force = false): Promise<boolean> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;

  const now = Date.now();
  if (!force && now - lastVersionCheckAt < VERSION_CHECK_THROTTLE_MS) {
    return false;
  }
  lastVersionCheckAt = now;

  const loadedEntry = getLoadedEntryScript();
  if (!loadedEntry) return false;

  try {
    const res = await fetch('/version.json', { cache: 'no-store' });
    if (!res.ok) return false;
    const manifest = (await res.json()) as VersionManifest;
    if (!manifest?.entryScript || manifest.entryScript === loadedEntry) {
      return false;
    }
    if (isPosTransactionBusy()) {
      setPendingAppUpdate(true);
      return false;
    }
    if (!canSafelyAutoReload()) {
      return false;
    }
    setPendingAppUpdate(false);
    try {
      window.sessionStorage?.setItem(CHUNK_RELOAD_AT_KEY, String(Date.now()));
    } catch {
      return false;
    }
    await clearPosShellCachesAndUnregisterSw();
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}
