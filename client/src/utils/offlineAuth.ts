import { User } from '../types';

export const CACHED_USER_KEY = 'kilifi_cached_user';
export const AUTH_META_KEY = 'kilifi_auth_meta';
export const LAST_SYNC_OK_KEY = 'kilifi_last_sync_ok_at';

export interface JwtClaims {
  sub?: string;
  role?: User['role'];
  expMs: number | null;
}

export function parseJwtClaims(token: string): JwtClaims {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return { expMs: null };
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(base64));
    return {
      sub: typeof json.sub === 'string' ? json.sub : undefined,
      role:
        json.role === 'ADMIN' || json.role === 'MANAGER' || json.role === 'CASHIER'
          ? json.role
          : undefined,
      expMs: typeof json.exp === 'number' ? json.exp * 1000 : null,
    };
  } catch {
    return { expMs: null };
  }
}

export function clearClientSessionStorage(clearIdbCaches?: () => Promise<void> | void): void {
  localStorage.removeItem(CACHED_USER_KEY);
  localStorage.removeItem(AUTH_META_KEY);
  localStorage.removeItem(LAST_SYNC_OK_KEY);
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (
        k &&
        (k.startsWith('kilifi_cart_') ||
          k.startsWith('kilifi_active_cart_') ||
          k.startsWith('kilifi_recent_receipts_') ||
          k.startsWith('kilifi_prepared_whatsapp_receipts'))
      ) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k);
    }
  } catch {
    // ignore storage iteration errors
  }
  if (clearIdbCaches) {
    void clearIdbCaches();
  }
}

export function readVerifiedCachedUser(token: string): User | null {
  const claims = parseJwtClaims(token);
  if (!claims.sub || !claims.role) return null;
  try {
    const raw = localStorage.getItem(CACHED_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as User;
    // Reject tampered cached user JSON that does not match JWT subject/role
    if (!parsed || parsed.id !== claims.sub || parsed.role !== claims.role) {
      return null;
    }
    // Never grant elevated capability flags to a CASHIER in cached offline UI state
    if (claims.role === 'CASHIER') {
      return {
        ...parsed,
        role: 'CASHIER',
        can_manage_products: false,
        can_manage_inventory: false,
        can_authorize_discounts: false,
        can_manage_recipes: false,
        can_manage_suppliers_purchases: false,
        can_manage_shifts: false,
      };
    }
    return { ...parsed, role: claims.role };
  } catch {
    return null;
  }
}
