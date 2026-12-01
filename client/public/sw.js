const CACHE_NAME = 'kilifi-pos-v8';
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
      await cache.addAll(APP_SHELL);
      try {
        const res = await fetch('/sw-precache-manifest.json', { cache: 'no-store' });
        if (res.ok) {
          const assetUrls = await res.json();
          if (Array.isArray(assetUrls) && assetUrls.length > 0) {
            await cache.addAll(assetUrls);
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
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip cross-origin requests (e.g., Google Fonts) so offline mode never throws in SW
  if (url.origin !== self.location.origin) {
    return;
  }

  // Never cache API calls in the Service Worker; IndexedDB handles offline data
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  if (request.method !== 'GET') {
    return;
  }

  // Network-first with fast 2.5s timeout for HTML navigation, falling back to cached app shell
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2500);
        try {
          const response = await fetch(request, { signal: controller.signal });
          clearTimeout(timeoutId);
          if (response && response.ok) {
            const clone = response.clone();
            const cache = await caches.open(CACHE_NAME);
            await cache.put('/index.html', clone);
          }
          return response;
        } catch {
          clearTimeout(timeoutId);
          const cached = await caches.match('/index.html');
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

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => new Response('', { status: 503 }));
    })
  );
});
