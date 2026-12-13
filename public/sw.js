// Harborline service worker: caches the app screens only. Banking data (/api) is never cached or touched.
const VERSION = 'hl-v2';
const SHELL = ['/', '/index.html', '/offline.html', '/config.js', '/manifest.webmanifest', '/icon.svg', '/favicon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(VERSION).then(cache => Promise.all(SHELL.map(url => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== VERSION).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('message', event => { if (event.data === 'skipWaiting') self.skipWaiting(); });

self.addEventListener('fetch', event => {
  const req = event.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;       // other sites and writes: untouched
  if (url.pathname.startsWith('/api/')) return;                                    // banking data: always live, never cached
  if (req.mode === 'navigate') {                                                   // pages: fresh first, cached copy when offline
    event.respondWith(fetch(req).then(res => { const copy = res.clone(); caches.open(VERSION).then(c => c.put('/index.html', copy)); return res; })
      .catch(async () => (await caches.match('/index.html')) || (await caches.match('/offline.html'))));
    return;
  }
  event.respondWith(caches.match(req).then(cached => {                             // files: instant from cache, refreshed in the background
    const refresh = fetch(req).then(res => { if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); } return res; }).catch(() => cached);
    return cached || refresh;
  }));
});

// Push alerts from the server (arrive even when Harborline is closed).
self.addEventListener('push', event => {
  let d = {}; try { d = event.data ? event.data.json() : {}; } catch (e) {}
  event.waitUntil(self.registration.showNotification(d.title || 'Harborline', { body: d.body || '', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: 'hb-push' }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => { for (const c of list) { if ('focus' in c) return c.focus(); } return self.clients.openWindow('/'); }));
});
