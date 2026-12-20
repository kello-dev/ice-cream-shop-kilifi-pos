const CACHE_NAME = 'kilifi-pos-v9';
const APP_SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/logo.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/images/client-logo.jpg',
  '/images/products/vanilla.jpg',
  '/images/products/strawberry.jpg',
  '/images/products/chocolate.jpg',
  '/images/products/mango.jpg',
  '/images/products/banana.jpg',
  '/images/products/coconut.jpg',
  '/images/products/peach-melba.jpg',
  '/images/products/mint.svg',
  '/images/products/coffee.svg',
  '/images/products/pistachio.jpg',
  '/images/products/blueberry.jpg',
  '/images/products/pinacolada.jpg',
  '/images/products/caramel-with-nuts.jpg',
  '/images/products/kulfi.jpg',
  '/images/products/hazelnut.svg',
  '/images/products/biskoti.svg',
  '/images/products/vanilla-chocoflakes.svg',
  '/images/products/butter-scotch.svg',
  '/images/products/salted-caramel.svg',
  '/images/products/tutti-fruity.svg',
  '/images/products/banana-split.svg',
  '/images/products/sundae-twist.svg',
  '/images/products/tutti-fruity-dessert.svg',
  '/images/products/big-sundae.svg',
  '/images/products/orange.svg',
  '/images/products/lemon.svg',
  '/images/products/pineapple.svg',
  '/images/products/medium-milkshake.svg',
  '/images/products/water-500ml.svg',
  '/images/products/water-1500ml.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(
        APP_SHELL.map((url) =>
          url === '/index.html' || url === '/'
            ? cache.add(new Request(url, { cache: 'reload' }))
            : cache.add(url)
        )
      );
      try {
        const res = await fetch('/sw-precache-manifest.json', { cache: 'no-store' });
        if (res.ok) {
          const assetUrls = await res.json();
          if (Array.isArray(assetUrls) && assetUrls.length > 0) {
            await Promise.allSettled(assetUrls.map((url) => cache.add(url)));
          }
        }
      } catch {
        // Ignore in dev mode where sw-precache-manifest.json is not generated
      }
    })()
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const windowClients = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        // Never delete previous kilifi-pos-* caches while any client tab is open
        // (even a single open tab may still rely on older hashed chunks).
        // When no clients are open, keep at least the most recent prior cache.
        if (windowClients.length === 0) {
          const keys = await caches.keys();
          const oldPosKeys = keys.filter(
            (key) => key.startsWith('kilifi-pos-') && key !== CACHE_NAME
          );
          const keysToDelete = oldPosKeys.length > 1 ? oldPosKeys.slice(0, -1) : [];
          await Promise.all(keysToDelete.map((key) => caches.delete(key)));
        }
      } catch {
        // Ignore cleanup errors during activation
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip cross-origin requests (e.g., Google Fonts) so offline mode never throws in SW
  if (url.origin !== self.location.origin) {
    return;
  }

  // Cache versioned immutable product images in SW; all other /api/ calls bypass SW
  const isVersionedPublicProductImage =
    request.method === 'GET' &&
    /^\/api\/public\/products\/[^/]+\/image$/i.test(url.pathname) &&
    url.searchParams.has('v');

  if (url.pathname.startsWith('/api/') && !isVersionedPublicProductImage) {
    return;
  }

  if (request.method !== 'GET') {
    return;
  }

  // Network-first with timeout for HTML navigation, falling back to cached app shell
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000);
        try {
          const response = await fetch(request, { cache: 'no-cache', signal: controller.signal });
          clearTimeout(timeoutId);
          const contentType = response.headers.get('content-type') || '';
          if (response && response.ok && contentType.includes('text/html')) {
            const clone = response.clone();
            const cache = await caches.open(CACHE_NAME);
            await cache.put('/index.html', clone);
          }
          return response;
        } catch {
          clearTimeout(timeoutId);
          const currentCache = await caches.open(CACHE_NAME);
          const cached = await currentCache.match('/index.html');
          if (cached) return cached;
          return new Response('Offline — please reconnect to load Ice Cream Shop Kilifi POS.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  const isStaticAssetPath =
    isVersionedPublicProductImage ||
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/images/') ||
    url.pathname.startsWith('/icons/') ||
    /\.(css|js|mjs|map|json|svg|png|jpe?g|webp|ico|woff2?|webmanifest)$/i.test(url.pathname);

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) {
        const cachedType = cached.headers.get('content-type') || '';
        if (!isStaticAssetPath || !cachedType.includes('text/html')) {
          return cached;
        }
      }
      return fetch(request)
        .then((response) => {
          const respType = response.headers.get('content-type') || '';
          const validAsset = !isStaticAssetPath || !respType.includes('text/html');
          if (response && response.status === 200 && response.type === 'basic' && validAsset) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => new Response('', { status: 503 }));
    })
  );
});
