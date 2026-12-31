// Minimal PWA service worker: network-first, cache the shell for install.
const CACHE = 'ghost-v1';
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/ghost']))); self.skipWaiting(); });
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.url.includes('/api/')) return; // live data always from network
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
