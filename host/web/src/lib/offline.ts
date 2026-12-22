// The service worker's logic (src/service-worker/index.ts only passes in the build's file lists).
// No SvelteKit imports, so tests run it against a fake worker scope.
//
// One cache per build holds the whole site: every prerendered page, the hashed code, the static
// files and the mod bundle. Everything in it is served from that cache only, never from the
// network, so a page, its code and its bundle always come from the same build, online or offline.
// A new build installs into a cache of its own next to the old one and waits; it takes over only
// when the page asks (the user clicked "Reload", see update.svelte.ts) or when no tab uses the
// old one any more. Then the old caches are deleted.

export interface Build {
  /** SvelteKit's version name: one per build */
  version: string;
  /** paths relative to the base path, as `$app/manifest` lists them ("" is the start page) */
  prerendered: string[];
  immutable: string[];
  assets: string[];
  /** the paths of the bundles and the sha256 of those this build was made with */
  bundles: { path: string; sha256: string }[];
}

interface Extendable { waitUntil(p: Promise<unknown>): void }
interface FetchEventLike extends Extendable { request: Request; respondWith(r: Response | Promise<Response>): void }
interface MessageEventLike { data: unknown }

/** The parts of ServiceWorkerGlobalScope this file uses. */
export interface WorkerScope {
  location: { href: string };
  caches: CacheStorage;
  crypto: Crypto;
  fetch(input: Request): Promise<Response>;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  addEventListener(type: "install" | "activate", listener: (e: Extendable) => void): void;
  addEventListener(type: "fetch", listener: (e: FetchEventLike) => void): void;
  addEventListener(type: "message", listener: (e: MessageEventLike) => void): void;
}

/** the page asks a waiting worker to take over with this message */
export const SKIP_WAITING = "skip-waiting";
/** SvelteKit's version file (`updated.check()`): from the cache, it always names the running build */
const VERSION_FILE = "_app/version.json";

/** Everything precached, as paths relative to the base path. */
export const precachePaths = (b: Build) => [...new Set([...b.prerendered, VERSION_FILE, ...b.assets, ...b.immutable, "fallback.html"])];

/** Cache names carry the base path: other sites under the same origin (GitHub project pages) keep theirs. */
export const cacheName = (base: URL, version: string) => `tinkerglass ${base.pathname} ${version}`;

export async function sha256Hex(crypto: Crypto, data: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function serviceWorker(scope: WorkerScope, build: Build) {
  const base = new URL("./", scope.location.href);   // the worker lives at <base>/service-worker.js
  const name = cacheName(base, build.version);
  const prefix = cacheName(base, "");
  const urls = precachePaths(build).map((p) => new URL(p, base).href);
  const precached = new Set(urls);
  const bundles = new Map(build.bundles.map((b) => [new URL(b.path, base).href, b.sha256]));

  async function fill() {
    const cache = await scope.caches.open(name);
    try {
      await Promise.all(urls.map(async (url) => {
        // past the HTTP cache: the files of this build, not an older copy the browser kept
        let res = await scope.fetch(new Request(url, { cache: "reload" }));
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        if (bundles.has(url) && (await sha256Hex(scope.crypto, await res.clone().arrayBuffer())) !== bundles.get(url))
          throw new Error(`${url} is not the bundle this version was built with (a deploy in progress?)`);
        // a redirected response can't answer a navigation: keep a plain copy
        if (res.redirected) res = new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
        await cache.put(url, res);
      }));
    } catch (e) {
      // the install fails and the old version stays; the browser tries again on a later visit
      await scope.caches.delete(name);
      throw e;
    }
  }

  async function answer(url: string, req: Request): Promise<Response> {
    const hit = await (await scope.caches.open(name)).match(url);
    return hit ?? scope.fetch(req);   // only if the browser evicted the cache; the app checks the bundle's hash itself
  }

  scope.addEventListener("install", (e) => e.waitUntil(fill()));

  scope.addEventListener("activate", (e) => e.waitUntil((async () => {
    for (const key of await scope.caches.keys()) if (key.startsWith(prefix) && key !== name) await scope.caches.delete(key);
    await scope.clients.claim();   // first visit: this page works offline without a reload
  })()));

  scope.addEventListener("message", (e) => {
    if (e.data === SKIP_WAITING) void scope.skipWaiting();
  });

  scope.addEventListener("fetch", (e) => {
    const req = e.request;
    if (req.method !== "GET") return;
    const url = new URL(req.url);
    const search = url.search;
    url.search = "";
    url.hash = "";
    if (precached.has(url.href)) e.respondWith(answer(url.href, req));
    else if (req.mode === "navigate" && url.origin === base.origin &&
      url.pathname.startsWith(`${base.pathname}mod/`) &&
      /^mod\/(?:local(?:\/[^/]+)?|[^/]*\.[^/]+\/[^/]+\/[^/]+(?:\/[^/]+)?)\/?$/.test(url.pathname.slice(base.pathname.length)))
      e.respondWith(answer(new URL("fallback.html", base).href, req));
    // /app → /app/, as the static host would redirect (pages are folders: trailingSlash "always")
    else if (req.mode === "navigate" && precached.has(`${url.href}/`)) e.respondWith(Response.redirect(`${url.href}/${search}`, 301));
    // anything else (other origins, files outside the build) goes to the network untouched
  });
}
