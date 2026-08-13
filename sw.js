/* Hourly Check-In v3 — app-shell cache for GitHub Pages / offline use */
const CACHE_NAME = 'hourly-checkin-v3';
const CRITICAL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
];
const OPTIONAL = [
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all([
        // Critical files must succeed or install fails (v1 safety).
        ...CRITICAL.map((url) => cache.add(url)),
        // One missing icon must not fail the whole install (v2 resilience).
        ...OPTIONAL.map((url) => cache.add(url).catch(() => undefined)),
      ]))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isDoc = req.mode === 'navigate' || req.destination === 'document';
  event.respondWith(isDoc ? networkFirst(req) : cacheFirst(req));
});

async function cacheFirst(req) {
  const cached = await caches.match(req, { ignoreSearch: true });
  if (cached) {
    // Refresh in the background so a redeploy lands on the next launch.
    fetch(req).then((fresh) => {
      if (fresh && fresh.ok) caches.open(CACHE_NAME).then((cache) => cache.put(req, fresh.clone()));
    }).catch(() => undefined);
    return cached;
  }
  try {
    const fresh = await fetch(req);
    if (fresh && fresh.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(req, fresh.clone());
    }
    return fresh;
  } catch {
    return new Response('Offline', { status: 503, statusText: 'Offline' });
  }
}

async function networkFirst(req) {
  try {
    const fresh = await fetch(req);
    if (fresh && fresh.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(req, fresh.clone());
      cache.put('./index.html', fresh.clone());
    }
    return fresh;
  } catch {
    const cached = await caches.match(req, { ignoreSearch: true })
      || await caches.match('./index.html')
      || await caches.match('./');
    if (cached) return cached;
    return new Response('You are offline and the app shell is not cached yet.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

/* Tapping the hourly reminder focuses an open tab (and tells the page to check
 * its saved deadline) or opens the app fresh. */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.postMessage({ type: 'notification-click' });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow('./index.html');
      return undefined;
    })
  );
});
