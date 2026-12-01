// Service worker: keeps the app usable offline and shows push notifications.
// Bump VERSION whenever app files change so phones pick up the new version.
const VERSION = 'class-dashboard-v13';
const SHELL = [
  './',
  'index.html',
  'styles.css',
  'manifest.webmanifest',
  'manifest-pink.webmanifest',
  'vendor/supabase.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'icons/icon-pink.svg',
  'icons/icon-192-pink.png',
  'icons/icon-512-pink.png',
  'icons/apple-touch-icon-pink.png',
  'js/app.js',
  'js/assistant.js',
  'js/colors.js',
  'js/command.js',
  'js/components.js',
  'js/config.js',
  'js/dates.js',
  'js/drag.js',
  'js/editor.js',
  'js/planner.js',
  'js/push.js',
  'js/quickadd.js',
  'js/state.js',
  'js/store.js',
  'js/term.js',
  'js/util.js',
  'js/views/classes.js',
  'js/views/day.js',
  'js/views/settings.js',
  'js/views/tasks.js',
  'js/views/today.js',
  'js/views/week.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Network first, so you always get the newest version when online; the cache is the offline fallback.
// App files are re-checked with the server every time (GitHub Pages would otherwise let the browser
// reuse them for 10 minutes after an update, mixing old and new files).
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  const fresh = event.request.mode === 'navigate' ? fetch(event.request) : fetch(event.request, { cache: 'no-cache' });
  event.respondWith(
    fresh
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }).then((hit) => hit || caches.match('index.html'))),
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'Class Dashboard', {
      body: data.body || '',
      icon: 'icons/icon-192.png',
      badge: 'icons/icon-192.png',
      tag: data.tag || undefined,
      data: { url: data.url || './#today' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || './#today', self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          client.navigate?.(target);
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
