import React, { createContext, useContext, useEffect, useState } from 'react';
import { ApiError, apiRequest, getAuthToken, getTerminalId, registerUnauthorizedHandler, setAuthToken } from '../api/client';
import { clearNonEssentialSessionCaches } from '../db/indexedDb';
import { User } from '../types';
import {
  AUTH_META_KEY,
  CACHED_USER_KEY,
  clearClientSessionStorage as clearStorageKeys,
  parseJwtClaims,
  readVerifiedCachedUser,
} from '../utils/offlineAuth';

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  authMode: 'ONLINE' | 'OFFLINE_CACHED';
  offlineExpiresAt: string | null;
  login: (username: string, password: string) => Promise<User>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const MAX_OFFLINE_SESSION_MS = 24 * 60 * 60 * 1000;
export const LOGIN_TIMEOUT_MS = 65000;

function clearClientSessionStorage(): void {
  clearStorageKeys(clearNonEssentialSessionCaches);
}

function computeOfflineExpiry(token: string): string {
  const now = Date.now();
  const jwtExp = parseJwtClaims(token).expMs;
  const maxOffline = now + MAX_OFFLINE_SESSION_MS;
  const expiresMs = jwtExp ? Math.min(jwtExp, maxOffline) : maxOffline;
  return new Date(expiresMs).toISOString();
}

function isOfflineSessionValid(): { valid: boolean; expiresAt: string | null } {
  const token = getAuthToken();
  if (!token) return { valid: false, expiresAt: null };
  const claims = parseJwtClaims(token);
  if (claims.expMs && Date.now() >= claims.expMs) {
    return { valid: false, expiresAt: new Date(claims.expMs).toISOString() };
  }
  if (!claims.sub || !claims.role) {
    return { valid: false, expiresAt: null };
  }
  try {
    const rawMeta = localStorage.getItem(AUTH_META_KEY);
    if (!rawMeta) return { valid: false, expiresAt: null };
    const meta = JSON.parse(rawMeta) as { offlineExpiresAt?: string };
    if (!meta.offlineExpiresAt) return { valid: false, expiresAt: null };
    if (Date.now() >= new Date(meta.offlineExpiresAt).getTime()) {
      return { valid: false, expiresAt: meta.offlineExpiresAt };
    }
    if (!readVerifiedCachedUser(token)) {
      return { valid: false, expiresAt: null };
    }
    return { valid: true, expiresAt: meta.offlineExpiresAt };
  } catch {
    return { valid: false, expiresAt: null };
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(() => {
    try {
      const token = getAuthToken();
      if (!token) return null;
      const check = isOfflineSessionValid();
      if (!check.valid) return null;
      return readVerifiedCachedUser(token);
    } catch {
      return null;
    }
  });
  const [loading, setLoading] = useState(() => {
    try {
      const token = getAuthToken();
      if (!token) return false;
      const check = isOfflineSessionValid();
      if (check.valid && readVerifiedCachedUser(token)) return false;
      return true;
    } catch {
      return true;
    }
  });
  const [authMode, setAuthMode] = useState<'ONLINE' | 'OFFLINE_CACHED'>(
    navigator.onLine ? 'ONLINE' : 'OFFLINE_CACHED'
  );
  const [offlineExpiresAt, setOfflineExpiresAt] = useState<string | null>(() => {
    try {
      const raw = localStorage.getItem(AUTH_META_KEY);
      return raw ? (JSON.parse(raw).offlineExpiresAt ?? null) : null;
    } catch {
      return null;
    }
  });

  useEffect(() => {
    registerUnauthorizedHandler(() => {
      setAuthToken(null);
      clearClientSessionStorage();
      setUser(null);
      setOfflineExpiresAt(null);
    });
    return () => registerUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    const token = getAuthToken();
    if (!token) {
      localStorage.removeItem(CACHED_USER_KEY);
      localStorage.removeItem(AUTH_META_KEY);
      setUser(null);
      setLoading(false);
      return;
    }

    if (!navigator.onLine) {
      const check = isOfflineSessionValid();
      if (!check.valid) {
        setAuthToken(null);
        clearClientSessionStorage();
        setUser(null);
        setOfflineExpiresAt(null);
      } else {
        setAuthMode('OFFLINE_CACHED');
        setOfflineExpiresAt(check.expiresAt);
      }
      setLoading(false);
      return;
    }

    apiRequest<{ user: User }>('/auth/me')
      .then((res) => {
        const expIso = computeOfflineExpiry(token);
        setUser(res.user);
        setAuthMode('ONLINE');
        setOfflineExpiresAt(expIso);
        localStorage.setItem(CACHED_USER_KEY, JSON.stringify(res.user));
        localStorage.setItem(
          AUTH_META_KEY,
          JSON.stringify({ cachedAt: new Date().toISOString(), offlineExpiresAt: expIso })
        );
      })
      .catch((err) => {
        const isAuthRejected =
          err instanceof ApiError && (err.status === 401 || err.status === 403);
        if (isAuthRejected) {
          setAuthToken(null);
          clearClientSessionStorage();
          setUser(null);
          setOfflineExpiresAt(null);
        } else {
          const check = isOfflineSessionValid();
          if (!check.valid) {
            setAuthToken(null);
            clearClientSessionStorage();
            setUser(null);
            setOfflineExpiresAt(null);
          } else {
            setAuthMode('OFFLINE_CACHED');
          }
        }
      })
      .finally(() => setLoading(false));
  }, []);

  const login = async (username: string, password: string) => {
    const previousRaw = localStorage.getItem(CACHED_USER_KEY);
    let previousUserId: string | null = null;
    try {
      previousUserId = previousRaw ? (JSON.parse(previousRaw) as { id?: string }).id ?? null : null;
    } catch {
      previousUserId = null;
    }

    let res: { token: string; user: User; offlineAuth?: boolean; offlineMode?: boolean };
    try {
      res = await apiRequest<{ token: string; user: User }>('/auth/login', {
        method: 'POST',
        timeoutMs: LOGIN_TIMEOUT_MS,
        body: JSON.stringify({
          username,
          password,
          terminalId: getTerminalId(),
        }),
      });
    } catch (primaryErr) {
      const isCentralUnreachable =
        primaryErr instanceof ApiError && primaryErr.code === 'CENTRAL_UNREACHABLE';
      if (!isCentralUnreachable) {
        if (getAuthToken() && !isOfflineSessionValid().valid) {
          setAuthToken(null);
          clearClientSessionStorage();
          setUser(null);
          setOfflineExpiresAt(null);
        }
        throw primaryErr;
      }

      // Only when Central is genuinely unreachable, fall back to device-bound offline login
      try {
        const status = await apiRequest<{ hybridMode: boolean; enrolled: boolean }>('/hybrid/status');
        if (!status.hybridMode || !status.enrolled) {
          throw primaryErr;
        }
        res = await apiRequest<{ token: string; user: User; offlineAuth?: boolean; offlineMode?: boolean }>('/hybrid/offline-login', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
      } catch (offlineErr) {
        if (getAuthToken() && !isOfflineSessionValid().valid) {
          setAuthToken(null);
          clearClientSessionStorage();
          setUser(null);
          setOfflineExpiresAt(null);
        }
        throw offlineErr instanceof ApiError ? offlineErr : primaryErr;
      }
    }

    if (previousUserId && previousUserId !== res.user.id) {
      // Clear previous cashier's cart and cached UI state on user switch while preserving pending offline queue
      clearClientSessionStorage();
    }

    const expIso = computeOfflineExpiry(res.token);
    setAuthToken(res.token);
    localStorage.setItem(CACHED_USER_KEY, JSON.stringify(res.user));
    localStorage.setItem(
      AUTH_META_KEY,
      JSON.stringify({ cachedAt: new Date().toISOString(), offlineExpiresAt: expIso })
    );
    setUser(res.user);
    setAuthMode(res.offlineAuth || res.offlineMode ? 'OFFLINE_CACHED' : 'ONLINE');
    setOfflineExpiresAt(expIso);
    return res.user;
  };

  const logout = () => {
    if (navigator.onLine && getAuthToken()) {
      apiRequest('/auth/logout', { method: 'POST' }).catch(() => {});
    }
    setAuthToken(null);
    clearClientSessionStorage();
    setUser(null);
    setOfflineExpiresAt(null);
  };

  return (
    <AuthContext.Provider value={{ user, loading, authMode, offlineExpiresAt, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
