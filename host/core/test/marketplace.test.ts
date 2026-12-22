import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { sha256Hex, type Bundle, type BundleMod, type FileEntry } from "../src/bundle.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { makePlan, platformDowngradeFor, platformUpdateFor, resolveSelection } from "../src/plan.ts";
import { githubModSource } from "../src/mod/source.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Device } from "../src/device.ts";
import { install } from "../src/install.ts";
import { readModRelease, writeModRelease, type ModReleaseMeta } from "../src/mod/release.ts";
import { composeLocalMods, composeMods } from "../src/mod/compose.ts";
import { fetchInstalledMods, readInstalledLocalMod, readInstalledMods, readInstalledModsFrom, readInstalledPanel } from "../src/mod/installed.ts";
import { planLocalMods, planMarketplace, planMarketplaceUpdates } from "../src/mod/plan.ts";

const mod = (id: string, extra: Record<string, unknown> = {}): BundleMod => ({
  manifest: validateManifest({
    schema: 3, id, name: id, version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { preload: { src: ["main.c"] } }, ...extra,
  }),
  files: [],
});

const core: BundleMod = {
  manifest: validateManifest({
    schema: 2, id: "core.menu", name: "Menu", version: "1.0.0", summary: "core",
    build: { preload: { src: ["menu.c"] } },
  }),
  files: [],
};

const bundle = (mods: BundleMod[], version = "0.2.0"): Bundle => ({
  meta: { schema: 1, name: "tinkerglass", version, sdk: device.sdk, runtime: { files: [] }, mods: [core, ...mods] },
  files: new Map(),
  source: "local",
});

test("schema 3 validates platform and mod version constraints", () => {
  assert.throws(() => mod("example", { sdk: "not a range" }), /SemVer range/);
  assert.throws(() => mod("example", { version: "1" }), /version/);
  assert.throws(() => mod("example", { version: "v1.0.0" }), /version/);
  assert.throws(() => mod("example", { requires: ["other"] }), /must be object/);
  assert.throws(() => mod("example", { conflicts: { other: "not a range" } }), /SemVer range/);
  assert.throws(() => mod("example", { web: { panel: "../outside" } }), /web.panel/);
  assert.throws(() => mod("example", { web: { panel: true } }), /web.panel/);
  assert.throws(() => mod("example", { capabilities: ["bad\u001b[0m"] }), /capabilities/);
  assert.throws(() => mod("example", { capabilities: "not a list" }), /capabilities/);
  assert.throws(() => mod("core.menu"), /id/);
});

test("schema 3 checks the selected platform including prereleases", () => {
  const m = mod("example");
  assert.doesNotThrow(() => resolveSelection(bundle([m]), ["example"], null));
  assert.throws(() => resolveSelection(bundle([mod("example", { sdk: "^2.0.0" })]), ["example"], null), /requires mod SDK/);
  const preview = mod("example", { sdk: ">=1.0.0-pr.1 <2.0.0" });
  assert.doesNotThrow(() => resolveSelection(bundle([preview]), ["example"], null));
});

test("versioned requirements and conflicts apply to the final set", () => {
  const one = mod("alpha", { requires: { beta: "^2.0.0", "core.menu": "^1.0.0" } });
  const two = mod("beta", { version: "2.0.0", requires: { alpha: "^1.0.0" } });
  assert.throws(() => resolveSelection(bundle([one, two]), ["alpha"], null), /select it first/);
  assert.doesNotThrow(() => resolveSelection(bundle([one, two]), ["alpha", "beta"], null));
  assert.throws(() => resolveSelection(bundle([one, mod("beta")]), ["alpha", "beta"], null), /requires beta/);
  const conflict = mod("alpha", { conflicts: { beta: "<2.0.0" } });
  assert.throws(() => resolveSelection(bundle([conflict, mod("beta")]), ["alpha", "beta"], null), /conflicts with beta/);
  assert.doesNotThrow(() => resolveSelection(bundle([conflict, two]), ["alpha", "beta"], null));
});

test("duplicate mod IDs are rejected", () => {
  assert.throws(() => resolveSelection(bundle([mod("alpha"), mod("alpha")]), ["alpha"], null), /duplicate mod id/);
});

test("platform update keeps independently installed mods out of removal suggestions", () => {
  const status = { version: "0.1.0", mods: [
    { id: "core.menu", version: "1.0.0", kind: "core" as const },
    { id: "alpha", version: "1.0.0", kind: "mod" as const },
  ] };
  const update = platformUpdateFor(status, bundle([]));
  assert.equal(update?.to, "0.2.0");
  assert.deepEqual(update?.gone, []);
  assert.equal(platformUpdateFor({ ...status, version: "0.3.0" }, bundle([])), null);
});

test("platform downgrade ignores independent mods but detects older core modules", () => {
  const status = { version: "0.3.0", mods: [
    { id: "core.menu", version: "1.0.0", kind: "core" as const },
    { id: "alpha", version: "2.0.0", kind: "mod" as const },
  ] };
  const downgrade = platformDowngradeFor(status, bundle([]));
  assert.equal(downgrade?.to, "0.2.0");
  assert.deepEqual(downgrade?.gone, []);
  assert.equal(platformDowngradeFor({ ...status, version: "0.2.0" }, bundle([])), null);
  assert.equal(platformDowngradeFor({ ...status, version: "0.2.0", mods: [
    { id: "core.menu", version: "2.0.0", kind: "core" },
  ] }, bundle([]))?.core, true);
});

test("GitHub mod URLs may name the repository freely; the ID comes from mod.json", () => {
  const source = githubModSource("https://github.com/Owner/Fancy.Alpha_Mod.git");
  assert.deepEqual(source, { owner: "owner", repo: "fancy.alpha_mod", url: "https://github.com/owner/fancy.alpha_mod" });
  for (const url of [
    "https://github.com/owner/-x", "https://github.com/owner/a..b",
    "https://github.com/owner/tinkerglass-mod-alpha/tree/main", "https://github.com/owner/tinkerglass-mod-alpha?token=x",
    "https://github.com.evil.example/owner/tinkerglass-mod-alpha", "http://github.com/owner/tinkerglass-mod-alpha",
  ]) assert.throws(() => githubModSource(url));
});

test("incompatible installation is rejected before device operations", async () => {
  const unexpected = () => { throw new Error("device was touched"); };
  const dev: Device = { label: "test", sh: unexpected, push: unexpected, pull: unexpected };
  await assert.rejects(install(dev, bundle([mod("alpha", { sdk: "^2.0.0" })]), { mods: ["alpha"], bootStart: false },
    { firmware: firmwareInfo("01.00.1600"), target: "vendor", log: () => {} }), /requires mod SDK/);
});

test("RAM install rejects oversized plans before preflight or device operations", async () => {
  const unexpected = () => { throw new Error("device was touched"); };
  const dev: Device = { label: "test", sh: unexpected, push: unexpected, pull: unexpected };
  const b = bundle([]);
  const selection = { mods: [], bootStart: false };
  const initial = await makePlan(b, selection, "01.00.1600");
  const generated = initial.files.reduce((sum, file) => sum + file.data.length, 0);
  const limit = Math.floor(device.limits.ram_bytes / 3);
  const path = "assets/test";
  const data = new Uint8Array(limit - generated);
  const entry: FileEntry = { path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "file" };
  b.meta.runtime.files.push(entry);
  b.files.set(path, data);
  let preflights = 0;
  const options = { firmware: firmwareInfo("01.00.1600"), target: "ram" as const, log: () => {},
    preflight: async () => { preflights++; throw new Error("preflight reached"); } };
  await assert.rejects(install(dev, b, selection, options), /preflight reached/);
  const oversized = new Uint8Array(data.length + 1);
  b.meta.runtime.files[0] = { ...entry, size: oversized.length, sha256: await sha256Hex(oversized) };
  b.files.set(path, oversized);
  await assert.rejects(install(dev, b, selection, options), /install exceeds RAM size limit/);
  assert.equal(preflights, 1);
});

test("planner enforces device file-count and path-length boundaries", async () => {
  const b = bundle([]);
  const selection = { mods: [], bootStart: false };
  const data = new Uint8Array();
  const sha256 = await sha256Hex(data);
  const generated = (await makePlan(b, selection, null)).files.length;   // menu, settings, the manifests
  for (let i = 0; i < device.limits.max_files - generated; i++) {
    const path = `assets/${i}`;
    b.meta.runtime.files.push({ path, size: 0, sha256, mode: "0644", label: "file" });
    b.files.set(path, data);
  }
  assert.equal((await makePlan(b, selection, null)).files.length, device.limits.max_files);
  const extra: FileEntry = { path: "assets/extra", size: 0, sha256, mode: "0644", label: "file" };
  b.meta.runtime.files.push(extra);
  b.files.set(extra.path, data);
  await assert.rejects(makePlan(b, selection, null), /install exceeds device file limit/);
  b.meta.runtime.files = [];
  const path = "a".repeat(device.limits.max_path);
  b.meta.runtime.files.push({ ...extra, path });
  b.files.set(path, data);
  assert.ok((await makePlan(b, selection, null)).files.some((file) => file.path === path));
  const longer = `${path}a`;
  b.meta.runtime.files[0] = { ...extra, path: longer };
  b.files.set(longer, data);
  await assert.rejects(makePlan(b, selection, null), /install path exceeds device limit/);
});

test("standalone release verifies source, tag, device files and panel", async () => {
  const manifest = mod("alpha", { web: { panel: "web/Panel.svelte" } }).manifest;
  const data = new TextEncoder().encode("library");
  const html = new TextEncoder().encode("<p>panel</p>");
  const path = "mods/alpha/alpha.so";
  const files = new Map([[path, data]]);
  const panel = new Map([["index.html", html]]);
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk, manifest,
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
    panel: { entry: "index.html", files: [{ path: "index.html", size: html.length, sha256: await sha256Hex(html) }] },
  };
  const archive = writeModRelease(meta, files, panel);
  const release = await readModRelease(archive, "v1.0.0");
  assert.deepEqual(release.files.get(path), data);
  assert.deepEqual(release.panel.get("index.html"), html);
  await assert.rejects(readModRelease(archive, "v2.0.0"), /tag/);
  await assert.rejects(readModRelease(writeModRelease(meta, new Map([[path, html]]), panel), "v1.0.0"), /hash mismatch/);
  await assert.rejects(readModRelease(writeModRelease({ ...meta, files: [{ ...meta.files[0], label: "exec" }] }, files, panel), "v1.0.0"), /files\/0\/mode/);
  await assert.rejects(readModRelease(writeModRelease(meta, new Map([...files, ["bin/tgd", data]]), panel), "v1.0.0"), /unlisted/);
  await assert.rejects(readModRelease(writeModRelease({ ...meta, panel: undefined }, files), "v1.0.0"), /release\.json/);
  await assert.rejects(readModRelease(writeModRelease({ ...meta, manifest: mod("alpha").manifest }, files, panel), "v1.0.0"), /panel is not allowed/);
  await assert.rejects(readModRelease(writeModRelease({ ...meta, files: [] }, files, panel), "v1.0.0"), /preload library missing/);
  await assert.rejects(readModRelease(writeModRelease({ ...meta, sdk: "2.0.0" }, files, panel), "v1.0.0"), /SDK/);
  await assert.rejects(readModRelease(writeModRelease(meta, new Map([...files, ["../evil", data]]), panel), "v1.0.0"), /bad or duplicate/);

  const imgManifest = mod("beta", { build: { preload: { src: ["main.c"] }, images: { "radio.bin": { src: "radio.c", ld: "radio.ld", max: 1024 } } } }).manifest;
  const imgData = strToU8("firmware");
  const imgPath = "mods/beta/assets/radio.bin";
  const betaSo = "mods/beta/beta.so";
  const imgMeta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk, manifest: imgManifest,
    files: [
      { path: betaSo, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" },
      { path: imgPath, size: imgData.length, sha256: await sha256Hex(imgData), mode: "0644", label: "file" },
    ],
  };
  const imgRelease = await readModRelease(writeModRelease(imgMeta, new Map([[betaSo, data], [imgPath, imgData]])), "v1.0.0");
  assert.deepEqual(imgRelease.files.get(imgPath), imgData);

  const coreManifest = { ...imgManifest, id: "core.fake" };
  await assert.rejects(composeLocalMods(bundle([]), [{
    sha256: "0".repeat(64),
    mod: { ...imgRelease, meta: { ...imgRelease.meta, manifest: coreManifest } },
  }]), /reserved id core\.fake/);
});

test("standalone releases reject executable names inherited from Object.prototype", async () => {
  const manifest = mod("alpha", { build: { bins: { actual: { src: ["main.c"] } } } }).manifest;
  const data = strToU8("binary");
  const sha256 = await sha256Hex(data);
  const entry = (name: string): FileEntry => ({
    path: `mods/alpha/bin/${name}`, size: data.length, sha256, mode: "0755", label: "exec",
  });
  const actual = entry("actual");
  for (const name of ["constructor", "toString"]) {
    const extra = entry(name);
    const meta: ModReleaseMeta = { schema: 1, sdk: device.sdk, manifest, files: [actual, extra] };
    const archive = writeModRelease(meta, new Map([[actual.path, data], [extra.path, data]]));
    await assert.rejects(readModRelease(archive), /invalid mode, label or path/);
  }
});

test("standalone archives enforce total unpacked size at the limit", async () => {
  const half = Math.floor(device.limits.ram_bytes / 2);
  const first = new Uint8Array(half);
  const metadata = strToU8("{}");
  const archive = (secondLength: number) => zipSync({
    "release.json": metadata, "files/one": first, "files/two": new Uint8Array(secondLength),
  }, { level: 6 });
  const remaining = device.limits.ram_bytes - first.length - metadata.length;
  await assert.rejects(readModRelease(archive(remaining)), /release\.json/);
  await assert.rejects(readModRelease(archive(remaining + 1)), /mod archive exceeds unpacked limits/);
  const oversized = zipSync({ "files/large": new Uint8Array(device.limits.ram_bytes + 1) }, { level: 6 });
  await assert.rejects(readModRelease(oversized), /mod archive exceeds unpacked limits/);
});

test("standalone archives enforce file-count boundary", async () => {
  const files: Record<string, Uint8Array> = { "release.json": strToU8("{}") };
  for (let i = 0; i < device.limits.max_files - 1; i++) files[`files/${i}`] = new Uint8Array();
  await assert.rejects(readModRelease(zipSync(files)), /release\.json/);
  files["files/extra"] = new Uint8Array();
  await assert.rejects(readModRelease(zipSync(files)), /mod archive exceeds unpacked limits/);
});

test("local ZIP mods retain verified unpacked files and panels across marketplace plans", async () => {
  const lib = strToU8("library");
  const html = strToU8("<p>panel</p>");
  const asset = strToU8("panel asset");
  const image = strToU8("screenshot");
  const path = "mods/alpha/alpha.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: "1.0.0", manifest: mod("alpha", { web: { panel: "web/Panel.svelte" }, images: ["screens/menu.png"] }).manifest,
    files: [{ path, size: lib.length, sha256: await sha256Hex(lib), mode: "0644", label: "lib" }],
    panel: { entry: "index.html", files: [
      { path: "index.html", size: html.length, sha256: await sha256Hex(html) },
      { path: "assets/a.js", size: asset.length, sha256: await sha256Hex(asset) },
    ] },
  };
  const canonical = writeModRelease(meta, new Map([[path, lib]]), new Map([["index.html", html], ["assets/a.js", asset]]),
    new Map([["screens/menu.png", image]]));
  const archive = zipSync(unzipSync(canonical), { level: 0, mtime: new Date("2026-01-01T00:00:00Z") });
  const local = { sha256: await sha256Hex(archive), mod: await readModRelease(archive) };
  assert.notEqual(local.sha256, await sha256Hex(writeModRelease(local.mod.meta, local.mod.files, local.mod.panel, local.mod.images)));
  const runtime = strToU8("runtime");
  const hash = await sha256Hex(runtime);
  const entries = [
    { path: "bin/tgd", mode: "0755" as const, label: "exec" as const },
    { path: "bin/tg-usbd", mode: "0755" as const, label: "exec" as const },
    { path: "lib/loader.so", mode: "0644" as const, label: "lib" as const },
    { path: "boot.rc", mode: "0644" as const, label: "file" as const },
  ].map((entry) => ({ ...entry, size: runtime.length, sha256: hash }));
  const platform: Bundle = { source: "local", files: new Map(entries.map((entry) => [entry.path, runtime])),
    meta: {     schema: 1, name: "tinkerglass", version: "0.2.0", sdk: device.sdk, runtime: { files: entries }, mods: [] } };
  const initial = await composeLocalMods(platform, [local]);
  const plan = await makePlan(initial, { mods: ["alpha"], bootStart: false }, null);
  const root = `/vendor/tinkerglass/${plan.dir}`;
  const disk = new Map(plan.files.map((file) => [`${root}/${file.path}`, file.data]));
  disk.set(`${root}/index`, strToU8(plan.index));
  const status = { installed: true, dir: plan.dir, version: plan.version,
    mods: [{ id: "alpha", version: "1.0.0", kind: "mod" }] };
  const snapshot = await readInstalledModsFrom(async () => status, async (path) => {
    const bytes = disk.get(path);
    if (!bytes) throw new Error(`missing ${path}`);
    return new TextDecoder().decode(bytes);
  });
  assert.ok(snapshot?.mods[0].local);
  assert.equal(snapshot.mods[0].local.meta.sdk, "1.0.0");
  const read = async (path: string) => disk.get(path) ?? null;
  const restored = await readInstalledLocalMod(snapshot, snapshot.mods[0], read);
  assert.deepEqual(restored.mod.panel.get("assets/a.js"), asset);
  assert.deepEqual(restored.mod.images.get("screens/menu.png"), image);
  const unexpected = async () => { throw new Error("unexpected network"); };
  const retain = () => readInstalledLocalMod(snapshot, snapshot.mods[0], read);
  const kept = await planMarketplace(platform, snapshot, [], [], null, unexpected, unexpected, [], retain);
  assert.equal(kept.changes[0].action, "keep");
  assert.equal(kept.changes[0].to?.localSha256, local.sha256);
  assert.deepEqual(kept.bundle.files.get("mods/alpha/panel/index.html"), html);
  assert.deepEqual(kept.bundle.files.get(`mods/alpha/${device.files.mod_images}/screens/menu.png`), image);
  const updated = await planMarketplaceUpdates(platform, snapshot, [], null, unexpected, unexpected, retain);
  assert.equal(updated.changes[0].action, "keep");
  const source = githubModSource("https://github.com/owner/example");
  const remote = { source, tag: "v1.0.0", releaseId: 1, assetId: 2,
    digest: local.sha256, archive, mod: await readModRelease(archive, "v1.0.0") };
  const replaced = await planMarketplace(platform, snapshot, [source], [], null, unexpected, async () => remote);
  assert.equal(replaced.changes[0].action, "replace-source");
  assert.equal(replaced.changes[0].from?.localSha256, local.sha256);
  await assert.rejects(planMarketplace(platform, null, [source], [], null, unexpected, async () => remote, [local]), /duplicate requested/);
  await assert.rejects(planMarketplace(platform, snapshot, [], [], null, unexpected, unexpected), /cannot read installed local/);
  await assert.rejects(planMarketplace(platform, null, [], [], null, unexpected, unexpected, [local, local]), /duplicate requested/);
  disk.set(`${root}/mods/alpha/${device.files.mod_images}/screens/menu.png`, strToU8("corrupt"));
  await assert.rejects(retain(), /hash mismatch/);
  disk.set(`${root}/mods/alpha/${device.files.mod_images}/screens/menu.png`, image);
  disk.set(`${root}/${path}`, strToU8("corrupt"));
  await assert.rejects(retain(), /hash mismatch/);
});

test("remote panels are indexed, read offline and rejected when incomplete or corrupted", async () => {
  const lib = strToU8("library"), html = strToU8("<p>panel</p>"), asset = strToU8("asset");
  const path = "mods/alpha/alpha.so";
  const panelData: [string, Uint8Array][] = [["index.html", html], ["assets/a.js", asset]];
  const meta: ModReleaseMeta = {
    schema: 1, sdk: "1.0.0", manifest: mod("alpha", { web: { panel: "web/Panel.svelte" } }).manifest,
    files: [{ path, size: lib.length, sha256: await sha256Hex(lib), mode: "0644", label: "lib" }],
    panel: { entry: "index.html", files: await Promise.all(panelData
      .map(async ([name, bytes]) => ({ path: name, size: bytes.length, sha256: await sha256Hex(bytes) }))) },
  };
  const source = githubModSource("https://github.com/owner/example");
  const archive = writeModRelease(meta, new Map([[path, lib]]), new Map(panelData));
  const release = { source, tag: "v1.0.0", releaseId: 1, assetId: 2, digest: await sha256Hex(archive),
    archive, mod: await readModRelease(archive, "v1.0.0") };
  const composed = await composeMods(bundle([]), [release]);
  const diskSnapshot = async (removed: string[] = []) => {
    const altered: Bundle = { ...composed, meta: { ...composed.meta, mods: composed.meta.mods.map((m) =>
      ({ ...m, files: m.files.filter((file) => !removed.includes(file.path)) })) } };
    const plan = await makePlan(altered, { mods: ["alpha"], bootStart: false }, null);
    const root = `/vendor/tinkerglass/${plan.dir}`;
    const disk = new Map(plan.files.map((file) => [`${root}/${file.path}`, file.data]));
    disk.set(`${root}/index`, strToU8(plan.index));
    const status = { installed: true, dir: plan.dir, version: plan.version,
      mods: plan.mods.map((m) => ({ id: m.manifest.id, version: m.manifest.version,
        kind: m.manifest.id.startsWith("core.") ? "core" : "mod" })) };
    const snapshot = () => readInstalledModsFrom(async () => status, async (file) => {
      const bytes = disk.get(file);
      if (!bytes) throw new Error(`missing ${file}`);
      return new TextDecoder().decode(bytes);
    });
    return { disk, root, snapshot };
  };
  const normal = await diskSnapshot();
  const installed = await normal.snapshot();
  assert.ok(installed?.mods[0].release?.panel?.stored);
  const panel = await readInstalledPanel(installed, installed.mods[0], async (file) => normal.disk.get(file) ?? null);
  assert.deepEqual(panel.files.get("index.html"), html);
  assert.deepEqual(panel.files.get("assets/a.js"), asset);
  normal.disk.set(`${normal.root}/mods/alpha/panel/index.html`, strToU8("tampered"));
  await assert.rejects(readInstalledPanel(installed, installed.mods[0], async (file) => normal.disk.get(file) ?? null), /hash mismatch/);
  const legacy = await diskSnapshot(["mods/alpha/panel/index.html", "mods/alpha/panel/assets/a.js"]);
  const old = await legacy.snapshot();
  assert.ok(old?.mods[0].release?.panel && !old.mods[0].release.panel.stored);
  await assert.rejects(readInstalledPanel(old, old.mods[0], async () => { throw new Error("unexpected read"); }), /reinstall/);
  const incomplete = await diskSnapshot(["mods/alpha/panel/assets/a.js"]);
  await assert.rejects(incomplete.snapshot(), /incomplete installed panel/);
});

test("local checkout panel survives temporary preview with indexed metadata", async () => {
  const lib = strToU8("library"), html = strToU8("<p>panel</p>"), image = strToU8("image");
  const path = "mods/alpha/alpha.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk, manifest: mod("alpha", { web: { panel: "web/Panel.svelte" }, images: ["menu.png"] }).manifest,
    files: [{ path, size: lib.length, sha256: await sha256Hex(lib), mode: "0644", label: "lib" }],
    panel: { entry: "index.html", files: [{ path: "index.html", size: html.length, sha256: await sha256Hex(html) }] },
  };
  const archive = writeModRelease(meta, new Map([[path, lib]]), new Map([["index.html", html]]), new Map([["menu.png", image]]));
  const runtime = strToU8("runtime"), hash = await sha256Hex(runtime);
  const entries = [
    { path: "bin/tgd", mode: "0755" as const, label: "exec" as const },
    { path: "bin/tg-usbd", mode: "0755" as const, label: "exec" as const },
    { path: "lib/loader.so", mode: "0644" as const, label: "lib" as const },
    { path: "boot.rc", mode: "0644" as const, label: "file" as const },
  ].map((entry) => ({ ...entry, size: runtime.length, sha256: hash }));
  const platform: Bundle = { source: "local", files: new Map(entries.map((entry) => [entry.path, runtime])),
    meta: { schema: 1, name: "tinkerglass", version: "0.2.0", sdk: device.sdk, runtime: { files: entries }, mods: [] } };
  const local = await composeLocalMods(platform, [{ sha256: await sha256Hex(archive), mod: await readModRelease(archive) }]);
  const preview = await planLocalMods(local, null, ["alpha"], null, async () => { throw new Error("unexpected network"); });
  assert.deepEqual(preview.bundle.files.get("mods/alpha/panel/index.html"), html);
  assert.deepEqual(preview.bundle.files.get(`mods/alpha/${device.files.mod_images}/menu.png`), image);
  assert.ok(preview.plan.files.some((file) => file.path === "mods/alpha/release.json"));
  assert.equal(preview.changes[0].to.panel, true);
});

test("installed snapshots accept newer SDK metadata and mark malformed SDKs incompatible", async () => {
  const path = "mods/alpha/alpha.so";
  const data = strToU8("library");
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk, manifest: mod("alpha").manifest,
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  const archive = writeModRelease(meta, new Map([[path, data]]));
  const source = githubModSource("https://github.com/owner/example");
  const remote = { source, archive, tag: "v1.0.0", releaseId: 1, assetId: 2,
    digest: await sha256Hex(archive), mod: await readModRelease(archive) };
  const platform = bundle([]);
  for (const local of [false, true]) {
    const composed = await composeMods(platform, [remote]);
    const releasePath = "mods/alpha/release.json";
    const original = JSON.parse(new TextDecoder().decode(composed.files.get(releasePath)!));
    const snapshotFor = async (sdk: string) => {
      const identity = local ? { schema: 1, local: true, sha256: remote.digest } : original;
      const bytes = strToU8(JSON.stringify({ ...identity, mod: { ...original.mod, sdk } }) + "\n");
      composed.files.set(releasePath, bytes);
      const entry = composed.meta.mods.find((m) => m.manifest.id === "alpha")!.files.find((f) => f.path === releasePath)!;
      entry.size = bytes.length;
      entry.sha256 = await sha256Hex(bytes);
      const plan = await makePlan(composed, { mods: ["alpha"], bootStart: false }, null);
      const root = `/vendor/tinkerglass/${plan.dir}`;
      const disk = new Map(plan.files.map((file) => [`${root}/${file.path}`, file.data]));
      disk.set(`${root}/index`, strToU8(plan.index));
      const status = { installed: true, dir: plan.dir, version: plan.version,
        mods: plan.mods.map((m) => ({ id: m.manifest.id, version: m.manifest.version,
          kind: m.manifest.id.startsWith("core.") ? "core" : "mod" })) };
      return readInstalledModsFrom(async () => status, async (file) => {
        const content = disk.get(file);
        if (!content) throw new Error(`missing ${file}`);
        return new TextDecoder().decode(content);
      });
    };
    const snapshot = await snapshotFor("999.0.0");
    assert.ok(snapshot);
    const installed = snapshot.mods.find((item) => item.id === "alpha");
    assert.ok(local ? installed?.local : installed?.release);
    const malformed = (await snapshotFor("not-semver"))?.mods.find((item) => item.id === "alpha");
    assert.match(malformed?.incompatible?.reason ?? "", /unknown (local )?release format/);
  }
});

test("installed snapshot verifies indexed release metadata and identifies legacy mods", async () => {
  const source = githubModSource("https://github.com/owner/tinkerglass-mod-alpha");
  const path = "mods/alpha/alpha.so";
  const data = new TextEncoder().encode("library");
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk, manifest: mod("alpha").manifest,
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  const archive = writeModRelease(meta, new Map([[path, data]]));
  const release = {
    source, archive, tag: "v1.0.0", releaseId: 12, assetId: 34,
    digest: await sha256Hex(archive), mod: await readModRelease(archive, "v1.0.0"),
  };
  const composed = await composeMods(bundle([]), [release]);
  composed.meta.mods.push(mod("beta"));
  const plan = await makePlan(composed, { mods: ["alpha", "beta"], bootStart: false }, null);
  const root = `/vendor/tinkerglass/${plan.dir}`;
  const files = new Map<string, string>([
    [`${root}/index`, plan.index],
    ...plan.files.map((file): [string, string] => [`${root}/${file.path}`, new TextDecoder().decode(file.data)]),
  ]);
  let current = {
    installed: true, dir: plan.dir, version: plan.version,
    mods: plan.mods.map((m) => ({
      id: m.manifest.id, version: m.manifest.version, kind: m.manifest.id.startsWith("core.") ? "core" : "mod",
    })),
  };
  let statusCalls = 0;
  let changeStatus = false;
  const g = {
    status: async () => {
      statusCalls++;
      return (changeStatus && statusCalls % 2 === 0 ? { ...current, dir: "v0.2.0-00000000" } : current) as unknown as TgdStatus;
    },
    link: {
      readWhole: async (filePath: string, limit: number) => {
        if (!files.has(filePath)) return null;
        return new TextEncoder().encode(files.get(filePath)!).slice(0, limit);
      },
    },
  } as unknown as Parameters<typeof readInstalledMods>[0];
  const snapshot = await readInstalledMods(g);
  assert.equal(snapshot?.mods[0].release?.identity.source, source.url);
  assert.equal(snapshot?.mods[0].release?.identity.releaseId, 12);
  assert.equal(snapshot?.mods[0].release?.manifest.version, "1.0.0");
  assert.deepEqual(snapshot?.mods[0].release?.files, meta.files);
  assert.deepEqual(snapshot?.mods[1], { id: "beta", version: "1.0.0", release: null });
  assert.ok(snapshot);
  let reads = 0;
  const read = async () => { reads++; return release; };
  await assert.rejects(fetchInstalledMods(snapshot, read), /legacy mods.*beta/);
  assert.equal(reads, 0);
  const exact = { ...snapshot, mods: [snapshot.mods[0]] };
  assert.equal((await fetchInstalledMods(exact, read))[0].digest, release.digest);
  await assert.rejects(fetchInstalledMods(exact, async () => { throw new Error("release missing"); }), /alpha: release missing/);
  await assert.rejects(fetchInstalledMods(exact, async () => ({ ...release, archive: new Uint8Array([0]) })), /digest mismatch/);
  const recreated = { ...release, releaseId: release.releaseId + 1, assetId: release.assetId + 1 };
  assert.equal((await fetchInstalledMods(exact, async () => recreated))[0].digest, release.digest);
  await assert.rejects(fetchInstalledMods(exact, async () => ({ ...release, tag: "v9.9.9" })), /identity changed/);
  const wrong = { ...exact, mods: [{ ...exact.mods[0], release: { ...exact.mods[0].release!, files: [] } }] };
  await assert.rejects(fetchInstalledMods(wrong, read), /differs from installed metadata/);
  const metadataPath = `${root}/mods/alpha/release.json`;
  const original = files.get(metadataPath)!;
  files.set(metadataPath, original.replace('"releaseId":12', '"releaseId":13'));
  await assert.rejects(readInstalledMods(g), /metadata hash mismatch/);
  files.set(metadataPath, original);
  files.delete(metadataPath);
  await assert.rejects(readInstalledMods(g), /missing/);
  files.set(metadataPath, original);
  changeStatus = true;
  statusCalls = 0;
  await assert.rejects(readInstalledMods(g), /changed while reading/);
  changeStatus = false;
  files.set(`${root}/index`, plan.index.replace(/(file [^\n]+ [0-9a-f]{63})[0-9a-f]/, "$1f"));
  if (files.get(`${root}/index`) === plan.index)
    files.set(`${root}/index`, plan.index.replace(/(file [^\n]+ [0-9a-f]{63})f/, "$10"));
  await assert.rejects(readInstalledMods(g), /index identity mismatch/);

  const badMetadata = JSON.parse(original) as { mod: { files: { sha256: string }[] } };
  badMetadata.mod.files[0].sha256 = "0".repeat(64);
  const badBytes = new TextEncoder().encode(JSON.stringify(badMetadata) + "\n");
  const releasePath = "mods/alpha/release.json";
  composed.files.set(releasePath, badBytes);
  const alpha = composed.meta.mods.find((m) => m.manifest.id === "alpha")!;
  const entry = alpha.files.find((f) => f.path === releasePath)!;
  entry.size = badBytes.length;
  entry.sha256 = await sha256Hex(badBytes);
  const badPlan = await makePlan(composed, { mods: ["alpha", "beta"], bootStart: false }, null);
  const badRoot = `/vendor/tinkerglass/${badPlan.dir}`;
  files.set(`${badRoot}/index`, badPlan.index);
  files.set(`${badRoot}/${releasePath}`, new TextDecoder().decode(badBytes));
  current = { ...current, dir: badPlan.dir };
  await assert.rejects(readInstalledMods(g), /installed file metadata mismatch/);
});
