// Offline cache for geolearn.
//
// - Built assets (/assets/*) have content hashes in their names, so they never
//   change: served cache-first.
// - The pages (Learn at / and /learn/, Explore at /explore/) are served from cache immediately and
//   refreshed in the background (stale-while-revalidate). A new deploy
//   therefore shows up on the visit after it is fetched.
// - Whenever a fresh page arrives, cached assets referenced by none of the
//   cached pages nor the page just served from cache are deleted, so old
//   versions don't pile up but the page currently loading never loses its
//   files.

const CACHE = 'geolearn';
const scope = new URL(self.registration.scope);
const PAGES = ['', 'learn/', 'explore/'].map((p) => new URL(p, scope).href);

// The cache key for a navigation, or null for anything that isn't one of the
// pages (including /learn or /explore without its slash, which the server redirects).
function pageFor(href) {
  const url = new URL(href);
  url.search = '';
  url.hash = '';
  return PAGES.includes(url.href) ? url.href : null;
}

const assetUrls = (html) =>
  [...html.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g)].map((m) => new URL(m[1], scope).href);

// Caches the assets not cached yet. On a first visit the loading screen has
// already put the data files (most of the bytes) here as it downloaded them,
// so they aren't downloaded a second time.
async function addMissing(cache, urls) {
  const missing = [];
  for (const url of urls) if (!(await cache.match(url, { ignoreVary: true }))) missing.push(url);
  await cache.addAll(missing);
}

async function storePage(cache, page, res) {
  const html = await res.clone().text();
  await cache.put(page, res);
  return html;
}

async function prune(cache, ...extra) {
  const pages = await Promise.all(PAGES.map(async (p) => (await cache.match(p))?.text() ?? ''));
  const keep = new Set([...pages, ...extra].flatMap(assetUrls));
  for (const req of await cache.keys()) {
    if (!PAGES.includes(req.url) && !keep.has(req.url)) await cache.delete(req);
  }
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      for (const page of PAGES) {
        const res = await fetch(page, { cache: 'no-cache' });
        if (!res.ok) continue;
        const html = await storePage(cache, page, res);
        await addMissing(cache, assetUrls(html));
      }
      await prune(cache);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;

  if (req.mode === 'navigate') {
    const page = pageFor(req.url);
    if (!page) return;
    e.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(page);
        const servedHtml = cached ? await cached.clone().text() : '';
        const fresh = fetch(req, { cache: 'no-cache' }).then(async (res) => {
          if (res.ok && res.type === 'basic' && !res.redirected) {
            const html = await storePage(cache, page, res.clone());
            // Fetch any new assets now so the next visit is instant too.
            await addMissing(cache, assetUrls(html));
            await prune(cache, servedHtml);
          }
          return res;
        });
        e.waitUntil(fresh.catch(() => {}));
        return cached ?? fresh;
      })(),
    );
    return;
  }

  if (url.pathname.startsWith(`${scope.pathname}assets/`)) {
    e.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        // Hashed files never change, so Vary (e.g. `Vary: Origin` on
        // crossorigin module/preload requests) can be ignored safely.
        const cached = await cache.match(req, { ignoreVary: true });
        if (cached) return cached;
        const res = await fetch(req);
        if (res.ok) await cache.put(req, res.clone());
        return res;
      })(),
    );
  }
});
