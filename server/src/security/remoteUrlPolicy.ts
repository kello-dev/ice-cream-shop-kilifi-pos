import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {
  assertAcceptanceNetworkAllowed,
  isAcceptanceNetworkRestricted,
  validateLoopbackOnlyUrl,
} from './acceptanceNetworkPolicy.js';

const NATIVE_FETCH = globalThis.fetch;

export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean }
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookupAll: DnsLookupAllFn = (hostname, options) =>
  dns.promises.lookup(hostname, options);

function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = (val << 8) | n;
  }
  return val >>> 0;
}

function inCidr4(ipInt: number, base: string, prefix: number): boolean {
  const baseInt = parseIpv4ToInt(base);
  if (baseInt === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isLoopbackAddress(address: string): boolean {
  const lower = address.trim().toLowerCase().split('%')[0];
  if (lower === '::1') return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7);
    const v4 = parseIpv4ToInt(mapped);
    return v4 !== null && inCidr4(v4, '127.0.0.0', 8);
  }
  const v4 = parseIpv4ToInt(lower);
  return v4 !== null && inCidr4(v4, '127.0.0.0', 8);
}

export function isPrivateOrSpecialUseIp(rawAddress: string, allowLoopback: boolean): boolean {
  const address = rawAddress.trim().toLowerCase().split('%')[0];

  if (net.isIPv4(address)) {
    const ipInt = parseIpv4ToInt(address);
    if (ipInt === null) return true;
    if (allowLoopback && inCidr4(ipInt, '127.0.0.0', 8)) return false;
    return (
      inCidr4(ipInt, '0.0.0.0', 8) ||
      inCidr4(ipInt, '10.0.0.0', 8) ||
      inCidr4(ipInt, '100.64.0.0', 10) ||
      inCidr4(ipInt, '127.0.0.0', 8) ||
      inCidr4(ipInt, '169.254.0.0', 16) ||
      inCidr4(ipInt, '172.16.0.0', 12) ||
      inCidr4(ipInt, '192.0.0.0', 24) ||
      inCidr4(ipInt, '192.0.2.0', 24) ||
      inCidr4(ipInt, '192.168.0.0', 16) ||
      inCidr4(ipInt, '198.18.0.0', 15) ||
      inCidr4(ipInt, '198.51.100.0', 24) ||
      inCidr4(ipInt, '203.0.113.0', 24) ||
      inCidr4(ipInt, '224.0.0.0', 4) ||
      inCidr4(ipInt, '240.0.0.0', 4)
    );
  }

  if (net.isIPv6(address)) {
    if (allowLoopback && address === '::1') return false;
    if (address.startsWith('::ffff:')) {
      const rest = address.slice(7);
      if (net.isIPv4(rest)) {
        return isPrivateOrSpecialUseIp(rest, allowLoopback);
      }
      // Hex form e.g. ::ffff:7f00:0001
      const hexParts = rest.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateOrSpecialUseIp(v4, allowLoopback);
        }
      }
      return true;
    }

    if (address === '::' || address === '::1') return true;
    // Normalize expanded first hextets for prefix checks
    const firstSegment = address.split(':')[0] || '0';
    const firstHextet = parseInt(firstSegment, 16);
    if (Number.isNaN(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (address.startsWith('64:ff9b:')) return true; // NAT64
    if (address.startsWith('100::')) return true; // Discard-only
    if (address.startsWith('2001:db8:') || address.startsWith('2001:0db8:')) return true; // Documentation
    return false;
  }

  return true;
}

export function isLocalHttpCentralAllowed(): boolean {
  if (isAcceptanceNetworkRestricted()) return true;
  if (process.env.ALLOW_LOCAL_HTTP_CENTRAL === 'true') return true;
  return process.env.NODE_ENV !== 'production';
}

export function validateRemoteCentralUrl(rawUrl: string): string {
  if (isAcceptanceNetworkRestricted()) {
    return validateLoopbackOnlyUrl(rawUrl);
  }

  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('REMOTE_URL_BLOCKED: Server URL is required.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('REMOTE_URL_BLOCKED: Invalid server URL format.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('REMOTE_URL_BLOCKED: Embedded credentials are not permitted in server URL.');
  }

  const host = parsed.hostname.toLowerCase();
  const isExplicitLoopbackHost = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  const isTestVirtualHost =
    process.env.NODE_ENV === 'test' &&
    (host.endsWith('.local') || host.endsWith('.test') || host.endsWith('.example'));
  const allowLoopbackHttp = isLocalHttpCentralAllowed();

  if (parsed.protocol === 'https:') {
    // OK if IP/DNS check passes
  } else if (parsed.protocol === 'http:') {
    if (!isTestVirtualHost && (!allowLoopbackHttp || !isExplicitLoopbackHost)) {
      throw new Error('REMOTE_URL_BLOCKED: HTTPS is required for remote Central server connections.');
    }
  } else {
    throw new Error(`REMOTE_URL_BLOCKED: Unsupported protocol "${parsed.protocol}".`);
  }

  const literalIp = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(literalIp)) {
    const allowLoopback = allowLoopbackHttp && isExplicitLoopbackHost;
    if (isPrivateOrSpecialUseIp(literalIp, allowLoopback)) {
      throw new Error(`REMOTE_URL_BLOCKED: Private or special-use IP "${literalIp}" is not permitted.`);
    }
  }

  return trimmed.replace(/\/+$/, '');
}

export async function validateAndResolveRemoteHost(
  rawUrl: string,
  lookupFn: DnsLookupAllFn = defaultDnsLookupAll
): Promise<{ normalizedUrl: string; hostname: string; pinnedAddresses: Array<{ address: string; family: number }> }> {
  if (isAcceptanceNetworkRestricted()) {
    await assertAcceptanceNetworkAllowed(rawUrl);
  }
  const normalizedUrl = validateRemoteCentralUrl(rawUrl);
  const parsed = new URL(normalizedUrl);
  const host = parsed.hostname.toLowerCase();
  const literalIp = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const allowLoopback =
    isLocalHttpCentralAllowed() && (host === '127.0.0.1' || host === 'localhost' || literalIp === '::1');

  const ipFamily = net.isIP(literalIp);
  if (ipFamily) {
    if (isPrivateOrSpecialUseIp(literalIp, allowLoopback)) {
      throw new Error(`REMOTE_URL_BLOCKED: Private or special-use IP "${literalIp}" is not permitted.`);
    }
    return {
      normalizedUrl,
      hostname: parsed.hostname,
      pinnedAddresses: [{ address: literalIp, family: ipFamily }],
    };
  }

  const records = await lookupFn(parsed.hostname, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`REMOTE_URL_BLOCKED: Unable to resolve host "${parsed.hostname}".`);
  }

  for (const rec of records) {
    if (isPrivateOrSpecialUseIp(rec.address, allowLoopback)) {
      throw new Error(
        `REMOTE_URL_BLOCKED: Host "${parsed.hostname}" resolved to disallowed address "${rec.address}".`
      );
    }
  }

  return {
    normalizedUrl,
    hostname: parsed.hostname,
    pinnedAddresses: records.map((r) => ({ address: r.address, family: r.family })),
  };
}

function requestWithPinnedAddress(
  targetUrl: string,
  init: RequestInit | undefined,
  pinned: Array<{ address: string; family: number }>,
  expectedHostname: string
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const chosen = pinned[0];

    const customLookup: http.AgentOptions['lookup'] = (_hostname, options, cb) => {
      const opts = typeof options === 'object' && options !== null ? options : {};
      if ((opts as dns.LookupOptions).all) {
        (cb as any)(null, pinned);
      } else {
        (cb as any)(null, chosen.address, chosen.family);
      }
    };

    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k] = v;
      } else {
        Object.assign(headers, init.headers);
      }
    }

    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: expectedHostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: (init?.method || 'GET').toUpperCase(),
      headers,
      lookup: customLookup,
      ...(isHttps ? { servername: expectedHostname } : {}),
    };

    const req = transport.request(reqOptions, (res) => {
      const status = res.statusCode ?? 500;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        reject(new Error(`REMOTE_URL_BLOCKED: HTTP redirects are not permitted (status ${status}).`));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') resHeaders.set(k, v);
          else if (Array.isArray(v)) resHeaders.set(k, v.join(', '));
        }
        resolve(
          new Response(body, {
            status,
            statusText: res.statusMessage || '',
            headers: resHeaders,
          })
        );
      });
      res.on('error', reject);
    });

    if (init?.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error('Aborted'));
        return;
      }
      const onAbort = () => req.destroy(new Error('Aborted'));
      init.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => init.signal?.removeEventListener('abort', onAbort));
    }

    req.on('error', reject);
    if (typeof init?.body === 'string' || Buffer.isBuffer(init?.body)) {
      req.write(init.body);
    }
    req.end();
  });
}

export function createSsrfGuardedFetch(
  baseFetch: typeof fetch = NATIVE_FETCH,
  lookupFn: DnsLookupAllFn = defaultDnsLookupAll
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    const isMockedTestFetch =
      process.env.NODE_ENV === 'test' && baseFetch !== NATIVE_FETCH;

    if (isMockedTestFetch) {
      let parsedMock: URL;
      try {
        parsedMock = new URL(rawUrl);
      } catch {
        throw new Error('REMOTE_URL_BLOCKED: Invalid server URL format.');
      }
      const host = parsedMock.hostname.toLowerCase();
      if (host.endsWith('.local') || host.endsWith('.test') || host.endsWith('.example')) {
        const response = await baseFetch(rawUrl.replace(/\/+$/, ''), {
          ...init,
          redirect: 'error',
        });
        if (response.status >= 300 && response.status < 400) {
          throw new Error(`REMOTE_URL_BLOCKED: HTTP redirects are not permitted (status ${response.status}).`);
        }
        return response;
      }
    }

    const { normalizedUrl, hostname, pinnedAddresses } = await validateAndResolveRemoteHost(
      rawUrl,
      lookupFn
    );

    // If caller injected a custom/mock fetch (e.g. unit tests), validate DNS + enforce redirect: 'error'
    if (baseFetch !== NATIVE_FETCH) {
      const response = await baseFetch(normalizedUrl, {
        ...init,
        redirect: 'error',
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`REMOTE_URL_BLOCKED: HTTP redirects are not permitted (status ${response.status}).`);
      }
      return response;
    }

    return requestWithPinnedAddress(normalizedUrl, init, pinnedAddresses, hostname);
  }) as typeof fetch;
}
