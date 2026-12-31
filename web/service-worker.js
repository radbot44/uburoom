// @ts-check
/* uburoom's service worker. It keeps the app shell and player files of one build (the server prepends
 * `self.uburoomBuild`: the cache name and file list, see server/http/app-shell.js) and serves them from that
 * cache. Anything not on the list, which includes every API, sign-in, socket and media request, is left to the
 * network untouched and never stored. A page loads from the network first; only when the server can't be reached
 * does it get the offline shell. */
/// <reference lib="webworker" />
const sw =
  /** @type {ServiceWorkerGlobalScope & {uburoomBuild: {cache: string, files: string[], reserved: string[]}}} */ (
    /** @type {unknown} */ (self)
  );
const { cache: CACHE, files: FILES, reserved: RESERVED } = sw.uburoomBuild;
const KEPT = new Set(FILES);
const SHELL = '/offline';
/** The addresses of the watch page, which the offline shell stands in for: not uburoom's other pages. */
const DOCUMENT = /^\/(?:|([a-z0-9_-]+)|(?:join|room)\/[^/]+)$/i;
const isDocument = pathname => {
  const match = DOCUMENT.exec(pathname);
  return !!match && !RESERVED.includes(match[1]?.toLowerCase());
};
/** Server answers that mean it can't be reached (from a proxy in front of it). */
const UNREACHABLE = new Set([502, 503, 504]);
/** Pages that came from a server newer than this build: their files come from the network until the update lands. */
const newer = new Set();

sw.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Revalidate against the server, so no file from an older build in the HTTP cache slips into this one.
      await cache.addAll(FILES.map(file => new Request(file, { cache: 'no-cache' })));
      // A new build replaces the old at once: pages from the old server can't keep working against the new one.
      await sw.skipWaiting();
    })(),
  );
});

sw.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys())
        if (name.startsWith('uburoom-') && name !== CACHE) await caches.delete(name);
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;
  if (request.mode === 'navigate') {
    if (isDocument(url.pathname)) event.respondWith(navigate(event));
    return;
  }
  if (!KEPT.has(url.pathname) || url.search || request.headers.has('range') || newer.has(event.clientId)) return;
  event.respondWith((async () => (await (await caches.open(CACHE)).match(url.pathname)) || fetch(request))());
});

/** @param {FetchEvent} event */
async function navigate(event) {
  try {
    const response = await fetch(event.request);
    if (!UNREACHABLE.has(response.status)) {
      const build = response.headers.get('Uburoom-Build');
      if (build && build !== CACHE) {
        if (event.resultingClientId) newer.add(event.resultingClientId);
        void sw.registration.update().catch(() => {});
      }
      return response;
    }
  } catch {
    /* The server can't be reached: the offline shell. */
  }
  return (await (await caches.open(CACHE)).match(SHELL)) || Response.error();
}
