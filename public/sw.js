// Bocado service worker.
//  - HTML navigations: network-first (never stale online), cached shell when offline / very slow.
//  - Hashed /_astro/* build assets: cache-first (immutable).
//  - Icons, manifest, /vendor: stale-while-revalidate.
//  - /api/*: network-only, except /api/rates (network-first, cached copy offline for the converter).
//  - Push: "your answer is ready" from the server (src/lib/server/jobs.ts), shown only when no Bocado window is
//    on screen; tapping it opens that chat.
//  - Updates: a new worker waits until the page asks it to take over (SKIP_WAITING, sent by
//    src/scripts/pwa.ts from the "New version ready" banner, or quietly while the page is hidden and no chat
//    answer is running); the first install activates at once.
const SHELL = 'bocado-shell-v19';
const PRECACHE = ['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];
const NAV_TIMEOUT = 7000; // on lie-fi, fall back to the cached shell after this long (if we have one)

self.addEventListener('install', (e) => {
  // No skipWaiting here: an update waits for the user's "Reload" tap (or for the page to be hidden and idle)
  // so a page on screen never swaps workers (and caches) underneath itself. First installs activate at once.
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' })))));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

const put = (req, res) => caches.open(SHELL).then((c) => c.put(req, res)).catch(() => {});

function navigate(e, url) {
  const net = fetch(e.request).then((r) => {
    if (r.ok && url.pathname === '/') put('/', r.clone());
    return r;
  });
  e.waitUntil(net.catch(() => {})); // let the cache refresh finish even if we answered from cache
  const offline = () => caches.match('/').then((hit) => hit || Response.error());
  const timeout = new Promise((res) => setTimeout(res, NAV_TIMEOUT)).then(() => caches.match('/')).then((hit) => hit || new Promise(() => {})); // no cache: keep waiting on the network
  return Promise.race([net.catch(offline), timeout]);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const p = url.pathname;
  if (p === '/api/rates') {
    e.respondWith(fetch(e.request).then((r) => { if (r.ok) put(e.request, r.clone()); return r; }).catch(() => caches.match(e.request).then((hit) => hit || Response.error())));
    return;
  }
  if (p.startsWith('/api/') || p === '/sw.js') return; // network-only, never cached
  if (e.request.mode === 'navigate') {
    e.respondWith(navigate(e, url));
    return;
  }
  if (p.startsWith('/_astro/')) {
    // Content-hashed: a cached copy is always the right one.
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => { if (r.ok) put(e.request, r.clone()); return r; })));
    return;
  }
  if (p.startsWith('/icon') || p === '/manifest.webmanifest' || p.startsWith('/vendor/')) {
    e.respondWith(caches.match(e.request).then((hit) => {
      const net = fetch(e.request).then((r) => { if (r.ok) put(e.request, r.clone()); return r; });
      if (hit) { e.waitUntil(net.catch(() => {})); return hit; }
      return net;
    }));
  }
  // Anything else: browser default (network).
});

/* ------------------------------------------------- "your answer is ready" */

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { /* plain text push */ }
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
      if (cs.some((c) => c.visibilityState === 'visible')) return; // the app is on screen: it shows the answer itself
      return self.registration.showNotification(d.title || 'Bocado', {
        body: d.body || '',
        tag: `answer-${d.conv || ''}`, // one per chat: a newer answer replaces the older notice
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        data: { url: d.url || '/?view=ask', conv: d.conv || '' },
      });
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { url, conv } = e.notification.data || {};
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
      const c = cs.find((x) => new URL(x.url).origin === location.origin);
      if (c) {
        c.postMessage({ type: 'open-chat', conv });
        return c.focus();
      }
      return self.clients.openWindow(url || '/?view=ask');
    }),
  );
});
