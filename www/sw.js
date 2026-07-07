// Service Worker for Voice Chat PWA
const CACHE_NAME = 'voice-chat-v2';
const ASSETS = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/manifest.json',
  '/socket.io/socket.io.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(ASSETS))
      .catch(() => {}) // Ignore errors for socket.io which is dynamic
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Skip non-GET requests (WebSocket, POST, etc.)
  if (event.request.method !== 'GET') return;

  event.respondWith(
    caches.match(event.request)
      .then(cached => {
        // Network first for HTML, cache first for assets
        if (event.request.headers.get('accept')?.includes('text/html')) {
          return fetch(event.request).catch(() => cached);
        }
        return cached || fetch(event.request);
      })
      .catch(() => fetch(event.request))
  );
});
