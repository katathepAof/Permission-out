const CACHE = 'permission-out-v150-mod2-recovery';
const CORE = ['/', '/mod2/', '/login/', '/production.css?v=20260723-modules', '/production.js?v=20261106-maxi-map-status', '/pea-hierarchy.js?v=20260801-kml-folder-tree', '/admin-users.css?v=20261217-super-user-merge', '/admin-users.js?v=20261217-super-user-merge', '/admin-data.css?v=20261217-admin-data-v2', '/admin-data.js?v=20261217-admin-data-v2', '/ux-refresh.css?v=20261106-stack-map-tools', '/ux-refresh.js?v=20261106-electricity-area-menu', '/mod1-dashboard.css?v=20261106-sidebar-toggle', '/app-theme.css?v=20260807-thailand-overview', '/mod2.css?v=20260909-map-detail-drawers', '/mod2.js?v=20260910-remark-notifications-v2', '/app-theme.js?v=20260807-theme-review', '/login.css?v=20260909-mod1-theme', '/login.js?v=20260820-super-user', '/vendor/leaflet.css', '/vendor/leaflet.js', '/vendor/supabase.js', '/manifest.webmanifest', '/logo.svg'];

CORE.push('/mod2.js?v=20261222-mod2-recovery', '/admin-users.js?v=20261222-mod2-recovery',
  '/admin-data.js?v=20261222-mod2-recovery', '/vendor/jszip.min.js');

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(CORE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/bootstrap.js') return;

  if (event.request.mode === 'navigate' && ['/mod2', '/mod2/', '/mod2/index.html'].includes(url.pathname)) {
    event.respondWith((async () => {
      const fresh = await fetch(event.request, { cache: 'no-store' }).catch(() => null);
      if (fresh?.ok) {
        // A failed cache write must not hide a valid online page.
        await caches.open(CACHE).then(cache => cache.put(event.request, fresh.clone())).catch(() => {});
        return fresh;
      }
      return (await caches.match(event.request)) || (await caches.match('/mod2/')) || fresh || Response.error();
    })());
    return;
  }

  event.respondWith((async () => {
    const cached = await caches.match(event.request);
    const network = fetch(event.request).then(async response => {
      if (response.ok) {
        const cache = await caches.open(CACHE);
        await cache.put(event.request, response.clone());
      }
      return response;
    }).catch(() => null);

    const isScriptOrStyle = /\.(?:js|css)$/i.test(url.pathname)
      || event.request.destination === 'script' || event.request.destination === 'style';
    if (isScriptOrStyle) {
      const fresh = await network;
      if (fresh) return fresh;
      if (cached) return cached;
      return Response.error();
    }

    if (cached) {
      event.waitUntil(network);
      return cached;
    }

    const finalResponse = await network;
    if (finalResponse) return finalResponse;

    if (event.request.mode === 'navigate') {
      const fallback = await caches.match(
        url.pathname.startsWith('/mod2') ? '/mod2/' : url.pathname.startsWith('/login') ? '/login/' : '/'
      );
      if (fallback) return fallback;
    }

    return Response.error();
  })());
});
