// Skyward service worker — offline app shell.
// Live flight data is always fetched fresh (never cached); the shell + logbook work offline.
const CACHE = 'skyward-v8';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = e.request.url;
  // Never cache live APIs — always go to network.
  if (url.includes('airplanes.live') || url.includes('hexdb.io') || url.includes('weather.gov') ||
      url.includes('nominatim') || url.includes('openstreetmap') || url.includes('cartocdn') || url.includes('tile') ||
      url.includes('planespotters') || url.includes('plnspttrs') || url.includes('skyward-photos')) {
    return; // default network behavior
  }
  // Cache-first for the app shell.
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((resp) => {
      const copy = resp.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
      return resp;
    }).catch(() => hit))
  );
});
