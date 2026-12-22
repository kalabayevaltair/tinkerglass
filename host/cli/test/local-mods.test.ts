import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, resolveConfig } from "vite";
import { BUNDLE_SCHEMA, writeBundle } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { readModImages, selectBuildMods } from "../src/build.ts";
import { watchLocalMods } from "../src/local-watch.ts";
import { devServerEnv, selectedLocalMods, serveStatic, staticServer } from "../src/web.ts";
import { modProxy } from "../src/proxy-dev.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));

test("release images are read from the mod checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-images-test-"));
  try {
    mkdirSync(join(dir, "screenshots"));
    writeFileSync(join(dir, "screenshots", "menu.png"), "image");
    const manifest = validateManifest({
      schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
      platforms: { zv902: "1.0.1600" }, sdk: "^1.0.0",
      build: { preload: { src: ["main.c"] } }, images: ["screenshots/menu.png"],
    });
    assert.deepEqual(readModImages(dir, manifest).get("screenshots/menu.png"), new TextEncoder().encode("image"));
    unlinkSync(join(dir, "screenshots", "menu.png"));
    assert.throws(() => readModImages(dir, manifest), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("PR static server serves mod routes from the shell without rewriting other paths", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-static-test-"));
  writeFileSync(join(tmp, "fallback.html"), "mod shell");
  writeFileSync(join(tmp, "index.html"), "home");
  const server = staticServer(tmp);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server address");
    const base = `http://127.0.0.1:${address.port}`;
    for (const path of ["/mod/github.com/example/horizon_guide", "/mod/github.com/example/horizon_guide/?x=1",
      "/mod/github.com/example/horizon_guide/v1.0.0", "/mod/github.com/example/horizon_guide/v1.0.0/?x=1",
      "/mod/local", "/mod/local/my%20mod", "/mod/local/my%20mod/?x=1",
      "/mod/installed/alpha", "/mod/installed/alpha/?x=1"]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "mod shell");
    }
    assert.equal((await fetch(base + "/mod/github.com/example/horizon_guide/extra/path")).status, 404);
    assert.equal((await fetch(base + "/mod/local/my-mod/extra")).status, 404);
    assert.equal((await fetch(base + "/mod/installed/alpha/extra")).status, 404);
    assert.equal((await fetch(base + "/unknown")).status, 404);
    assert.equal(await (await fetch(base + "/")).text(), "home");
    // a path that is no valid percent-encoding is a bad request, not a crash of the server
    const bad = await new Promise<number>((resolve, reject) => {
      http.get(`${base}/%E0%A4%A`, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on("error", reject);
    });
    assert.equal(bad, 400);
    assert.equal((await fetch(base + "/")).status, 200);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("dev server exposes local mods even when the parent environment is production", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-vite-env-test-"));
  try {
    writeFileSync(join(tmp, "probe.js"), "export const local = import.meta.env.DEV && import.meta.env.VITE_TG_LOCAL_MODS;");
    const script = `
      import { createServer } from "vite";
      const server = await createServer({ configFile: false, root: process.argv[1],
        server: { host: "127.0.0.1", port: 0 }, logLevel: "silent" });
      try {
        await server.listen();
        const address = server.httpServer.address();
        const code = await (await fetch("http://127.0.0.1:" + address.port + "/probe.js")).text();
        const module = await import("data:text/javascript," + encodeURIComponent(code));
        console.log(JSON.stringify(module.local));
      } finally { await server.close(); }
    `;
    const local = JSON.stringify([{ id: "background", directory: "my checkout" }]);
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script, tmp], {
      cwd: root, env: devServerEnv({ ...process.env, NODE_ENV: "production", VITE_TG_LOCAL_MODS: local }),
      encoding: "utf8",
    });
    assert.equal(JSON.parse(output.trim()), local);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("dev proxy starts with Vite, exposes its dynamic port, and survives restart", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-vite-proxy-test-"));
  const original = { ...process.env };
  process.env.TG_MOD_PROXY_PORT = "0";
  process.env.TG_MOD_PROXY_DIR = join(tmp, "proxy");
  process.env.TG_MOD_PROXY_LOCAL = "1";
  delete process.env.TG_MOD_PROXY_DISABLED;
  writeFileSync(join(tmp, "probe.js"), "export const proxy = import.meta.env.VITE_TG_MOD_PROXY;");
  const config = {
    configFile: false as const, root: tmp, plugins: [modProxy()], logLevel: "silent" as const,
    server: { host: "127.0.0.1", port: 0 },
  };
  let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
  try {
    await resolveConfig(config, "serve");
    assert.equal(process.env.VITE_TG_MOD_PROXY, original.VITE_TG_MOD_PROXY);
    server = await createViteServer(config);
    await server.listen();
    const check = async () => {
      const proxy = server!.config.env.VITE_TG_MOD_PROXY;
      assert.match(proxy, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal((await fetch(`${proxy}/health`)).status, 200);
      const address = server!.httpServer!.address();
      if (!address || typeof address === "string") throw new Error("Missing Vite address");
      const code = await (await fetch(`http://127.0.0.1:${address.port}/probe.js`)).text();
      const module: { proxy: string } = await import(`data:text/javascript,${encodeURIComponent(code)}`);
      assert.equal(module.proxy, proxy);
    };
    await check();
    const first = server.config.env.VITE_TG_MOD_PROXY;
    process.env.TG_MOD_PROXY_PORT = new URL(first).port;
    await server.restart();
    await check();
    assert.equal(server.config.env.VITE_TG_MOD_PROXY, first);
    await server.close();
    server = undefined;
    await assert.rejects(fetch(`${first}/health`));
  } finally {
    await server?.close();
    for (const key of ["TG_MOD_PROXY_PORT", "TG_MOD_PROXY_DIR", "TG_MOD_PROXY_DISABLED", "TG_MOD_PROXY_LOCAL"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Vite config loading does not bind the proxy port", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-vite-proxy-bind-test-"));
  const occupied = createServer();
  await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const address = occupied.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const original = { ...process.env };
  process.env.TG_MOD_PROXY_PORT = String(address.port);
  process.env.TG_MOD_PROXY_DIR = join(tmp, "proxy");
  process.env.TG_MOD_PROXY_LOCAL = "1";
  delete process.env.TG_MOD_PROXY_DISABLED;
  const config = { configFile: false as const, root: tmp, plugins: [modProxy()], logLevel: "silent" as const };
  let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
  try {
    await resolveConfig(config, "serve");
    server = await createViteServer(config);
    await assert.rejects(server.listen(), /EADDRINUSE/);
  } finally {
    await server?.close();
    await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
    for (const key of ["TG_MOD_PROXY_PORT", "TG_MOD_PROXY_DIR", "TG_MOD_PROXY_DISABLED", "TG_MOD_PROXY_LOCAL"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

function writeMod(dir: string, id: string, maturity: "stable" | "alpha" | "beta" = "stable", requires?: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "mod.json"), JSON.stringify({
    schema: 3, sdk: ">=1.0.0", id, name: id, version: "1.0.0", maturity,
    platforms: { zv902: "1.0.1600" },
    summary: "local", build: { preload: { src: ["main.c"] } }, ...(requires ? { requires } : {}),
  }));
}

function makeProjectRoot(root = mkdtempSync(join(tmpdir(), "tg-local-project-test-"))) {
  mkdirSync(join(root, "device/core/menu"), { recursive: true });
  writeFileSync(join(root, "device/core/menu/mod.json"), JSON.stringify({
    schema: 2, id: "core.menu", name: "Menu", version: "1.0.0", summary: "core",
    build: { preload: { src: ["main.c"] } },
  }));
  return root;
}

test("local mods are discovered from ./mods-external and reject duplicate IDs", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-local-mod-test-"));
  try {
    const project = makeProjectRoot(join(tmp, "project"));
    const first = join(project, "mods-external", "sounds");
    writeMod(first, "sounds");
    const selected = selectBuildMods(project, {});
    assert.deepEqual(selectedLocalMods(project).map(({ manifest, directory }) => [manifest.id, directory]), [["sounds", "sounds"]]);
    assert.equal(selected.filter((mod) => mod.manifest.id === "sounds").length, 1);
    assert.equal(resolve(selected.find((mod) => mod.manifest.id === "sounds")!.dir), first);
    assert.ok(!selectBuildMods(project, { only: ["background"] })
      .some((mod) => mod.manifest.id === "sounds"));
    writeMod(join(project, "mods-external", "duplicate"), "sounds");
    assert.throws(() => selectBuildMods(project, {}), /duplicate local mod id sounds/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("build selection gates tracked alpha mods but includes local checkouts", () => {
  const project = makeProjectRoot();
  try {
    writeFileSync(join(project, "device/core/menu/mod.json"), JSON.stringify({
      schema: 2, id: "core.menu", name: "Menu", version: "1.0.0", summary: "core", experimental: true,
      build: { preload: { src: ["main.c"] } },
    }));
    writeMod(join(project, "mods", "alpha"), "alpha", "alpha");
    writeMod(join(project, "mods", "beta"), "beta", "beta");
    writeMod(join(project, "mods-external", "local"), "local", "alpha");
    assert.deepEqual(selectBuildMods(project, {}).map(({ manifest }) => manifest.id), ["core.menu", "beta", "local"]);
    assert.deepEqual(selectBuildMods(project, { experimental: true }).map(({ manifest }) => manifest.id), ["core.menu", "alpha", "beta", "local"]);
    assert.deepEqual(selectBuildMods(project, { only: ["alpha"] }).map(({ manifest }) => manifest.id), ["core.menu", "alpha"]);
    assert.deepEqual(selectBuildMods(project, { coreOnly: true }).map(({ manifest }) => manifest.id), ["core.menu"]);
    writeMod(join(project, "mods-external", "local"), "local", "alpha", { alpha: "^1.0.0" });
    assert.deepEqual(selectBuildMods(project, {}).map(({ manifest }) => manifest.id), ["core.menu", "alpha", "beta", "local"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("external mods can be a checkout or contain immediate child checkouts", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-mod-group-test-"));
  try {
    const project = makeProjectRoot(join(tmp, "project"));
    const group = join(project, "mods-external");
    writeMod(join(group, "zulu"), "zulu");
    writeMod(join(group, "alpha"), "alpha");
    writeMod(join(group, "ignored", "nested"), "nested");
    writeMod(join(tmp, "linked"), "linked");
    symlinkSync(join(tmp, "linked"), join(group, "link"), "junction");
    writeFileSync(join(group, "README"), "not a mod");
    const local = selectBuildMods(project, {}).filter(({ manifest }) => manifest.schema === 3);
    assert.deepEqual(local.map(({ manifest }) => manifest.id), ["alpha", "linked", "zulu"]);
    assert.deepEqual(selectedLocalMods(project).map(({ manifest, directory }) => [manifest.id, directory]),
      [["alpha", "alpha"], ["linked", "link"], ["zulu", "zulu"]]);
    assert.deepEqual(selectBuildMods(project, { only: ["zulu"] })
      .filter(({ manifest }) => manifest.schema === 3).map(({ manifest }) => manifest.id), ["zulu"]);
    writeMod(join(group, "duplicate"), "alpha");
    assert.throws(() => selectBuildMods(project, {}), /duplicate local mod id alpha/);
    rmSync(join(group, "duplicate"), { recursive: true, force: true });
    mkdirSync(join(group, "empty"));
    assert.deepEqual(selectBuildMods(project, {}).filter(({ manifest }) => manifest.schema === 3)
      .map(({ manifest }) => manifest.id), ["alpha", "linked", "zulu"]);
    writeMod(group, "parent");
    assert.deepEqual(selectBuildMods(project, {})
      .filter(({ manifest }) => manifest.schema === 3).map(({ manifest }) => manifest.id), ["parent"]);
    assert.deepEqual(selectedLocalMods(project).map(({ manifest, directory }) => [manifest.id, directory]), [["parent", ""]]);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("external checkouts override tracked mods only in development builds", () => {
  const project = makeProjectRoot();
  try {
    const tracked = join(project, "mods", "sounds");
    const local = join(project, "mods-external", "custom");
    writeMod(tracked, "sounds");
    writeMod(local, "sounds", "beta");
    assert.equal(selectBuildMods(project, {}).find(({ manifest }) => manifest.id === "sounds")?.dir, local);
    assert.deepEqual(selectedLocalMods(project).map(({ directory }) => directory), ["custom"]);
    assert.deepEqual(selectBuildMods(project, { coreOnly: true }).map(({ manifest }) => manifest.id), ["core.menu"]);
    assert.equal(selectBuildMods(project, { externalMod: tracked }).find(({ manifest }) => manifest.id === "sounds")?.dir, tracked);
    writeMod(join(project, "mods", "duplicate"), "sounds");
    assert.throws(() => selectBuildMods(project, {}), /duplicate tracked mod id sounds/);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("default builds include local mods and core-only builds exclude them", () => {
  const project = makeProjectRoot();
  try {
    const selected = selectBuildMods(project, { coreOnly: true });
    assert.deepEqual(selectBuildMods(project, {}), selected);
    mkdirSync(join(project, "mods"));
    assert.deepEqual(selectBuildMods(project, {}), selected);
    writeMod(join(project, "mods", "sounds"), "sounds");
    const defaultMods = selectBuildMods(project, {});
    assert.ok(selected.length > 0);
    assert.ok(selected.every(({ manifest }) => manifest.id.startsWith("core.")));
    assert.ok(defaultMods.some(({ manifest }) => manifest.id === "sounds"));
    assert.deepEqual(defaultMods.filter(({ manifest }) => manifest.id.startsWith("core.")), selected);
    assert.throws(() => selectBuildMods(project, { coreOnly: true, only: ["sounds"] }), /cannot be combined/);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("static site builds reject bundles containing local mods", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-static-bundle-test-"));
  try {
    const manifest = validateManifest({
      schema: 3, sdk: ">=1.0.0", id: "sounds", name: "Sounds", version: "1.0.0",
      platforms: { zv902: "1.0.1600" },
      summary: "local", build: { preload: { src: ["main.c"] } },
    });
    const zip = join(tmp, "bundle.zip");
    writeFileSync(zip, writeBundle({
      schema: BUNDLE_SCHEMA, name: "tinkerglass", version: "0.1.0", sdk: device.sdk,
      runtime: { files: [] }, mods: [{ manifest, files: [] }],
    }, new Map()));
    const result = spawnSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "web", "--build", `--bundle=${zip}`, "--json",
    ], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /static sites require a core-only bundle/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("platform builds do not read in-tree mod manifests", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-core-only-test-"));
  try {
    mkdirSync(join(tmp, "device/core/menu"), { recursive: true });
    mkdirSync(join(tmp, "mods/broken"), { recursive: true });
    writeFileSync(join(tmp, "device/core/menu/mod.json"), JSON.stringify({
      schema: 2, id: "core.menu", name: "Menu", version: "1.0.0", summary: "core",
      build: { preload: { src: ["main.c"] } },
    }));
    writeFileSync(join(tmp, "mods/broken/mod.json"), "not json");
    assert.throws(() => selectBuildMods(tmp, {}), SyntaxError);
    assert.deepEqual(selectBuildMods(tmp, { coreOnly: true }).map(({ manifest }) => manifest.id), ["core.menu"]);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("platform builds reject non-core manifests in device/core", () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-core-manifest-test-"));
  try {
    mkdirSync(join(tmp, "device/core/example"), { recursive: true });
    writeFileSync(join(tmp, "device/core/example/mod.json"), JSON.stringify({
      schema: 3, sdk: ">=1.0.0", id: "example", name: "Example", version: "1.0.0",
      platforms: { zv902: "1.0.1600" },
      summary: "external mod", build: { preload: { src: ["main.c"] } },
    }));
    assert.throws(() => selectBuildMods(tmp, {}), /device\/core only permits core modules/);
    assert.throws(() => selectBuildMods(tmp, { coreOnly: true }), /device\/core only permits core modules/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("watching local mods serializes builds and retries after a failure", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-local-watch-test-"));
  writeMod(tmp, "watch");
  const errors: unknown[] = [];
  let builds = 0, concurrent = 0, maximum = 0;
  let release: (() => void) | undefined;
  const close = watchLocalMods([tmp], async () => {
    builds++;
    maximum = Math.max(maximum, ++concurrent);
    try {
      if (builds === 1) await new Promise<void>((resolve) => { release = resolve; });
      if (builds === 2) throw new Error("build failed");
    } finally { concurrent--; }
  }, (e) => errors.push(e), (e) => errors.push(e));
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await sleep(50);
    assert.ok(check(), "watcher timed out");
  };
  try {
    await sleep(500);
    writeFileSync(join(tmp, "source.c"), "one");
    await until(() => !!release);
    writeFileSync(join(tmp, "source.c"), "two");
    await sleep(300);
    release!();
    await until(() => builds === 2 && errors.length === 1);
    writeFileSync(join(tmp, "source.c"), "three");
    await until(() => builds === 3);
    assert.equal(maximum, 1);
    assert.match(String(errors[0]), /build failed/);
  } finally { close(); rmSync(tmp, { recursive: true, force: true }); }
});

test("local watcher distinguishes web-only and native changes", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-panel-watch-test-"));
  writeMod(tmp, "watch");
  mkdirSync(join(tmp, "web"));
  writeFileSync(join(tmp, "web/Panel.svelte"), "<p>first</p>");
  const builds: boolean[] = [];
  const errors: unknown[] = [];
  const close = watchLocalMods([tmp], async (webOnly) => { builds.push(webOnly); },
    (error) => errors.push(error), (error) => errors.push(error));
  try {
    await sleep(500);
    writeFileSync(join(tmp, "web/Panel.svelte"), "<p>second</p>");
    for (let i = 0; i < 100 && !builds.length; i++) await sleep(50);
    assert.deepEqual(builds, [true]);
    writeFileSync(join(tmp, "main.c"), "native edit");
    for (let i = 0; i < 100 && builds.length < 2; i++) await sleep(50);
    assert.deepEqual(builds, [true, false]);
    assert.deepEqual(errors, []);
  } finally { close(); rmSync(tmp, { recursive: true, force: true }); }
});

test("watching a mod group ignores unrelated build outputs and detects new mods", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-local-group-watch-test-"));
  const group = join(tmp, "group"), mod = join(group, "mod"), other = join(group, "tinkerglass");
  writeMod(mod, "mod");
  mkdirSync(join(other, "out"), { recursive: true });
  mkdirSync(join(group, "existing"));
  let builds = 0;
  const errors: unknown[] = [];
  const close = watchLocalMods([group], async () => {
    builds++;
    writeFileSync(join(other, "out", "bundle.zip"), String(builds));
  }, (error) => errors.push(error), (error) => errors.push(error));
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await sleep(50);
    assert.ok(check(), "watcher timed out");
  };
  try {
    await sleep(500);
    assert.equal(builds, 0, "starting the watcher must not trigger a build");
    writeFileSync(join(mod, "main.c"), "one");
    await until(() => builds >= 1);
    await sleep(1000);
    assert.equal(builds, 1, "build outputs in an unrelated checkout must not retrigger builds");
    writeFileSync(join(other, "out", "unrelated"), "change");
    await sleep(500);
    assert.equal(builds, 1);
    writeMod(join(group, "new"), "new");
    await until(() => builds >= 2);
    await sleep(500);
    const before = builds;
    writeFileSync(join(group, "new", "main.c"), "source");
    await until(() => builds > before);
    await sleep(500);
    const beforeManifest = builds;
    writeMod(join(group, "existing"), "existing");
    await until(() => builds > beforeManifest);
    await sleep(500);
    const beforeRemoval = builds;
    rmSync(join(group, "existing", "mod.json"));
    await until(() => builds > beforeRemoval);
    assert.deepEqual(errors, []);
  } finally { close(); rmSync(tmp, { recursive: true, force: true }); }
});

test("watching a mod directory follows newly added symlinked mods", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-local-link-watch-test-"));
  const project = join(tmp, "project"), group = join(project, "mods");
  const linked = join(tmp, "linked"), replacement = join(tmp, "replacement"), link = join(group, "link");
  writeMod(join(group, "first"), "first");
  writeMod(linked, "linked");
  writeMod(replacement, "replacement");
  writeFileSync(join(linked, "main.c"), "one");
  writeFileSync(join(replacement, "main.c"), "one");
  writeFileSync(join(linked, "mod.json"), "{");
  const errors: unknown[] = [];
  let builds = 0;
  const close = watchLocalMods([group], async () => {
    builds++;
    selectBuildMods(project, {});
  }, (error) => errors.push(error), (error) => errors.push(error));
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await sleep(50);
    assert.ok(check(), "watcher timed out");
  };
  try {
    await sleep(500);
    symlinkSync(linked, link, "junction");
    await until(() => builds > 0 && errors.length > 0);
    const invalid = builds;
    writeMod(linked, "linked");
    await until(() => builds > invalid);
    await sleep(500);
    const before = builds;
    writeFileSync(join(linked, "main.c"), "two");
    await until(() => builds > before);
    await sleep(500);
    const replaced = builds;
    unlinkSync(link);
    symlinkSync(replacement, link, "junction");
    await until(() => builds > replaced);
    await sleep(500);
    const afterReplacement = builds;
    writeFileSync(join(replacement, "main.c"), "two");
    await until(() => builds > afterReplacement);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof SyntaxError);
  } finally { close(); rmSync(tmp, { recursive: true, force: true }); }
});

test("serving on a port that is taken rejects, and does not announce a server", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "tg-static-busy-"));
  const holder = createServer();
  holder.listen(0, "127.0.0.1");
  await once(holder, "listening");
  const { port } = holder.address() as { port: number };
  let announced = false;
  try {
    await assert.rejects(serveStatic(tmp, port, () => { announced = true; }), /EADDRINUSE/);
    assert.equal(announced, false);
  } finally {
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  }
});
