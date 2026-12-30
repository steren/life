const CACHE_NAME = 'life-dashboard-shell-v1';

const PRECACHE_URLS = [
    './',
    './index.html',
    './manifest.webmanifest',
    './app.css',
    './app.js',
    './themes/cozy.css',
    './themes/pixel.css',
    './vendor/sql-wasm.js',
    './vendor/sql-wasm.wasm',
    './vendor/chart.js',
    './vendor/leaflet.js',
    './vendor/leaflet.css',
    './vendor/jszip.js',
    './vendor/jszip.min.js'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(PRECACHE_URLS))
            .then(() => self.skipWaiting())
            .catch(() => {})
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

/**
 * Network-first with cache fallback for same-origin GET assets:
 * online loads always get the freshest code immediately, while offline
 * launches fall back seamlessly to the cached application shell.
 */
self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname.endsWith('.sqlite') || url.pathname.endsWith('.db') || url.pathname.endsWith('.sqlite3')) {
        return;
    }

    event.respondWith(
        fetch(req)
            .then(res => {
                if (res && res.ok) {
                    const copy = res.clone();
                    caches.open(CACHE_NAME).then(cache => cache.put(req, copy)).catch(() => {});
                }
                return res;
            })
            .catch(() => caches.match(req))
    );
});
