const API_BASE = import.meta.env.VITE_API_URL || '/api';

export function getTerminalId(): string {
  let id = localStorage.getItem('kilifi_terminal_id');
  if (!id) {
    id = `T-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    localStorage.setItem('kilifi_terminal_id', id);
  }
  return id;
}

export function getAuthToken(): string | null {
  return localStorage.getItem('kilifi_auth_token');
}

export function setAuthToken(token: string | null): void {
  if (token) {
    localStorage.setItem('kilifi_auth_token', token);
  } else {
    localStorage.removeItem('kilifi_auth_token');
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

export async function apiRequest<T = any>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getAuthToken();
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  headers.set('X-Terminal-Id', getTerminalId());

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (!res.ok) {
    let errorMessage = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data?.error) errorMessage = data.error;
    } catch {
      // ignore json parse error
    }
    throw new ApiError(res.status, errorMessage);
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return res.json() as Promise<T>;
  }
  return res.text() as unknown as Promise<T>;
}
