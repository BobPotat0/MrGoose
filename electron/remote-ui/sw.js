// Mr Goose remote — service worker.
// Its only job: receive a generic notification click (from a page-shown notification) and
// open/focus the phone tab on the screen the desktop pointed it at. No payload or Arena text
// ever travels through here; the notification carries only a title/body/URL path.
'use strict';

self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event && event.data ? event.data.json() : {}; } catch { data = {}; }
  const title = String(data.title || 'Mr Goose').slice(0, 60);
  const body = String(data.body || 'Open Mr Goose').slice(0, 140);
  const url = typeof data.url === 'string' && data.url.startsWith('/') ? data.url.slice(0, 300) : '/';
  const tag = String(data.tag || 'mrgoose').slice(0, 80);
  event.waitUntil(self.registration.showNotification(title, {
    body, tag, icon: '/icon.png', badge: '/icon.png',
    data: { url }, renotify: false,
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  let path = '/';
  try {
    const data = event.notification && event.notification.data;
    if (data && typeof data.url === 'string' && data.url.startsWith('/')) path = data.url.slice(0, 300);
  } catch { /* default to inbox */ }
  let target;
  try { target = new URL(path, self.registration.scope).href; } catch { target = self.registration.scope; }
  event.waitUntil((async () => {
    const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientsList) {
      try {
        const u = new URL(client.url);
        const t = new URL(target);
        if (u.origin === t.origin) {
          if (u.pathname === t.pathname && u.search === t.search) {
            await client.focus();
            return;
          }
          if ('navigate' in client) {
            try {
              const navigated = await client.navigate(target);
              await (navigated || client).focus();
              return;
            } catch { /* fall through to open a new window */ }
          }
        }
      } catch { /* try the next client */ }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
