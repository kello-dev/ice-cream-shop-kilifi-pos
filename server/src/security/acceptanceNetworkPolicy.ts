import dns from 'node:dns/promises';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export function isAcceptanceNetworkRestricted(): boolean {
  return process.env.ACCEPTANCE_BLOCK_PRODUCTION_REMOTE === 'true';
}

export function isRenderHost(hostname: string): boolean {
  const lower = String(hostname || '').toLowerCase();
  return lower === 'onrender.com' || lower.endsWith('.onrender.com');
}

export function validateLoopbackOnlyUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw Object.assign(new Error('ACCEPTANCE_NETWORK_BLOCKED: Server URL is required.'), {
      statusCode: 403,
      code: 'ACCEPTANCE_NETWORK_BLOCKED',
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error('ACCEPTANCE_NETWORK_BLOCKED: Invalid server URL format.'), {
      statusCode: 403,
      code: 'ACCEPTANCE_NETWORK_BLOCKED',
    });
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw Object.assign(
      new Error(`ACCEPTANCE_NETWORK_BLOCKED: Unsupported protocol "${parsed.protocol}".`),
      { statusCode: 403, code: 'ACCEPTANCE_NETWORK_BLOCKED' }
    );
  }

  if (parsed.username || parsed.password) {
    throw Object.assign(
      new Error('ACCEPTANCE_NETWORK_BLOCKED: Embedded credentials in URL are not permitted.'),
      { statusCode: 403, code: 'ACCEPTANCE_NETWORK_BLOCKED' }
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (isRenderHost(host)) {
    throw Object.assign(
      new Error(
        `ACCEPTANCE_NETWORK_BLOCKED: Production/Render host "${parsed.hostname}" is strictly blocked in acceptance mode.`
      ),
      { statusCode: 403, code: 'ACCEPTANCE_NETWORK_BLOCKED' }
    );
  }

  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw Object.assign(
      new Error(
        `ACCEPTANCE_NETWORK_BLOCKED: Non-loopback host "${parsed.hostname}" is blocked in acceptance mode. Only 127.0.0.1 and localhost are permitted.`
      ),
      { statusCode: 403, code: 'ACCEPTANCE_NETWORK_BLOCKED' }
    );
  }

  return trimmed.replace(/\/+$/, '');
}

export async function assertAcceptanceNetworkAllowed(
  rawUrl: string,
  lookupFn: typeof dns.lookup = dns.lookup
): Promise<string> {
  if (!isAcceptanceNetworkRestricted()) {
    return String(rawUrl || '').trim().replace(/\/+$/, '');
  }

  const normalized = validateLoopbackOnlyUrl(rawUrl);
  const parsed = new URL(normalized);
  if (parsed.hostname.toLowerCase() === 'localhost') {
    const records = (await lookupFn('localhost', { all: true })) as Array<{ address: string }>;
    if (!Array.isArray(records) || records.length === 0) {
      throw Object.assign(new Error('ACCEPTANCE_NETWORK_BLOCKED: localhost DNS resolution failed.'), {
        statusCode: 403,
        code: 'ACCEPTANCE_NETWORK_BLOCKED',
      });
    }
    for (const rec of records) {
      if (rec.address !== '127.0.0.1' && rec.address !== '::1') {
        throw Object.assign(
          new Error(
            `ACCEPTANCE_NETWORK_BLOCKED: localhost resolved to non-loopback address "${rec.address}".`
          ),
          { statusCode: 403, code: 'ACCEPTANCE_NETWORK_BLOCKED' }
        );
      }
    }
  }

  return normalized;
}

export function createAcceptanceGuardedFetch(
  baseFetch: typeof fetch = globalThis.fetch,
  lookupFn: typeof dns.lookup = dns.lookup
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const initialUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!isAcceptanceNetworkRestricted()) {
      return baseFetch(input, init);
    }

    let currentUrl = await assertAcceptanceNetworkAllowed(initialUrl, lookupFn);
    for (let hop = 0; hop < 3; hop++) {
      const res = await baseFetch(currentUrl, { ...init, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          throw Object.assign(
            new Error('ACCEPTANCE_NETWORK_BLOCKED: Redirect without Location header blocked.'),
            { statusCode: 403, code: 'ACCEPTANCE_NETWORK_BLOCKED' }
          );
        }
        const resolved = new URL(location, currentUrl).toString();
        currentUrl = await assertAcceptanceNetworkAllowed(resolved, lookupFn);
        continue;
      }
      return res;
    }

    throw Object.assign(new Error('ACCEPTANCE_NETWORK_BLOCKED: Too many redirects.'), {
      statusCode: 403,
      code: 'ACCEPTANCE_NETWORK_BLOCKED',
    });
  }) as typeof fetch;
}
