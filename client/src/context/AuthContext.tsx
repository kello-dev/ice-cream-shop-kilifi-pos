import React, { createContext, useContext, useEffect, useState } from 'react';
import { apiRequest, getAuthToken, getTerminalId, setAuthToken } from '../api/client';
import { User } from '../types';

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<User>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const CACHED_USER_KEY = 'kilifi_cached_user';

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(() => {
    try {
      const raw = localStorage.getItem(CACHED_USER_KEY);
      return raw ? (JSON.parse(raw) as User) : null;
    } catch {
      return null;
    }
  });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const token = getAuthToken();
    if (!token) {
      setLoading(false);
      return;
    }

    if (!navigator.onLine && user) {
      setLoading(false);
      return;
    }

    apiRequest<{ user: User }>('/auth/me')
      .then((res) => {
        setUser(res.user);
        localStorage.setItem(CACHED_USER_KEY, JSON.stringify(res.user));
      })
      .catch(() => {
        if (navigator.onLine) {
          setAuthToken(null);
          localStorage.removeItem(CACHED_USER_KEY);
          setUser(null);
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
    setAuthToken(res.token);
    localStorage.setItem(CACHED_USER_KEY, JSON.stringify(res.user));
    setUser(res.user);
    return res.user;
  };

  const logout = () => {
    setAuthToken(null);
    localStorage.removeItem(CACHED_USER_KEY);
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
