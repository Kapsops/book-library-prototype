/* Service worker прототипа: кладём оболочку в кэш, чтобы страница открывалась без сети.
   Данные и токены он не кэширует — они уже лежат в IndexedDB приложения. */
const CACHE = 'booklib-proto-shell-v4';
const APP_SHELL = [
  './', './index.html', './proto.css', './config.js', './sync-core.js', './storage-yandex.js',
  './local-bridge.js', './manifest.webmanifest', './seed/demo-library.json',
  './icons/favicon.ico', './icons/favicon-16.png', './icons/favicon-32.png', './icons/favicon.svg', './icons/apple-touch-icon.png',
  './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const scopePath = new URL('./', self.location).pathname;
  if (url.pathname.startsWith(scopePath + 'api/')) return;

  const isNav = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const fresh = await fetch(req);
      if (fresh.ok) {
        const copy = fresh.clone();
        if (isNav) {
          await cache.put('./index.html', copy);
        } else {
          await cache.put(req, copy);
        }
      }
      return fresh;
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (isNav) {
        const page = await cache.match('./index.html');
        if (page) return page;
      }
      throw err;
    }
  })());
});
