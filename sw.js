/* Updated files are picked up on the second open. Bump VERSION to force a full re-download. */
const VERSION = 'v7';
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

  if (url.origin === self.location.origin) {      // app shell: cache first, then refresh the copy in the background
    const cached = caches.open(SHELL).then(c => c.match(req, { ignoreSearch: true }));
    const fresh = fetch(url.origin + url.pathname, { cache: 'no-cache' }).then(async res => {
      if (res.ok) await (await caches.open(SHELL)).put(url.origin + url.pathname, res.clone());
      return res;
    });
    event.waitUntil(fresh.catch(() => {}));
    event.respondWith(cached.then(hit => hit || fresh.catch(async () =>
      (req.mode === 'navigate' && await caches.match('./index.html', { cacheName: SHELL })) || Response.error())));
    return;
  }

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {   // fonts: cache first
    event.respondWith(caches.open('orbit-fonts').then(async cache => {
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    }));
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
