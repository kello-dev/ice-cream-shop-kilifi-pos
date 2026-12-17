import { useCallback, useEffect, useState } from 'react';
import { PublicCategory, PublicFlavour, PublicMenuPayload, PublicProduct } from '../types/menu';

const CACHE_KEY = 'kilifi_public_menu_cache_v1';
const CACHE_TTL_MS = 60_000;

let memoryCache: { payload: PublicMenuPayload; cachedAt: number } | null = null;

export function getApiBaseUrl(): string {
  const configured = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || '';
  return configured.replace(/\/+$/, '');
}

export function resolveProductImageUrl(imageUrl: string | null | undefined): string {
  if (!imageUrl || typeof imageUrl !== 'string') return '/logo.svg';
  const trimmed = imageUrl.trim();
  if (!trimmed) return '/logo.svg';
  if (trimmed.startsWith('data:image/')) return trimmed;
  if (trimmed.startsWith('/')) {
    // Static /images/products/* assets exist locally in website/public and also on POS origin
    const base = getApiBaseUrl();
    return base ? `${base}${trimmed}` : trimmed;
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

function readCachedPayload(): { payload: PublicMenuPayload; cachedAt: number } | null {
  if (memoryCache) return memoryCache;
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { payload?: unknown; cachedAt?: number };
    const validated = parsePublicMenuPayload(parsed?.payload);
    if (!validated || typeof parsed?.cachedAt !== 'number') return null;
    memoryCache = { payload: validated, cachedAt: parsed.cachedAt };
    return memoryCache;
  } catch {
    return null;
  }
}

function writeCachedPayload(payload: PublicMenuPayload): void {
  const entry = { payload, cachedAt: Date.now() };
  memoryCache = entry;
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(entry));
  } catch {
    // ignore storage quota failures
  }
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

    setLoading(true);
    setError(null);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      const res = await fetch(`${getApiBaseUrl()}/api/public/menu`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        throw new Error(`Menu service returned HTTP ${res.status}`);
      }
      const json: unknown = await res.json();
      const parsed = parsePublicMenuPayload(json);
      if (!parsed) {
        throw new Error('Menu service returned an unexpected response format');
      }

      writeCachedPayload(parsed);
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
