// The built site (`tg web --build` → host/web/build, or TG_SITE=<dir>): its service worker,
// run in a fake scope, precaches every file of the build (each prerendered page, the hashed
// assets, the bundle, manifest and icons) and accepts only the bundle it was built with; the
// manifest is installable and its icons exist. Skipped without a build, unless TG_SITE_TEST=1
// (CI sets it after building the site).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundleFileName, readBundle } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";
import { isCore } from "../../core/src/mod/manifest.ts";
import { checkManifest, readPng } from "./checks.ts";
import { fakeWorker } from "./fakeworker.ts";

const SITE = resolve(process.env.TG_SITE ?? fileURLToPath(new URL("../build", import.meta.url)));
const SW = join(SITE, "service-worker.js");
const skip = !existsSync(SW) && process.env.TG_SITE_TEST !== "1" && `no ${relative(process.cwd(), SW)} (tg web --build)`;
// the SW finds its base path from its own URL; any base works for the test
const BASE = "https://site.test/some/base/";

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
const files = () => walk(SITE).map((f) => relative(SITE, f).split(sep).join("/"));
const read = (rel: string) => readFileSync(join(SITE, rel));

/** Run the built worker's install against this build's files (with `override` replacing some). */
async function installBuilt(override: Record<string, Uint8Array> = {}) {
  const w = fakeWorker(`${BASE}service-worker.js`, (url) => {
    const rel = decodeURIComponent(new URL(url).pathname.slice(new URL(BASE).pathname.length));
    if (rel in override) return override[rel];
    for (const f of [rel, `${rel}index.html`]) if (f && existsSync(join(SITE, f)) && !f.endsWith("/")) return read(f);
    return rel === "" && existsSync(join(SITE, "index.html")) ? read("index.html") : null;
  });
  const g = globalThis as Record<string, unknown>;
  const saved = { self: g.self, location: g.location };
  g.self = w.scope;
  g.location = w.scope.location;   // SvelteKit's prologue reads the global
  try { await import(`${pathToFileURL(SW).href}?run=${Math.random()}`); } finally { Object.assign(g, saved); }
  return w;
}

test("built site: the service worker precaches the whole build", { skip }, async () => {
  const w = await installBuilt();
  await w.install();
  const cached = [...[...w.caches.stores.values()][0].entries.keys()].map((u) => u.slice(BASE.length)).sort();
  // Every served file except the worker itself; pages as their folder URL.
  const expected = files().filter((f) => f !== "service-worker.js" && f !== "_redirects").map((f) => f.replace(/(^|\/)index\.html$/, "$1")).sort();
  assert.deepEqual(cached, expected);
  for (const page of ["", "app/", "mods/", "about/"]) assert.ok(cached.includes(page), `page ${page || "/"}`);
  for (const f of ["bundle/tinkerglass.zip", "manifest.webmanifest", "_app/version.json"]) assert.ok(cached.includes(f), f);
  assert.ok(cached.includes("fallback.html"));
  assert.match(read("_redirects").toString(), /^([^ \n]*)\/mod\/:host\/:owner\/:repo \1\/fallback 200$/m);
  assert.match(read("_redirects").toString(), /^([^ \n]*)\/mod\/:host\/:owner\/:repo\/:tag \1\/fallback 200$/m);
  assert.match(read("_redirects").toString(), /^([^ \n]*)\/mod\/local\/:dir \1\/fallback 200$/m);
  assert.match(read("_redirects").toString(), /^([^ \n]*)\/mod\/local \1\/fallback 200$/m);
  assert.match(read("_redirects").toString(), /^([^ \n]*)\/mod\/installed\/:id \1\/fallback 200$/m);
  w.state.online = false;
  assert.equal(await (await w.fetch(`${BASE}mod/github.com/example/horizon_guide`, "navigate"))!.text(), read("fallback.html").toString());
  assert.equal(await (await w.fetch(`${BASE}mod/github.com/example/horizon_guide/v1.0.0`, "navigate"))!.text(), read("fallback.html").toString());
  assert.ok(cached.filter((f) => f.startsWith("_app/immutable/")).length >= 10, "the hashed assets");
});

test("built site: app, worker and bundle are one pair", { skip }, async () => {
  const sha = createHash("sha256").update(read("bundle/tinkerglass.zip")).digest("hex");
  assert.ok(readFileSync(SW, "utf8").includes(sha), "the worker knows this bundle's hash");
  assert.ok(files().some((f) => f.startsWith("_app/immutable/") && f.endsWith(".js") && read(f).includes(sha)), "the app knows it too");
  const w = await installBuilt({ "bundle/tinkerglass.zip": new TextEncoder().encode("another deploy's bundle") });
  await assert.rejects(w.install(), /not the bundle this version was built with/);
});

test("built site: bundle contains only core modules", {
  skip: skip || (process.env.TG_SITE_TEST !== "1" && !process.env.TG_SITE && "site validation not requested"),
}, async () => {
  const zips = files().filter((f) => /^bundle\/tinkerglass.*\.zip$/.test(f));
  assert.ok(zips.includes("bundle/tinkerglass.zip"));
  for (const f of zips) {
    const bundle = await readBundle(read(f), "local");
    assert.ok(bundle.meta.mods.every(({ manifest }) => isCore(manifest.id)), f);
    assert.equal(f, `bundle/${bundleFileName(bundle.meta.platform ?? device.platform)}`, "each bundle is under its own platform's name");
  }
});

test("built site: installable manifest with existing icons, linked from every page", { skip }, () => {
  const url = `${BASE}manifest.webmanifest`;
  const manifest = JSON.parse(read("manifest.webmanifest").toString()) as { name: string };
  const { start, icons } = checkManifest(manifest, url);
  assert.ok(existsSync(join(SITE, start.pathname.slice(new URL(BASE).pathname.length), "index.html")), "start_url is a page");
  for (const i of icons) {
    const png = readPng(read(i.url.pathname.slice(new URL(BASE).pathname.length)));
    assert.deepEqual([png.w, png.h], [i.size, i.size], i.src);
  }
  for (const page of files().filter((f) => f.endsWith(".html")))
    assert.match(read(page).toString(), /<link rel="manifest" href="(?:[^"]*\/)?manifest\.webmanifest"/, page);
  const kind = process.env.TG_SITE_KIND;
  if (kind) {
    assert.ok(["official", "preview", "dev"].includes(kind), `unknown site kind: ${kind}`);
    if (kind === "dev") assert.match(manifest.name, /development/);
    else if (kind === "preview") assert.match(manifest.name, /preview/);
    else assert.equal(manifest.name, "tinkerglass");
  }
});
