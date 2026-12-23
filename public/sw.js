// Service Worker for the mintcli PWA
// Cache only manifest (needed for PWA install). HTML and JS are never pre-cached
// so a rebuild + refresh always picks up the latest assets.
const CACHE_NAME = 'claude-ui-v3';
const urlsToCache = [
  '/manifest.json'
];

// Assets are named by content, so every new build adds files and replaces none.
// Room for more than a whole build; what is dropped can be fetched again.
const MAX_CACHED_ASSETS = 300;
let assetsTrimmed = false;

// Drops the assets stored longest ago, once per start of this worker.
async function trimAssets(cache) {
  if (assetsTrimmed) return;
  assetsTrimmed = true;
  const assets = (await cache.keys()).filter(({ url }) => new URL(url).pathname.startsWith('/assets/'));
  await Promise.all(assets.slice(0, -MAX_CACHED_ASSETS).map(asset => cache.delete(asset)));
}

// Install event
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache))
  );
  self.skipWaiting();
});

// Fetch event — network-first for everything except hashed assets
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        // The browser asks for the page while it is still starting this worker.
        return await event.preloadResponse || await fetch(request);
      } catch {
        return new Response(
          '<h1>Offline</h1><p>Please check your connection.</p>',
          { headers: { 'Content-Type': 'text/html' } }
        );
      }
    })());
    return;
  }
  if (url.pathname === '/manifest.json') {
    event.respondWith(fetch(request).catch(() => caches.match(request)));
    return;
  }
  // Leave API and media requests to the browser.
  if (request.headers.has('range') || !url.pathname.startsWith('/assets/')) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME).catch(() => null);
    const cached = await cache?.match(request).catch(() => undefined);
    if (cached) return cached;
    const response = await fetch(request);
    // A missing chunk can return a transient error or the SPA's HTML fallback.
    if (cache && response.status === 200 && !response.redirected &&
        !response.headers.get('content-type')?.includes('text/html')) {
      event.waitUntil(cache.put(request, response.clone()).then(() => trimAssets(cache)).catch(() => undefined));
    }
    return response;
  })());
});

// Activate event — purge old caches, and let page requests start before the worker does
self.addEventListener('activate', event => {
  event.waitUntil(Promise.all([
    self.registration.navigationPreload?.enable().catch(() => undefined),
    caches.keys().then(cacheNames =>
      Promise.all(
        cacheNames
          .filter(name => /^claude-ui-v\d+$/.test(name) && name !== CACHE_NAME)
          .map(name => caches.delete(name))
      )
    )
  ]));
  self.clients.claim();
});

// Push notification event
self.addEventListener('push', event => {
  if (!event.data) return;

  let payload;
  try {
    payload = event.data.json();
  } catch {
    payload = { title: 'mintcli', body: event.data.text() };
  }

  const options = {
    body: payload.body || '',
    icon: '/logo-256.png',
    badge: '/logo-128.png',
    data: payload.data || {},
    tag: payload.data?.tag || `${payload.data?.sessionId || 'global'}:${payload.data?.code || 'default'}`,
    renotify: true
  };

  event.waitUntil(
    self.registration.showNotification(payload.title || 'mintcli', options)
  );
});

// Notification click event
self.addEventListener('notificationclick', event => {
  event.notification.close();

  const sessionId = event.notification.data?.sessionId;
  const provider = event.notification.data?.provider || null;
  const urlPath = sessionId ? `/session/${sessionId}` : '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async clientList => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin)) {
          await client.focus();
          client.postMessage({
            type: 'notification:navigate',
            sessionId: sessionId || null,
            provider,
            urlPath
          });
          return;
        }
      }
      return self.clients.openWindow(urlPath);
    })
  );
});
