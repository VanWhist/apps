/*
 * Keeps the landing tool usable with no network at the course side:
 * the page and its scripts are stored on the device the first time
 * the page is opened with a connection, and served from there afterwards.
 * Change VERSION whenever index.html / detector.js / geometry.js / feed.js change,
 * so the device picks up the new files the next time it is online.
 * Nothing is sent anywhere; only these same-origin files are cached.
 */
var VERSION = 'lz-2026-12-10a';
var FILES = ['./', './index.html', './detector.js', './course.js', './geometry.js', './feed.js'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('lz-') === 0 && k !== VERSION && k !== 'lz-page'; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

// network first (so an update is seen when online), the stored copy when offline
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  var path = new URL(req.url).pathname;
  var mine = FILES.some(function (f) { return path.endsWith(f.replace('./', '/')); }) || path.endsWith('/');
  if (!mine) return;
  var fromCache = function () {
    return caches.match(req, { ignoreSearch: true }).then(function (hit) {
      return hit || (req.mode === 'navigate' ? caches.match('./index.html', { ignoreSearch: true }) : undefined);
    });
  };
  var net = fetch(req).then(function (res) {
    var same = !res.redirected && res.type === 'basic' && new URL(res.url).pathname === path;
    if (res.ok && same) { var copy = res.clone(); var put = caches.open(VERSION).then(function (c) { return c.put(req, copy); }); try { e.waitUntil(put); } catch (_) { /* event already finished */ } }
    return res;
  });
  var timeout = new Promise(function (resolve, reject) { setTimeout(function () { reject(new Error('slow')); }, 3000); });
  e.respondWith(Promise.race([net, timeout]).catch(function () {
    return fromCache().then(function (hit) { return hit || net; });
  }));
});
