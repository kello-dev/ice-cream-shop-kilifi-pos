interface PagesEnv {
  RENDER_API_ORIGIN?: string;
}

interface PagesContext {
  request: Request;
  env: PagesEnv;
  waitUntil: (promise: Promise<unknown>) => void;
}

const DEFAULT_RENDER_ORIGIN = 'https://ice-cream-shop-kilifi-pos.onrender.com';
const ALLOWED_ORIGIN_HOSTS = new Set(['ice-cream-shop-kilifi-pos.onrender.com']);
const IMAGE_PATH_REGEX =
  /^\/api\/public\/products\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/image$/i;
const VERSION_PARAM_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;
const UPSTREAM_TIMEOUT_MS = 12_000;

function resolveAllowedUpstreamOrigin(env: PagesEnv): string {
  const candidate = (env.RENDER_API_ORIGIN || DEFAULT_RENDER_ORIGIN).trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' && ALLOWED_ORIGIN_HOSTS.has(parsed.hostname)) {
      return parsed.origin;
    }
  } catch {
    // fall through to default
  }
  return DEFAULT_RENDER_ORIGIN;
}

function buildTargetPath(url: URL): { upstreamPath: string; kind: 'menu' | 'image'; hasVersion: boolean } | null {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (pathname === '/api/public/menu') {
    return { upstreamPath: '/api/public/menu', kind: 'menu', hasVersion: false };
  }
  const imgMatch = IMAGE_PATH_REGEX.exec(pathname);
  if (imgMatch) {
    const id = imgMatch[1].toLowerCase();
    const v = url.searchParams.get('v')?.trim() || '';
    if (v && VERSION_PARAM_REGEX.test(v)) {
      return {
        upstreamPath: `/api/public/products/${id}/image?v=${encodeURIComponent(v)}`,
        kind: 'image',
        hasVersion: true,
      };
    }
    return {
      upstreamPath: `/api/public/products/${id}/image`,
      kind: 'image',
      hasVersion: false,
    };
  }
  return null;
}

function copySafeResponseHeaders(upstream: Response, kind: 'menu' | 'image', hasVersion: boolean): Headers {
  const headers = new Headers();
  const passthrough = ['content-type', 'etag', 'x-content-type-options', 'content-security-policy'];
  for (const name of passthrough) {
    const val = upstream.headers.get(name);
    if (val) headers.set(name, val);
  }
  headers.set('X-Content-Type-Options', headers.get('X-Content-Type-Options') || 'nosniff');

  if (kind === 'menu') {
    headers.set('Cache-Control', 'public, max-age=30, s-maxage=30, stale-while-revalidate=60');
  } else {
    const upstreamCc = upstream.headers.get('cache-control');
    headers.set(
      'Cache-Control',
      upstreamCc || (hasVersion ? 'public, max-age=31536000, immutable' : 'public, max-age=300')
    );
  }
  return headers;
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env, waitUntil } = context;

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'GET, HEAD',
        'Cache-Control': 'no-store',
      },
    });
  }

  const reqUrl = new URL(request.url);
  const target = buildTargetPath(reqUrl);
  if (!target) {
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const cache = (caches as unknown as { default?: Cache }).default;
  const cacheKey = new Request(reqUrl.toString(), { method: 'GET' });
  if (cache && request.method === 'GET') {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  const upstreamOrigin = resolveAllowedUpstreamOrigin(env);
  const upstreamUrl = `${upstreamOrigin}${target.upstreamPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstreamHeaders = new Headers();
    const accept = request.headers.get('accept');
    if (accept) upstreamHeaders.set('accept', accept);
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch) upstreamHeaders.set('if-none-match', ifNoneMatch);

    const upstreamRes = await fetch(upstreamUrl, {
      method: request.method,
      headers: upstreamHeaders,
      signal: controller.signal,
    });

    if (upstreamRes.status === 304) {
      return new Response(null, { status: 304, headers: upstreamRes.headers });
    }

    if (upstreamRes.status !== 200) {
      return new Response(
        JSON.stringify({ error: 'Public menu temporarily unavailable' }),
        {
          status: upstreamRes.status >= 500 ? 502 : upstreamRes.status,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        }
      );
    }

    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    const validType =
      target.kind === 'menu' ? contentType.includes('application/json') : contentType.startsWith('image/');
    if (!validType) {
      return new Response(
        JSON.stringify({ error: 'Unexpected upstream response type' }),
        {
          status: 502,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        }
      );
    }

    const headers = copySafeResponseHeaders(upstreamRes, target.kind, target.hasVersion);
    const response = new Response(request.method === 'HEAD' ? null : upstreamRes.body, {
      status: 200,
      headers,
    });

    if (cache && request.method === 'GET') {
      waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  } catch (err: any) {
    const isTimeout = err?.name === 'AbortError';
    return new Response(
      JSON.stringify({ error: 'Public menu temporarily unavailable' }),
      {
        status: isTimeout ? 504 : 502,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      }
    );
  } finally {
    clearTimeout(timer);
  }
}
