// Bocado service worker: app shell cache-first, rates network-first, everything else network-only.
const SHELL = 'bocado-shell-v15';
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname === '/api/rates') {
    e.respondWith(fetch(e.request).then((r) => { const c = r.clone(); caches.open(SHELL).then((s) => s.put(e.request, c)); return r; }).catch(() => caches.match(e.request)));
    return;
  }
  if (url.pathname.startsWith('/api/')) return;
  // Navigations: fresh when online, cached shell offline.
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then((r) => { if (url.pathname === '/') { const c = r.clone(); caches.open(SHELL).then((s) => s.put('/', c)); } return r; }).catch(() => caches.match('/')));
    return;
  }
  // Hashed build assets & icons: cache-first.
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => { if (r.ok && (url.pathname.startsWith('/_astro/') || url.pathname.startsWith('/icon'))) { const c = r.clone(); caches.open(SHELL).then((s) => s.put(e.request, c)); } return r; })));
});
