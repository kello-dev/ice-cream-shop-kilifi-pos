import React, { createContext, useContext, useEffect, useState } from 'react';
import { apiRequest, getAuthToken, getTerminalId, setAuthToken } from '../api/client';
import { User } from '../types';

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  authMode: 'ONLINE' | 'OFFLINE_CACHED';
  offlineExpiresAt: string | null;
  login: (username: string, password: string) => Promise<User>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const CACHED_USER_KEY = 'kilifi_cached_user';
const AUTH_META_KEY = 'kilifi_auth_meta';
const MAX_OFFLINE_SESSION_MS = 24 * 60 * 60 * 1000;

function parseJwtExpMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(base64));
    return typeof json.exp === 'number' ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

function computeOfflineExpiry(token: string): string {
  const now = Date.now();
  const jwtExp = parseJwtExpMs(token);
  const maxOffline = now + MAX_OFFLINE_SESSION_MS;
  const expiresMs = jwtExp ? Math.min(jwtExp, maxOffline) : maxOffline;
  return new Date(expiresMs).toISOString();
}

function isOfflineSessionValid(): { valid: boolean; expiresAt: string | null } {
  const token = getAuthToken();
  if (!token) return { valid: false, expiresAt: null };
  const jwtExp = parseJwtExpMs(token);
  if (jwtExp && Date.now() >= jwtExp) {
    return { valid: false, expiresAt: new Date(jwtExp).toISOString() };
  }
  try {
    const rawMeta = localStorage.getItem(AUTH_META_KEY);
    if (!rawMeta) return { valid: false, expiresAt: null };
    const meta = JSON.parse(rawMeta) as { offlineExpiresAt?: string };
    if (!meta.offlineExpiresAt) return { valid: false, expiresAt: null };
    if (Date.now() >= new Date(meta.offlineExpiresAt).getTime()) {
      return { valid: false, expiresAt: meta.offlineExpiresAt };
    }
    return { valid: true, expiresAt: meta.offlineExpiresAt };
  } catch {
    return { valid: false, expiresAt: null };
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(() => {
    try {
      const check = isOfflineSessionValid();
      if (!check.valid) return null;
      const raw = localStorage.getItem(CACHED_USER_KEY);
      return raw ? (JSON.parse(raw) as User) : null;
    } catch {
      return null;
    }
  });
  const [loading, setLoading] = useState(true);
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
        localStorage.removeItem(CACHED_USER_KEY);
        localStorage.removeItem(AUTH_META_KEY);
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
      .catch(() => {
        if (navigator.onLine) {
          setAuthToken(null);
          localStorage.removeItem(CACHED_USER_KEY);
          localStorage.removeItem(AUTH_META_KEY);
          setUser(null);
          setOfflineExpiresAt(null);
        } else {
          const check = isOfflineSessionValid();
          if (!check.valid) {
            setAuthToken(null);
            localStorage.removeItem(CACHED_USER_KEY);
            localStorage.removeItem(AUTH_META_KEY);
            setUser(null);
          } else {
            setAuthMode('OFFLINE_CACHED');
          }
        }
      })
      .finally(() => setLoading(false));
  }, []);

  const login = async (username: string, password: string) => {
    const res = await apiRequest<{ token: string; user: User }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username,
        password,
        terminalId: getTerminalId(),
      }),
    });
    const expIso = computeOfflineExpiry(res.token);
    setAuthToken(res.token);
    localStorage.setItem(CACHED_USER_KEY, JSON.stringify(res.user));
    localStorage.setItem(
      AUTH_META_KEY,
      JSON.stringify({ cachedAt: new Date().toISOString(), offlineExpiresAt: expIso })
    );
    setUser(res.user);
    setAuthMode('ONLINE');
    setOfflineExpiresAt(expIso);
    return res.user;
  };

  const logout = () => {
    if (navigator.onLine && getAuthToken()) {
      apiRequest('/auth/logout', { method: 'POST' }).catch(() => {});
    }
    setAuthToken(null);
    localStorage.removeItem(CACHED_USER_KEY);
    localStorage.removeItem(AUTH_META_KEY);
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
