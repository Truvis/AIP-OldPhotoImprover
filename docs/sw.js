/* Fixer service worker: keeps the app working offline once it has been opened over http(s).
 *
 * Strategy: precache and serve from the cache first. Everything the app needs is one HTML file plus the manifest and
 * icons, so on install all of it is stored under a cache named after the build; every request for those files is
 * answered from that cache, and the network is used only for anything else.
 *
 * Updates: scripts/build.mjs replaces 13f265c55091 below with a hash of the built files, so every new build changes
 * this file. Browsers check sw.js for changes when the app is opened; a changed file installs alongside the old one,
 * takes over at once (skipWaiting and clients.claim), and deletes the previous cache. A page that is already open
 * keeps running the version it loaded; the next visit gets the new one.
 *
 * The page registers this worker only when it is served over http(s); see the inline script in src/app.html. */
'use strict';

const CACHE = 'fixer-13f265c55091';

// Every file of the built site, relative to this worker (the build checks that each one exists).
const FILES = [
  'index.html',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

// Install: store the whole app. cache: 'reload' skips the browser's HTTP cache so a new build never stores old files.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

// Activate: delete caches from earlier builds and start controlling open pages straight away.
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('fixer-') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// Fetch: same-origin GET requests are answered from the cache when it has them. Opening the app at its folder
// address (".../fixer/") is a navigation that is not in the cache under that name, so navigations fall back to
// index.html. Anything else goes to the network as usual.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const page = await cache.match('index.html');
      if (page) return page;
    }
    return fetch(req);
  })());
});
