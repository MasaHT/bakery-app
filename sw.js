// Offline app-shell service worker for Jumlop Bakery Daily Entry.
// Caches UI shell & lazy screen modules; never caches live API saves/reads.
const CACHE_NAME = 'jumlop-bakery-shell-v10'; // v47: offline saves + Android background send
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './config.js',
  './api.js',
  './app.js',
  './outbox.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-192-maskable.png',
  './icons/icon-512-maskable.png',
  './screens/wholesale.js',
  './screens/expenses.js',
  './screens/production.js',
  './screens/dispatch.js',
  './screens/report.js'
];
// screens/report-full.js (full details) is not pre-cached: it is fetched the first time
// someone taps "Show full details" and then kept by the rule below.

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Navigation requests fall back to cached index.html when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put('./index.html', copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Stale-while-revalidate for static shell & lazy screen modules.
  event.respondWith(
    caches.match(req).then((cached) => {
      const net = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || net;
    })
  );
});

// Background Sync (Android Chrome). The worker NEVER sends a save and never holds the Family PIN:
// saves and the PIN live in the page's own storage, which this worker cannot read. When the connection returns
// the browser fires 'sync'; we wake an open app window (even one in the background) and let the PAGE send.
// - A window answers with how many saves are still waiting. 0 left -> done.
// - No window (app swiped away / killed), or saves still waiting -> we fail on purpose, so Chrome retries a few
//   times later; after its last try the saves simply wait for the next time the app is opened.
// There is deliberately no 'periodicsync' handler: that wake-up has no way to sign a save without the PIN.
function askWindow(client) {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve({ waiting: -1 }), 25000);
    ch.port1.onmessage = (e) => { clearTimeout(timer); resolve(e.data || { waiting: -1 }); };
    try { client.postMessage({ type: 'outbox-sync' }, [ch.port2]); } catch (err) { clearTimeout(timer); resolve({ waiting: -1 }); }
  });
}

self.addEventListener('sync', (event) => {
  if (event.tag !== 'bakery-outbox') return;
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!list.length) throw new Error('No open app window: saves wait until the app is opened.');
    const answers = await Promise.all(list.map(askWindow));
    if (answers.some((a) => a.waiting === 0)) return;
    if (event.lastChance) return;
    throw new Error('Saves still waiting: try again later.');
  })());
});
