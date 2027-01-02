const CACHE_NAME = 'life-dashboard-shell-v45';

const PRECACHE_URLS = [
    './',
    './index.html',
    './manifest.webmanifest',
    './favicon.ico',
    './icons/favicon.svg',
    './icons/apple-touch-icon.png',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/calendar.svg',
    './icons/cycling.svg',
    './icons/dive.svg',
    './icons/finance.svg',
    './icons/heart.svg',
    './icons/hiking.svg',
    './icons/multisport.svg',
    './icons/music.svg',
    './icons/note.svg',
    './icons/nutrition.svg',
    './icons/order.svg',
    './icons/place.svg',
    './icons/post.svg',
    './icons/running.svg',
    './icons/search.svg',
    './icons/ski.svg',
    './icons/sleep.svg',
    './icons/steps.svg',
    './icons/swimming.svg',
    './icons/weight.svg',
    './icons/workout.svg',
    './app.css',
    './app.js',
    './vendor/chart.js',
    './vendor/leaflet.css',
    './vendor/leaflet.js',
    './vendor/sql-wasm.js',
    './vendor/sql-wasm.wasm',
    './src/components/app-dialog/app-dialog.js',
    './src/components/chart-card/chart-card.js',
    './src/components/data-view/data-view.js',
    './src/components/date-range-picker/date-range-picker.js',
    './src/components/global-search/global-search.js',
    './src/components/timeline-day.js',
    './src/db.js',
    './src/importers/base-importer.js',
    './src/importers/calendar/google-calendar.js',
    './src/importers/energy/pge.js',
    './src/importers/energy/tesla.js',
    './src/importers/finance/amazon.js',
    './src/importers/finance/amex.js',
    './src/importers/finance/sfcu.js',
    './src/importers/finance/sg.js',
    './src/importers/health/cronometer.js',
    './src/importers/health/withings.js',
    './src/importers/location/google-timeline.js',
    './src/importers/music/spotify.js',
    './src/importers/social/twitter.js',
    './src/importers/water/flume.js',
    './src/services/data-importer.js',
    './src/services/data-repository.js',
    './src/utils/archive-filter.js',
    './src/utils/csv-parser.js',
    './src/utils/currency.js',
    './src/utils/custom-csv-mapper.js',
    './src/utils/date-parser.js',
    './src/utils/day-range.js',
    './src/utils/db-status.js',
    './src/utils/dive-stats.js',
    './src/utils/file-decoder.js',
    './src/utils/file-storage.js',
    './src/utils/html.js',
    './src/utils/ics-parser.js',
    './src/utils/map-tiles.js',
    './src/utils/math.js',
    './src/utils/opfs-backup.js',
    './src/utils/rrule.js',
    './src/utils/search.js',
    './src/utils/sleep-hypnogram.js',
    './src/utils/style.js',
    './src/utils/supported-sources.js',
    './src/utils/tar-archive.js',
    './src/utils/timeline-aggregation.js',
    './src/utils/timeline-scroll.js',
    './src/utils/timezone.js',
    './src/utils/tweet-format.js',
    './src/utils/zip-archive.js',
    './src/views/energy-view.js',
    './src/views/finance/orders-view.js',
    './src/views/finance-view.js',
    './src/views/health/activity-view.js',
    './src/views/health/body-view.js',
    './src/views/health/dashboard-view.js',
    './src/views/health/dives-view.js',
    './src/views/health/heart-view.js',
    './src/views/health/nutrition-view.js',
    './src/views/health/sleep-view.js',
    './src/views/health-view.js',
    './src/views/import-view.js',
    './src/views/map-view.js',
    './src/views/media/books-view.js',
    './src/views/media/movies-view.js',
    './src/views/media/tweets-view.js',
    './src/views/media-view.js',
    './src/views/music-view.js',
    './src/views/raw-data-view.js',
    './src/views/timeline-view.js',
    './src/workers/import-worker.js'
];

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function' && 'caches' in self) {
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
            fetch(req, { cache: 'no-cache' })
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
}
