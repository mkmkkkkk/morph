// Morph PWA Service Worker — NETWORK-FIRST shell + cache-first assets + push.
//
// Strategy (2026-05-31, delivery-correctness over the old SWR):
//   - index.html (navigation): NETWORK-FIRST. Always fetch the freshest shell so
//     the device loads the just-deployed bundle hash → just-deployed build tag
//     (no stale boot — the prior SWR served the CACHED shell and the device kept
//     booting old code). Cache is written each success + used ONLY offline.
//   - /assets/* (hashed JS/CSS): cache-first (immutable — instant once cached;
//     a new build = new hash = cache miss = fetched fresh).
//   - install → skipWaiting; activate → purge old caches + clients.claim, so a
//     new SW takes over immediately (no waiting behind the old one).
//   - sw.js itself is NEVER intercepted/cached (so a new SW can always install).
// Bump CACHE_NAME on any strategy change so old caches are purged on activate.

const CACHE_NAME = 'morph-shell-v37';

// DIAGNOSTIC (2026-05-29): POST SW-lifecycle events to the relay sink so we can
// tail what the real device's worker actually does during the Refresh flow
// (bug A). /v2/* is never intercepted by this SW, so these always hit network.
function swLog(ev, data) {
  try {
    fetch('/v2/clientlog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ev, ctx: 'sw', cache: CACHE_NAME, t: Date.now(), ...(data || {}) }),
    }).catch(function () {});
  } catch (e) { /* never throw from logging */ }
}

// App shell — enough to render the UI when the tunnel/network is slow or down.
const SHELL_URLS = [
  '/',
  '/manifest.json',
];

// Hashed bundle filenames for the current build, injected post-build by
// scripts/sw-precache.mjs (replaces the marker below). Empty in source so dev
// never precaches stale hashes.
const PRECACHE_ASSETS = [/*__PRECACHE_ASSETS__*/];

// ─── Install: precache shell + current bundle ───
self.addEventListener('install', (event) => {
  swLog('sw_install', { assets: PRECACHE_ASSETS.length });
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      // addAll is atomic; precache assets individually so one 404 can't abort
      // the whole install (e.g. a renamed bundle between deploys).
      Promise.all(
        [...SHELL_URLS, ...PRECACHE_ASSETS].map((u) =>
          cache.add(u).catch((e) => console.warn('[sw] precache miss', u, e?.message))
        )
      )
    )
  );
  // 2026-05-31 DELIVERY FIX: skipWaiting so a freshly-deployed SW activates
  // IMMEDIATELY instead of waiting behind the old one for a user tap. The device
  // was booting a stale build (old bundle/build-tag) for many opens because the
  // new SW sat in `waiting` AND the shell was served cache-first. Combined with
  // network-first index.html (below) + activate's cache purge + clients.claim,
  // this guarantees the activated bundle == the just-deployed bundle.
  self.skipWaiting();
});

// ─── Message: the page tells a waiting SW to take over on Refresh ───
self.addEventListener('message', (event) => {
  swLog('sw_message', { type: event.data && event.data.type });
  if (event.data && event.data.type === 'SKIP_WAITING') {
    swLog('sw_skip_waiting_called', {});
    self.skipWaiting()
      .then(function () { swLog('sw_skip_waiting_resolved', {}); })
      .catch(function (e) { swLog('sw_skip_waiting_error', { err: String(e) }); });
  }
});

// ─── Activate: clean old caches, claim clients ───
self.addEventListener('activate', (event) => {
  swLog('sw_activate', {});
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim()).then(() => swLog('sw_activate_claimed', {}))
  );
});

// ─── Fetch: cache-first shell (instant resume) + cache-first hashed assets ───
self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Only handle GET
  if (request.method !== 'GET') return;
  // Skip WebSocket, API calls, chrome-extension
  const url = new URL(request.url);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  if (url.pathname.startsWith('/v2/') || url.pathname.startsWith('/socket.io/') || url.pathname.startsWith('/v1/')) return;
  // NEVER intercept the SW script itself — the browser must always fetch the
  // freshest /sw.js so a new worker can install (else a stale SW is immortal).
  if (url.pathname === '/sw.js') return;

  // HTML navigation: NETWORK-FIRST (2026-05-31 DELIVERY FIX). The shell MUST be
  // the freshest index.html so the device always loads the just-deployed bundle
  // hash → the just-deployed build tag (no stale boot). The old
  // stale-while-revalidate served the CACHED index.html instantly → the device
  // kept booting the previous bundle for opens on end (the user's "没变化" root
  // cause). index.html is small (~32KB) so the network hit is cheap; the big
  // hashed /assets/* stay cache-first immutable (instant). Cache is written on
  // every success and used ONLY as the offline fallback.
  //
  // ONLY the app shell (root `/` or an extension-less SPA route like
  // /sessions/x) uses the fixed '/' cache key. Real .html files that are also
  // `navigate` requests — notably the Canvas /canvas.html iframe — must NOT be
  // cached under '/' (that clobbered index.html with canvas.html); they fall
  // through to per-URL static caching below.
  const isHtmlNav = request.mode === 'navigate' || request.headers.get('accept')?.includes('text/html');
  const isAppShell = isHtmlNav && (url.pathname === '/' || !url.pathname.includes('.'));
  if (isAppShell) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        // NETWORK-FIRST: always the freshest shell when online.
        const res = await fetch(request, { cache: 'no-store' });
        if (res && res.ok) { await cache.put('/', res.clone()); return res; }
        // non-OK (5xx/4xx) → fall back to whatever we cached.
      } catch { /* offline → cache fallback below */ }
      const cached = await cache.match('/');
      return cached || new Response('Offline', { status: 503 });
    })());
    return;
  }

  // Hashed assets (JS/CSS bundles in /assets/): cache-first
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(request, clone));
          return res;
        });
      })
    );
    return;
  }

  // Other static files (fonts, images, videos): stale-while-revalidate
  event.respondWith(
    caches.match(request).then((cached) => {
      const fetchPromise = fetch(request).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(request, clone));
        }
        return res;
      }).catch(() => cached);
      return cached || fetchPromise;
    })
  );
});

// ─── Push notification handler ───
self.addEventListener('push', (event) => {
  if (!event.data) return;

  let payload;
  try {
    payload = event.data.json();
  } catch {
    payload = { title: 'Morph', body: event.data.text() };
  }

  const title = payload.title || 'Morph';
  const options = {
    body: payload.body || '',
    icon: '/icon-192-v4.png',
    badge: '/icon-192-v4.png',
    tag: payload.tag || 'morph-default',
    data: payload.data || {},
    renotify: true,
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// ─── Notification click handler ───
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  // Explicit deep-link wins (asks/drafts pass data.url); else session route.
  const sessionId = data.sessionId;
  const urlPath = data.url || (sessionId ? `/sessions/${sessionId}` : '/');

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.includes(self.location.origin)) {
          if (urlPath !== '/') client.navigate(urlPath);
          return client.focus();
        }
      }
      return self.clients.openWindow(urlPath);
    })
  );
});
