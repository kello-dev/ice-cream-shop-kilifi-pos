const CACHE_NAME = 'kilifi-pos-v3';
const APP_SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/logo.svg',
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
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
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

  // Never cache API calls in the Service Worker; IndexedDB handles offline data
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  if (request.method !== 'GET') {
    return;
  }

  // Network-first for HTML navigation, cache-first for static assets
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', clone));
          return response;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return response;
      });
    })
  );
});
