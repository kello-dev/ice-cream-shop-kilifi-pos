import { useCallback, useEffect, useState } from 'react';
import { PublicCategory, PublicFlavour, PublicMenuPayload, PublicProduct } from '../types/menu';

const CACHE_KEY = 'kilifi_public_menu_cache_v1';
const CACHE_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

let memoryCache: { payload: PublicMenuPayload; cachedAt: number } | null = null;
let inflightMenuPromise: Promise<PublicMenuPayload> | null = null;

const SAME_ORIGIN_PROXY_HOSTS = new Set(['kilifiicecream.com', 'www.kilifiicecream.com']);

export function getApiBaseUrl(): string {
  // On Cloudflare Pages (*.pages.dev or custom domains), use same-origin /api/public/* Pages Function proxy
  if (typeof window !== 'undefined') {
    const host = window.location.hostname.toLowerCase();
    if (SAME_ORIGIN_PROXY_HOSTS.has(host) || host.endsWith('.pages.dev')) {
      return '';
    }
  }
  const configured = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || '';
  return configured.replace(/\/+$/, '');
}

export function resolveProductImageUrl(imageUrl: string | null | undefined): string {
  if (!imageUrl || typeof imageUrl !== 'string') return '/logo.svg';
  const trimmed = imageUrl.trim();
  if (!trimmed) return '/logo.svg';
  if (trimmed.startsWith('data:image/')) return trimmed;
  if (trimmed.startsWith('/api/public/')) {
    const base = getApiBaseUrl();
    return base ? `${base}${trimmed}` : trimmed;
  }
  if (trimmed.startsWith('/')) {
    // Static /images/* assets are served directly from Cloudflare Pages CDN
    return trimmed;
  }
  return '/logo.svg';
}

function isValidCategory(raw: unknown): raw is PublicCategory {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return typeof c.id === 'string' && typeof c.name === 'string';
}

function isValidFlavour(raw: unknown): raw is PublicFlavour {
  if (!raw || typeof raw !== 'object') return false;
  const f = raw as Record<string, unknown>;
  return typeof f.id === 'string' && typeof f.name === 'string';
}

function isValidProduct(raw: unknown): raw is PublicProduct {
  if (!raw || typeof raw !== 'object') return false;
  const p = raw as Record<string, unknown>;
  return (
    typeof p.id === 'string' &&
    typeof p.name === 'string' &&
    typeof p.category_id === 'string' &&
    typeof p.category_name === 'string' &&
    typeof p.base_price === 'number' &&
    Number.isFinite(p.base_price) &&
    p.base_price >= 0
  );
}

export function parsePublicMenuPayload(raw: unknown): PublicMenuPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.categories) || !Array.isArray(obj.flavours) || !Array.isArray(obj.products)) {
    return null;
  }
  const categories = obj.categories.filter(isValidCategory);
  const flavours = obj.flavours.filter(isValidFlavour);
  const products = obj.products.filter(isValidProduct);
  return {
    categories,
    flavours,
    products,
    generatedAt: typeof obj.generatedAt === 'string' ? obj.generatedAt : new Date().toISOString(),
  };
}

function parseCacheEntry(raw: string | null): { payload: PublicMenuPayload; cachedAt: number } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { payload?: unknown; cachedAt?: number };
    const validated = parsePublicMenuPayload(parsed?.payload);
    if (!validated || typeof parsed?.cachedAt !== 'number') return null;
    return { payload: validated, cachedAt: parsed.cachedAt };
  } catch {
    return null;
  }
}

function readCachedPayload(): { payload: PublicMenuPayload; cachedAt: number } | null {
  if (memoryCache) return memoryCache;

  const storages: Storage[] = [];
  try {
    if (typeof window !== 'undefined' && window.localStorage) storages.push(window.localStorage);
  } catch {
    // ignore storage access errors
  }
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) storages.push(window.sessionStorage);
  } catch {
    // ignore storage access errors
  }

  for (const storage of storages) {
    try {
      const entry = parseCacheEntry(storage.getItem(CACHE_KEY));
      if (entry) {
        memoryCache = entry;
        return entry;
      }
    } catch {
      // ignore storage read errors
    }
  }
  return null;
}

function writeCachedPayload(payload: PublicMenuPayload): void {
  const entry = { payload, cachedAt: Date.now() };
  memoryCache = entry;
  const serialized = JSON.stringify(entry);

  try {
    window.localStorage?.setItem(CACHE_KEY, serialized);
  } catch {
    // fallback to sessionStorage and in-memory cache
  }
  try {
    window.sessionStorage?.setItem(CACHE_KEY, serialized);
  } catch {
    // ignore storage quota failures
  }
}

async function fetchLiveMenuOnce(): Promise<PublicMenuPayload> {
  if (inflightMenuPromise) return inflightMenuPromise;

  inflightMenuPromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/public/menu`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Menu service returned HTTP ${res.status}`);
      }
      const json: unknown = await res.json();
      const parsed = parsePublicMenuPayload(json);
      if (!parsed) {
        throw new Error('Menu service returned an unexpected response format');
      }
      writeCachedPayload(parsed);
      return parsed;
    } finally {
      clearTimeout(timer);
      inflightMenuPromise = null;
    }
  })();

  return inflightMenuPromise;
}

export function usePublicMenu() {
  const initialCache = readCachedPayload();
  const [data, setData] = useState<PublicMenuPayload | null>(initialCache?.payload ?? null);
  const [loading, setLoading] = useState<boolean>(!initialCache);
  const [error, setError] = useState<string | null>(null);
  const [isStaleFallback, setIsStaleFallback] = useState<boolean>(false);

  const load = useCallback(async (force = false) => {
    const cached = readCachedPayload();
    if (!force && cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      setData(cached.payload);
      setLoading(false);
      setError(null);
      setIsStaleFallback(false);
      return;
    }

    if (!cached) {
      setLoading(true);
    }
    setError(null);
    try {
      const parsed = await fetchLiveMenuOnce();
      setData(parsed);
      setIsStaleFallback(false);
    } catch (err: any) {
      const fallback = readCachedPayload();
      if (fallback) {
        setData(fallback.payload);
        setIsStaleFallback(true);
        setError('Live menu temporarily unreachable. Showing recently cached menu.');
      } else {
        setData(null);
        setIsStaleFallback(false);
        setError(
          err?.name === 'AbortError'
            ? 'Menu request timed out. Please try again.'
            : 'Our live menu is temporarily unavailable. Please try again shortly.'
        );
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  return {
    data,
    loading,
    error,
    isStaleFallback,
    refresh: () => load(true),
  };
}
