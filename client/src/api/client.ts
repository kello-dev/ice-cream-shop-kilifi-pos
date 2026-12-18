const API_BASE = import.meta.env.VITE_API_URL || '/api';

export function getTerminalId(): string {
  let id = localStorage.getItem('kilifi_terminal_id');
  if (!id) {
    id = `T-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    localStorage.setItem('kilifi_terminal_id', id);
  }
  return id;
}

let unauthorizedHandler: (() => void) | null = null;

export function registerUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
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
    message: string,
    public code?: string
  ) {
    super(message);
  }
}

export interface ApiRequestOptions extends RequestInit {
  timeoutMs?: number;
}

const DEFAULT_API_TIMEOUT_MS = 15000;

export async function apiRequest<T = any>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  const { timeoutMs: customTimeoutMs, ...fetchOptions } = options;
  const token = getAuthToken();
  const headers = new Headers(fetchOptions.headers || {});
  if (!headers.has('Content-Type') && !(fetchOptions.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  headers.set('X-Terminal-Id', getTerminalId());

  const controller = new AbortController();
  const timeoutMs =
    typeof customTimeoutMs === 'number' && customTimeoutMs > 0
      ? customTimeoutMs
      : DEFAULT_API_TIMEOUT_MS;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  if (fetchOptions.signal) {
    if (fetchOptions.signal.aborted) {
      controller.abort();
    } else {
      fetchOptions.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(
        0,
        'The POS server took too long to respond. Please check your connection and try again.',
        'REQUEST_TIMEOUT'
      );
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new ApiError(
        0,
        'You appear to be offline. Please reconnect to the network and try again.',
        'NETWORK_OFFLINE'
      );
    }
    throw new ApiError(
      0,
      'Unable to reach the POS server. Check that the backend is running and network/CORS settings allow access.',
      'NETWORK_ERROR'
    );
  } finally {
    clearTimeout(timeoutId);
  }

  if (!res.ok) {
    let serverMessage = '';
    let serverCode: string | undefined;
    try {
      const data = await res.json();
      if (data?.error) serverMessage = data.error;
      if (data?.code) serverCode = String(data.code);
    } catch {
      // ignore json parse error
    }

    if (res.status === 401) {
      if (path !== '/auth/login' && unauthorizedHandler) {
        unauthorizedHandler();
      }
      throw new ApiError(401, serverMessage || 'Your session has expired. Please sign in again.', serverCode);
    }
    if (res.status === 403) {
      throw new ApiError(
        403,
        serverMessage || 'Permission denied. Your account is not authorised for this action.',
        serverCode
      );
    }
    if (res.status === 400 || res.status === 422) {
      throw new ApiError(
        res.status,
        serverMessage || 'Invalid request details. Please check your input and try again.',
        serverCode
      );
    }
    if (res.status === 409) {
      throw new ApiError(
        409,
        serverMessage || 'Duplicate or conflicting request. Please refresh and verify.',
        serverCode
      );
    }
    if (res.status >= 500) {
      throw new ApiError(
        res.status,
        serverMessage || 'A server or database error occurred. Please try again.',
        serverCode
      );
    }

    throw new ApiError(res.status, serverMessage || `Request failed (${res.status})`, serverCode);
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return res.json() as Promise<T>;
  }
  return res.text() as unknown as Promise<T>;
}

export async function apiRequestWithEtag<T = any>(
  path: string,
  etag: string | null,
  options: ApiRequestOptions = {}
): Promise<{ notModified: true; etag: string | null } | { notModified: false; etag: string | null; data: T }> {
  const { timeoutMs: customTimeoutMs, ...fetchOptions } = options;
  const token = getAuthToken();
  const headers = new Headers(fetchOptions.headers || {});
  if (!headers.has('Content-Type') && !(fetchOptions.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  headers.set('X-Terminal-Id', getTerminalId());
  if (etag) {
    headers.set('If-None-Match', etag);
  }

  const controller = new AbortController();
  const timeoutMs =
    typeof customTimeoutMs === 'number' && customTimeoutMs > 0
      ? customTimeoutMs
      : DEFAULT_API_TIMEOUT_MS;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(
        0,
        'The POS server took too long to respond. Please check your connection and try again.',
        'REQUEST_TIMEOUT'
      );
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new ApiError(
        0,
        'You appear to be offline. Please reconnect to the network and try again.',
        'NETWORK_OFFLINE'
      );
    }
    throw new ApiError(
      0,
      'Unable to reach the POS server. Check that the backend is running and network/CORS settings allow access.',
      'NETWORK_ERROR'
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const responseEtag = res.headers.get('etag');
  if (res.status === 304) {
    return { notModified: true, etag: responseEtag || etag };
  }

  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login' && unauthorizedHandler) {
      unauthorizedHandler();
    }
    throw new ApiError(res.status, `Request failed (${res.status})`);
  }

  const data = (await res.json()) as T;
  return { notModified: false, etag: responseEtag, data };
}
