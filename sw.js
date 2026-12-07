'use strict';
/* Margarita's Garden service worker — V3.
   - Core cache: app shell + reference photos. Installs all-or-nothing, so a broken
     upload never replaces a working version.
   - Model cache (margaritas-garden-model-*): filled by the page only when Mom chooses
     to download photo recognition; never deleted by an app update.
   - No automatic takeover: the page shows "Update now" and the user decides.
   - Only caches starting with "margaritas-garden-" are ever touched (shared GitHub Pages origin). */
const VERSION = '3.0.0';
const CORE = 'margaritas-garden-core-' + VERSION;
const ASSETS = /*ASSETS*/["./", "./index.html", "./style.css", "./data.js", "./recognize.js", "./app.js", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png", "./credits.html", "./img/bulb.svg", "./img/cactus.svg", "./img/dieffenbachia.svg", "./img/ficus.svg", "./img/jewel.svg", "./img/kalanchoe.svg", "./img/monstera.svg", "./img/orchid.svg", "./img/public-bulb.jpg", "./img/public-cactus.jpg", "./img/public-dieffenbachia.jpg", "./img/public-ficus.jpg", "./img/public-jewel.jpg", "./img/public-kalanchoe.jpg", "./img/public-monstera.jpg", "./img/public-orchid.jpg", "./img/unknown.svg", "./model/manifest.json"];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CORE);
    await Promise.all(ASSETS.map(async a => {
      const r = await fetch(a, { cache: 'reload' });
      if (!r.ok) throw new Error(a + ' ' + r.status);
      await c.put(a, r);
    }));
    // Activate straight away on first install, or when replacing a V1/V2 worker (those pages
    // have no "Update now" button). V3+ updates wait for the user's tap.
    const keys = await caches.keys();
    const v3Running = keys.some(k => k.startsWith('margaritas-garden-core-') && k !== CORE);
    if (!self.registration.active || !v3Running) await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      const ours = k.startsWith('margaritas-garden-');
      const isModel = k.startsWith('margaritas-garden-model-');
      if (ours && !isModel && k !== CORE) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (e.data?.type === 'STATUS' && e.ports[0]) {
    (async () => {
      const c = await caches.open(CORE);
      let missing = 0;
      for (const a of ASSETS) if (!(await c.match(a))) missing++;
      e.ports[0].postMessage({ version: VERSION, total: ASSETS.length, missing });
    })();
  }
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || !req.url.startsWith(self.registration.scope)) return;
  e.respondWith((async () => {
    const core = await caches.open(CORE);
    const hit = await core.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') {
      try { return await fetch(req); } catch (err) { return (await core.match('./index.html')) || Response.error(); }
    }
    const model = await caches.match(req, { ignoreSearch: true });
    if (model) return model;
    return fetch(req);
  })());
});
