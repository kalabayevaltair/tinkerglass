// The service worker's logic (lib/offline.ts) against a fake scope: what it caches, what it
// serves, and that a build never mixes with another one's files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { cacheName, serviceWorker, SKIP_WAITING, type Build } from "../src/lib/offline.ts";
import { fakeWorker } from "./fakeworker.ts";

const ORIGIN = "https://example.test";
const BASE = `${ORIGIN}/tinkerglass/`;
const zip = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function site(version: string, bundle = zip(`bundle ${version}`), n3 = zip(`N3 bundle ${version}`)) {
  const files: Record<string, BodyInit> = {
    "": `<html>start ${version}</html>`, "app/": `<html>app ${version}</html>`, "mods/": "<html>mods</html>",
    "fallback.html": `<html>shell ${version}</html>`,
    "_app/version.json": JSON.stringify({ version }), "favicon.svg": "<svg/>", "bundle/tinkerglass.zip": bundle, "bundle/tinkerglass-zv300.zip": n3,
    "manifest.webmanifest": "{}", [`_app/immutable/entry/start.${version}.js`]: "start()",
  };
  const build: Build = {
    version, prerendered: ["", "app/", "mods/", "manifest.webmanifest"], assets: ["favicon.svg", "bundle/tinkerglass.zip", "bundle/tinkerglass-zv300.zip"],
    immutable: [`_app/immutable/entry/start.${version}.js`], bundles: [{ path: "bundle/tinkerglass.zip", sha256: sha(bundle) }, { path: "bundle/tinkerglass-zv300.zip", sha256: sha(n3) }],
  };
  return { files, build };
}

/** a worker for `build` on a server that currently serves `served` */
function worker(build: Build, served: Record<string, BodyInit>) {
  const w = fakeWorker(`${BASE}service-worker.js`, (url) => (url.startsWith(BASE) ? served[url.slice(BASE.length)] ?? null : null));
  serviceWorker(w.scope, build);
  return w;
}

test("install caches every page, asset and the bundle, past the HTTP cache", async () => {
  const { files, build } = site("1");
  const w = worker(build, files);
  await w.install();
  const cache = w.caches.stores.get(cacheName(new URL(BASE), "1"))!;
  assert.deepEqual([...cache.entries.keys()].sort(), Object.keys(files).map((p) => BASE + p).sort());
  for (const r of w.state.requests) assert.equal(r.cache, "reload", r.url);
});

test("a bundle that isn't this build's fails the install and leaves no cache", async () => {
  const { files, build } = site("2");
  for (const path of ["bundle/tinkerglass.zip", "bundle/tinkerglass-zv300.zip"])
    await assert.rejects(worker(build, { ...files, [path]: zip("bundle of another deploy") }).install(), /not the bundle this version was built with/);
  const w = worker(build, { ...files, "bundle/tinkerglass.zip": zip("bundle of another deploy") });
  await assert.rejects(w.install(), /not the bundle this version was built with/);
  assert.deepEqual(await w.caches.keys(), []);
});

test("a missing file fails the install (no half-cached site)", async () => {
  const { files, build } = site("3");
  const { "mods/": _, ...rest } = files;
  const w = worker(build, rest);
  await assert.rejects(w.install(), /mods\/: HTTP 404/);
  assert.deepEqual(await w.caches.keys(), []);
});

test("pages, code and bundle come from the cache only, offline too", async () => {
  const { files, build } = site("4");
  const served = { ...files };
  const w = worker(build, served);
  await w.install();
  served["app/"] = "<html>app of the next deploy</html>";   // the server moved on
  w.state.online = false;
  assert.equal(await (await w.fetch(`${BASE}app/`, "navigate"))!.text(), "<html>app 4</html>");
  assert.equal(await (await w.fetch(`${BASE}?utm=x`, "navigate"))!.text(), "<html>start 4</html>");
  assert.equal(await (await w.fetch(`${BASE}bundle/tinkerglass.zip`))!.text(), "bundle 4");
  assert.equal(await (await w.fetch(`${BASE}mod/github.com/example/horizon_guide?x=1`, "navigate"))!.text(), "<html>shell 4</html>");
  assert.equal(await (await w.fetch(`${BASE}mod/github.com/example/horizon_guide/`, "navigate"))!.text(), "<html>shell 4</html>");
  assert.equal(await (await w.fetch(`${BASE}mod/github.com/example/horizon_guide/v1.0.0`, "navigate"))!.text(), "<html>shell 4</html>");
  assert.equal(await (await w.fetch(`${BASE}mod/local/my%20mod`, "navigate"))!.text(), "<html>shell 4</html>");
  assert.equal(await (await w.fetch(`${BASE}mod/local`, "navigate"))!.text(), "<html>shell 4</html>");
  const r = (await w.fetch(`${BASE}app?x=1`, "navigate"))!;   // as the static host: /app → /app/
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), `${BASE}app/?x=1`);
  // not ours: left to the network
  assert.equal(await w.fetch("https://other.test/app/", "navigate"), undefined);
  assert.equal(await w.fetch(`${BASE}unknown.txt`), undefined);
  assert.equal(await w.fetch(`${BASE}app/`, "cors", "POST"), undefined);
  assert.equal(await w.fetch(`${BASE}mod/github.com/example/horizon_guide`, "cors"), undefined);
  assert.equal(await w.fetch(`${BASE}mod/github.com/example/horizon_guide/extra/path`, "navigate"), undefined);
  assert.equal(await w.fetch(`${BASE}mod/local/my-mod/extra`, "navigate"), undefined);
  assert.equal(await w.fetch("https://other.test/tinkerglass/mod/github.com/example/horizon_guide", "navigate"), undefined);
});

test("activation deletes this site's older caches, not other sites' on the origin, and takes control", async () => {
  const one = site("5"), two = site("6");
  const old = worker(one.build, one.files);
  await old.install();
  const w = worker(two.build, two.files);
  w.caches.stores = old.caches.stores;   // same origin, same CacheStorage
  const other = cacheName(new URL(`${ORIGIN}/other-project/`), "1");
  await w.caches.open(other);
  await w.install();
  assert.equal((await w.caches.keys()).length, 3);   // a new build waits next to the running one
  await w.activate();
  assert.deepEqual((await w.caches.keys()).sort(), [cacheName(new URL(BASE), "6"), other].sort());
  assert.equal(w.state.claimed, 1);
});

test("a waiting worker takes over only when the page asks", async () => {
  const { files, build } = site("7");
  const w = worker(build, files);
  await w.install();
  await w.message("hello");
  assert.equal(w.state.skipped, 0);
  await w.message(SKIP_WAITING);
  assert.equal(w.state.skipped, 1);
});
