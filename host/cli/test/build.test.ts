// Which mods a bundle carries (--experimental opts alpha in for both tg web and tg dev build),
// the version a build gets, and the symbols a preloaded library must export.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Manifest } from "#core/mod/manifest.ts";
import { readBundle } from "#core/bundle.ts";
import { device } from "#core/contract.ts";
import { build, buildVersion, checkPreloadExports, findNdk, modsForBuild } from "../src/build.ts";
import { genMod } from "../src/gen.ts";

// llvm-readelf --dyn-syms --wide of a stripped NDK library with TG_MOD and an exported tg_mod_init
const DYNSYM = `
Symbol table '.dynsym' contains 9 entries:
   Num:    Value          Size Type    Bind   Vis       Ndx Name
     0: 0000000000000000     0 NOTYPE  LOCAL  DEFAULT   UND
     1: 0000000000000000     0 FUNC    GLOBAL DEFAULT   UND __cxa_finalize@LIBC
     4: 0000000000001698    20 FUNC    GLOBAL DEFAULT    12 tg_mod_init
     5: 0000000000000530     2 OBJECT  GLOBAL DEFAULT     9 tg_mod_id
     6: 0000000000000534     4 OBJECT  GLOBAL DEFAULT     9 tg_mod_sdk_major
     7: 0000000000000538     4 OBJECT  GLOBAL DEFAULT     9 tg_mod_sdk_minor
     8: 000000000000053c     4 OBJECT  GLOBAL DEFAULT     9 tg_mod_sdk_patch
`;
const initRow = /^.* tg_mod_init$/m;

test("a preloaded library must export tg_mod_init and TG_MOD's symbols, which the loader looks up by name", () => {
  checkPreloadExports("mod.so", DYNSYM);
  const without = (re: RegExp) => DYNSYM.replace(re, "");
  // with -fvisibility=hidden a tg_mod_init without the attribute is not in .dynsym at all
  assert.throws(() => checkPreloadExports("mod.so", without(initRow)), /mod\.so does not export tg_mod_init: define it with __attribute__/);
  for (const row of [
    "     4: 0000000000000000     0 FUNC    GLOBAL DEFAULT   UND tg_mod_init",
    "     4: 0000000000001698    20 OBJECT  GLOBAL DEFAULT    12 tg_mod_init",
  ]) assert.throws(() => checkPreloadExports("mod.so", DYNSYM.replace(initRow, row)), /does not export tg_mod_init/, row);
  // dlsym finds these
  checkPreloadExports("mod.so", DYNSYM.replace(initRow, "     4: 0000000000001698    20 FUNC    WEAK   PROTECTED 12 tg_mod_init"));
  checkPreloadExports("mod.so", DYNSYM.replace(initRow, "     4: 0000000000001698    20 FUNC    GLOBAL DEFAULT    12 tg_mod_init@@TG_1"));
  // a non-default version is not what dlsym("tg_mod_init") returns
  assert.throws(() => checkPreloadExports("mod.so", DYNSYM.replace(initRow, "     4: 0000000000001698    20 FUNC    GLOBAL DEFAULT    12 tg_mod_init@TG_1")), /does not export tg_mod_init/);
  assert.throws(() => checkPreloadExports("mod.so", without(/^.* tg_mod_sdk_minor$/m)), /does not export tg_mod_sdk_minor: declare the mod with TG_MOD/);
});

const mod = (id: string, experimental = false) =>
  ({ dir: id, manifest: { id, experimental } as Manifest });
const ids = (mods: { manifest: Manifest }[]) => mods.map((m) => m.manifest.id);

const mods = [mod("core.menu"), mod("background"), mod("osdfont", true)];

test("a release build leaves alpha mods out", () => {
  assert.deepEqual(ids(modsForBuild(mods)), ["core.menu", "background"]);
});

test("--experimental adds alpha mods", () => {
  assert.deepEqual(ids(modsForBuild(mods, { experimental: true })), ["core.menu", "background", "osdfont"]);
});

test("--only=<experimental id> implies it and drops the other optional mods", () => {
  assert.deepEqual(ids(modsForBuild(mods, { only: ["osdfont"] })), ["core.menu", "osdfont"]);
});

test("--only=<other mod> still leaves the experimental one out", () => {
  assert.deepEqual(ids(modsForBuild(mods, { only: ["background"] })), ["core.menu", "background"]);
});

test("schema-3 beta is included by default; --experimental adds alpha", () => {
  const modern = ["stable", "alpha", "beta", "eol"].map((maturity) =>
    ({ dir: maturity, manifest: { schema: 3, id: maturity, maturity } as Manifest }));
  assert.deepEqual(ids(modsForBuild(modern)), ["stable", "beta", "eol"]);
  assert.deepEqual(ids(modsForBuild(modern, { experimental: true })), ["stable", "alpha", "beta", "eol"]);
});

test("a carried mod brings what it requires, experimental or not named by --only", () => {
  const all = [...mods, { dir: "net", manifest: { id: "net", experimental: true } as Manifest },
    { dir: "cast", manifest: { id: "cast", experimental: true, requires: ["net"] } as Manifest }];
  assert.deepEqual(ids(modsForBuild(all, { only: ["cast"] })), ["core.menu", "net", "cast"]);
  assert.deepEqual(ids(modsForBuild(all)), ["core.menu", "background"]);
});

const hasGit = spawnSync("git", ["--version"]).status === 0;

test("a build is <version>-dev-<commit> unless TG_VERSION_SUFFIX says otherwise", { skip: !hasGit && "no git" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "tg-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "0.3.0" }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).toString().trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  const rev = git("rev-parse", "--short", "HEAD");
  const saved = process.env.TG_VERSION_SUFFIX;
  t.after(() => { if (saved === undefined) delete process.env.TG_VERSION_SUFFIX; else process.env.TG_VERSION_SUFFIX = saved; });
  delete process.env.TG_VERSION_SUFFIX;
  assert.equal(buildVersion(root), `0.3.0-dev-${rev}`);
  process.env.TG_VERSION_SUFFIX = "none";
  assert.equal(buildVersion(root), "0.3.0");
  process.env.TG_VERSION_SUFFIX = "pr-7-abcdef1";
  assert.equal(buildVersion(root), "0.3.0-pr-7-abcdef1");
});

test("builds of one tree at once (tg status in two terminals), also for other goggles, each finish with a whole bundle", { skip: !findNdk() && "no Android NDK", timeout: 300_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), "tg-build-"));
  // build() sets TG_PLATFORM while it runs: overlapping builds for different goggles can leave another's
  const platformBefore = process.env.TG_PLATFORM;
  try {
    const root = join(import.meta.dirname, "../../..");
    const headers = () => [join(root, "device/sdk/tg_contract.h"), join(root, "mods/background/gen/tg_background_contract.h")].map((f) => readFileSync(f, "utf8"));
    const committed = headers();
    // --out=<dir> is the user's folder: its build/ is theirs, not an earlier version's
    mkdirSync(join(out, "build"));
    writeFileSync(join(out, "build", "keep"), "");
    const platforms = [undefined, "zv300"];
    for (const platform of platforms) await build(root, { out, only: ["background"], platform });   // objects cached: the next ones take a second
    // staggered: a build that starts while another one links is what broke the shared folder
    const runs = await Promise.all([0, 100, 200, 300, 400].map((ms, i) =>
      new Promise((r) => setTimeout(r, ms)).then(() => build(root, { out, only: ["background"], platform: platforms[i % 2] }))));
    for (const r of runs) {
      const bundle = await readBundle(new Uint8Array(readFileSync(join(root, r.zip))), "local");
      assert.ok(bundle.files.has(device.files.link), "the control server is in it");
    }
    assert.deepEqual(headers(), committed, "the tree's generated headers stay those of the Goggles 3");
    assert.deepEqual(readdirSync(out).filter((f) => f.startsWith("build-")), [], "no staging folder left");
    assert.ok(existsSync(join(out, "build", "keep")), "--out's own build/ is kept");
  } finally {
    if (platformBefore === undefined) delete process.env.TG_PLATFORM; else process.env.TG_PLATFORM = platformBefore;
    rmSync(out, { recursive: true, force: true });
  }
});

test("a radio image built for other goggles gets their contract values, also through a header named by its own path", { skip: !findNdk() && "no Android NDK", timeout: 300_000 }, async () => {
  const root = join(import.meta.dirname, "../../..");
  const work = mkdtempSync(join(tmpdir(), "tg-image-")), mod = join(work, "imgtest"), out = join(work, "out");
  try {
    mkdirSync(join(mod, "img"), { recursive: true });
    writeFileSync(join(mod, "mod.json"), JSON.stringify({
      schema: 3, sdk: `^${device.sdk}`, id: "imgtest", name: "Image test", version: "1.0.0", summary: "test", license: "MIT",
      platforms: { zv902: "1.0.1600", zv300: "1.0.900" }, maturity: "stable",
      build: { preload: { src: ["p.c"] }, images: { "probe.bin": { src: "img/probe.c", ld: "img/probe.ld", max: 64 } } },
    }));
    writeFileSync(join(mod, "p.c"), '#include "tg.h"\nTG_MOD("imgtest");\n' +
      '__attribute__((visibility("default"))) int tg_mod_init(const tg_host *host) { return 0; }\n');
    writeFileSync(join(mod, "contract.json"), JSON.stringify({ probe: { value: { zv902: 1111, zv300: 2222 } } }));
    // the way analog's hook includes it: by a path of its own, so -I cannot pick another copy
    writeFileSync(join(mod, "img/probe.c"), '#include "../gen/tg_imgtest_contract.h"\n' +
      'const unsigned probe __attribute__((used, section(".text.probe"))) = TG_PROBE_VALUE;\n');
    writeFileSync(join(mod, "img/probe.ld"), "SECTIONS { .text : { *(.text*) } }\n");
    genMod(mod, "imgtest", false, device.platform);   // the tree's copy is the Goggles 3's, as committed
    for (const [platform, want] of [["zv300", 2222], [device.platform, 1111]] as const) {
      const r = await build(root, { out, externalMod: mod, platform });
      const bundle = await readBundle(new Uint8Array(readFileSync(join(root, r.zip))), "local");
      const probe = [...bundle.files].find(([path]) => path.endsWith("/assets/probe.bin"))?.[1];
      assert.ok(probe, "the image is in the bundle");
      assert.equal(new DataView(probe.buffer, probe.byteOffset).getUint32(0, true), want, `${platform} value`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
