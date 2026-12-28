/* Bump VERSION whenever you change any app file, or phones will keep the old copy. */
const VERSION = 'v4';
const SHELL = `orbit-shell-${VERSION}`;
const COVERS = 'orbit-covers';
const MAX_COVERS = 600;
const FILES = ['./', './index.html', './styles.css', './app.js', './manifest.json',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL)
      .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('orbit-shell-') && k !== SHELL).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;               // AniList GraphQL POSTs go straight to the network
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {      // app shell: cache first
    event.respondWith(
      caches.match(req, { ignoreSearch: true, cacheName: SHELL }).then(hit =>
        hit || fetch(req).catch(() => req.mode === 'navigate' ? caches.match('./index.html', { cacheName: SHELL }) : Response.error()))
    );
    return;
  }

  if (req.destination === 'image' && url.hostname.endsWith('anilist.co')) {   // covers: cache first, capped
    event.respondWith((async () => {
      const cache = await caches.open(COVERS);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') {
        event.waitUntil(cache.put(req, res.clone()).then(async () => {
          const keys = await cache.keys();
          await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_COVERS)).map(k => cache.delete(k)));
        }).catch(() => {}));
      }
      return res;
    })());
  }
});
