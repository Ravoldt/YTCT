// Cache only the app shell. Authenticated API responses never enter Cache Storage.
const cacheName = 'ytct-shell-4.7.0-1';
const shell = ['/', '/app.mjs', '/video.mjs', '/app.css', '/app.webmanifest', '/icon-192.png', '/icon-512.png',
  '/shared/common.js', '/shared/vendor/markdown-it.min.js', '/shared/answer-view.mjs', '/shared/comments-view.mjs', '/shared/search-engine.mjs'];
self.addEventListener('install', event => event.waitUntil((async () => {
  // Storage can be unavailable in restricted profiles. Sharing must still work online.
  try {
    const cache = await caches.open(cacheName);
    await cache.addAll(shell);
  } catch {}
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys().catch(() => [])) if (name.startsWith('ytct-shell-') && name !== cacheName) await caches.delete(name);
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const u = new URL(event.request.url);
  if (event.request.method !== 'GET' || u.origin !== self.location.origin) return;
  const path = u.pathname === '/share' ? '/' : u.pathname;
  if (!shell.includes(path)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName).catch(() => null);
    try {
      const response = await fetch(path);
      if (response.ok && cache) await cache.put(path, response.clone()).catch(() => {});
      return response;
    } catch { return (await cache?.match(path)) || Response.error(); }
  })());
});
self.addEventListener('push', event => {
  const { id, state } = event.data.json();
  event.waitUntil(self.registration.showNotification(state === 'done' ? 'Your answer is ready' : 'YTCT needs attention', {
    body: 'Tap to open the conversation.', tag: id, data: id, icon: '/icon-192.png',
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/#chat=' + encodeURIComponent(event.notification.data)));
});
