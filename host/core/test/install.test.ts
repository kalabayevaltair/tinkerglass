// End-to-end install flow against fake goggles: the host's server (core.link --socket, host build)
// over a fake ADB, running the host tgd for every change, and a fake dji_glasses.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../testing.ts";
import { fileURLToPath } from "node:url";
import { MEM_B, buildHostLink, buildHostTgd, fakeEnv, makeFakeRoot } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { connectAdb } from "../src/adblink.ts";
import { LinkGoggles } from "../src/goggles.ts";
import { Code, Role, Topic, type LinkEvent } from "../src/link.ts";
import { install, reloadSession, setBootMode, startSession, uninstall, type InstallOpts, type Step } from "../src/install.ts";
import { isRunning, sessionView, watchTiming } from "../src/session.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { makePlan } from "../src/plan.ts";
import { StaysEnforcing, connected } from "../src/selinux.ts";
import { FakeGoggles } from "./fake.ts";
import { changeConfig, ConfigRefused, installedSchema } from "../../cli/src/config-cmd.ts";
import { killAll, tmpDir } from "../../leftovers.ts";
import { planLocalMods, planMarketplace } from "../src/mod/plan.ts";
import { readInstalledLocalMod, readInstalledModsFrom } from "../src/mod/installed.ts";
import { readModRelease, writeModRelease, type ModReleaseMeta } from "../src/mod/release.ts";
import { githubModSource } from "../src/mod/source.ts";

const { after, before } = linuxC;
// Each test has goggles of its own and mostly waits on tgd's timers: run them side by side.
const cases: [string, () => Promise<void>][] = [];
let sealed = false;
const test = (name: string, fn: () => Promise<void>) => {
  if (sealed) throw new Error(`install test "${name}" comes after the suite that runs them: move it above it`);
  cases.push([name, fn]);
};

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TMP = tmpDir("install-");
const TGD = join(TMP, "tgd"), LINK = join(TMP, "tinkerglass_link");
const roots: string[] = [];
const fakes: FakeGoggles[] = [];
before(() => { buildHostTgd(REPO, TGD); buildHostLink(REPO, LINK); });
after(async () => {
  for (const r of roots) spawnSync(TGD, ["stop"], { env: fakeEnv(r) });
  await killAll(fakes.flatMap((f) => f.servers));
  rmSync(TMP, { recursive: true, force: true });
});

watchTiming.pollMs = 100;

const fw = firmwareInfo("01.00.1600");
const quiet = () => {};
const txt = (s: string) => new TextEncoder().encode(s);

/** A bundle of `version`; its tgd is the host build (`tgd` replaces it: another tgd). */
async function bundle(version: string, tgd?: Uint8Array) {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: Uint8Array, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, data);
    return { path, sha256: await sha256Hex(data), size: data.length, mode, label } satisfies FileEntry;
  };
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: {
      files: [
        await entry("bin/tgd", tgd ?? new Uint8Array(readFileSync(TGD)), "exec", "0755"),   // the host build runs "on the device"
        await entry("lib/loader.so", txt("loader"), "lib"),
        await entry("boot.rc", txt("boot rc"), "file"),
      ],
    },
    mods: [
      {
        manifest: validateManifest({ schema: 2, id: "core.display", name: "Display", version, summary: "s", build: { preload: { src: ["d.c"] } } }),
        files: [await entry("core/display.so", txt("display " + version), "lib")],
      },
      {
        manifest: validateManifest({ schema: 2, id: "core.link", name: "Link", version, summary: "s", build: { bins: { tinkerglass_link: { src: ["link.c"] } } } }),
        files: [await entry(device.files.link, new Uint8Array(readFileSync(LINK)), "exec", "0755")],
      },
      {
        manifest: validateManifest({
          schema: 2, id: "background", name: "Background", version, summary: "s", default: true,
          build: { preload: { src: ["b.c"] } }, config: { enabled: { type: "bool", label: "on", default: true } },
        }),
        files: [await entry("mods/background/background.so", txt("bg " + version), "lib")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "official");
}

/** Stock-booted fake goggles (enforcing: the host's server switches it). */
function stock(): FakeGoggles {
  const root = mkdtempSync(join(TMP, "root-"));
  makeFakeRoot(root);
  roots.push(root);
  const f = new FakeGoggles(root);
  fakes.push(f);
  return f;
}

const SERVER = () => ({ data: new Uint8Array(readFileSync(LINK)), sha256: "" });

/** Connected as tg and the app connect over ADB: the host's own server. */
async function link(dev: FakeGoggles): Promise<LinkGoggles> {
  if (!dev.firmware) await connected(dev);
  const s = SERVER();
  s.sha256 = await sha256Hex(s.data);
  return new LinkGoggles(await connectAdb(dev, s, Role.CLI, "install test"), "adb");
}

interface Fake { dev: FakeGoggles; root: string; g: LinkGoggles; opts: (extra?: Partial<InstallOpts>) => InstallOpts }

async function goggles(): Promise<Fake> {
  const dev = stock();
  const f: Fake = {
    dev, root: dev.root, g: await link(dev),
    // the link in use follows reconnects, as tg and the app keep it
    opts: (extra = {}) => ({
      firmware: fw, target: "vendor", log: quiet,
      reconnect: () => link(dev), reconnected: (g) => { f.g = g; }, ...extra,
    }),
  };
  return f;
}

const status = (f: Fake) => f.g.status();
const readInstalled = (f: Fake) => readInstalledModsFrom(() => f.g.status(), async (path, limit) => {
  const bytes = await f.g.link.readWhole(path, limit + 1);
  if (!bytes) throw new Error(`installed file missing: ${path}`);
  if (bytes.length > limit) throw new Error(`installed file exceeds size limit: ${path}`);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
});

/** Upload and commit `version` without starting or settling it. */
async function commitOnly(f: Fake, version: string) {
  const plan = await makePlan(await bundle(version), { mods: [], bootStart: false }, fw.version);
  const stage = await f.g.link.newStage();
  for (const file of plan.files) await f.g.link.writeFile(`${stage}/files/${file.path}`, file.data);
  await f.g.link.writeFile(`${stage}/index`, txt(plan.index));
  const c = await f.g.link.commit(stage, false);
  assert.equal(c.code, Code.OK, c.message);
  return { ...c, dir: plan.dir };
}
const tgdCli = (f: Fake, ...args: string[]) => spawnSync(TGD, args, { env: fakeEnv(f.root), encoding: "utf8" });
const tgLog = (f: Fake) => readFileSync(join(f.root, "data/tinkerglass/log/tinkerglass.log"), "utf8");

test("marketplace install, local RAM composition and removal preserve provenance and configuration", async () => {
  const f = await goggles();
  const base = await bundle("0.1.1");
  const usbd = new TextEncoder().encode("usbd");
  const entry: FileEntry = { path: "bin/tg-usbd", sha256: await sha256Hex(usbd), size: usbd.length, mode: "0755", label: "exec" };
  const platform = { ...base, files: new Map([...base.files, [entry.path, usbd]]),
    meta: { ...base.meta, runtime: { files: [...base.meta.runtime.files, entry] },
      mods: base.meta.mods.filter((mod) => mod.manifest.id.startsWith("core.")) } };
  const manifest = validateManifest({
    schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
  });
  const bytes = new TextEncoder().encode("alpha");
  const file: FileEntry = { path: "mods/alpha/alpha.so", sha256: await sha256Hex(bytes), size: bytes.length, mode: "0644", label: "lib" };
  const meta: ModReleaseMeta = { schema: 1, sdk: device.sdk, manifest, files: [file] };
  const archive = writeModRelease(meta, new Map([[file.path, bytes]]));
  const source = githubModSource("https://github.com/owner/tinkerglass-mod-alpha");
  const release = { source, archive, tag: "v1.0.0", releaseId: 1, assetId: 2,
    digest: await sha256Hex(archive), mod: await readModRelease(archive, "v1.0.0") };
  const initial = await planMarketplace(platform, null, [source], [], fw.version, async () => release, async () => release);
  const first = await install(f.g, initial.bundle, { mods: ["alpha"], bootStart: false }, f.opts());
  assert.equal(first.ok, true, first.error);
  const snapshot = await readInstalled(f);
  assert.equal(snapshot?.mods[0].release?.identity.sha256, release.digest);
  const localF = await goggles();
  const localBase = await install(localF.g, initial.bundle, { mods: ["alpha"], bootStart: false }, f.opts());
  assert.equal(localBase.ok, true, localBase.error);
  const localManifest = validateManifest({
    schema: 3, id: "beta", name: "Beta", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
  });
  const localBytes = new TextEncoder().encode("local beta");
  const localFile: FileEntry = { path: "mods/beta/beta.so", sha256: await sha256Hex(localBytes),
    size: localBytes.length, mode: "0644", label: "lib" };
  const localBundle = { ...platform, source: "local" as const,
    files: new Map([...platform.files, [localFile.path, localBytes]]),
    meta: { ...platform.meta, mods: [...platform.meta.mods, { manifest: localManifest, files: [localFile] }] } };
  const gammaManifest = validateManifest({
    schema: 3, id: "gamma", name: "Gamma", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", requires: { beta: "^1.0.0" }, build: { preload: { src: ["main.c"] } },
  });
  const gammaBytes = new TextEncoder().encode("gamma");
  const gammaFile: FileEntry = { path: "mods/gamma/gamma.so", sha256: await sha256Hex(gammaBytes),
    size: gammaBytes.length, mode: "0644", label: "lib" };
  const gammaMeta: ModReleaseMeta = { schema: 1, sdk: device.sdk, manifest: gammaManifest, files: [gammaFile] };
  const gammaArchive = writeModRelease(gammaMeta, new Map([[gammaFile.path, gammaBytes]]));
  const gammaSource = githubModSource("https://github.com/owner/tinkerglass-mod-gamma");
  const gamma = { source: gammaSource, archive: gammaArchive, tag: "v1.0.0", releaseId: 3, assetId: 4,
    digest: await sha256Hex(gammaArchive), mod: await readModRelease(gammaArchive, "v1.0.0") };
  const localPlan = await planLocalMods(localBundle, await readInstalled(localF), ["beta"], fw.version,
    async () => release, undefined, { sources: [gammaSource], readLatest: async () => gamma });
  assert.deepEqual(localPlan.changes.map((change) => [change.id, change.action]),
    [["alpha", "keep"], ["gamma", "add"], ["beta", "add-local"]]);
  const localTry = await install(localF.g, localPlan.bundle, { mods: ["alpha", "gamma", "beta"], bootStart: false },
    localF.opts({ target: "ram" }));
  assert.equal(localTry.ok, true, localTry.error);
  const localSnapshot = await readInstalled(localF);
  assert.equal(localSnapshot?.ram, true);
  assert.equal(localSnapshot?.mods.find((mod) => mod.id === "alpha")?.release?.identity.sha256, release.digest);
  assert.equal(localSnapshot?.mods.find((mod) => mod.id === "gamma")?.release?.identity.sha256, gamma.digest);
  assert.equal(localSnapshot?.mods.find((mod) => mod.id === "beta")?.release, null);
  const repeated = await planLocalMods(localBundle, localSnapshot, ["beta"], fw.version,
    async (source) => source.url === gammaSource.url ? gamma : release);
  assert.deepEqual(repeated.changes.map((change) => [change.id, change.action]),
    [["alpha", "keep"], ["gamma", "keep"], ["beta", "replace-with-local"]]);
  assert.ok(localSnapshot);
  const temporary = await planMarketplace(platform, localSnapshot, [], ["gamma"], fw.version,
    async () => release, async () => release,
    [], (mod) => readInstalledLocalMod(localSnapshot, mod, (path) => localF.dev.pull(path)));
  const priorCommands = localF.dev.commands.length;
  const temporaryResult = await install(localF.g, temporary.bundle, { mods: ["alpha", "beta"], bootStart: false },
    localF.opts({ target: "ram" }));
  assert.equal(temporaryResult.ok, true, temporaryResult.error);
  assert.equal((await readInstalled(localF))?.ram, true);
  assert.deepEqual((await readInstalled(localF))?.mods.map((mod) => mod.id).sort(), ["alpha", "beta"]);
  assert.ok(!localF.dev.commands.slice(priorCommands).some((cmd) => cmd.includes("mount -o remount,rw /vendor")));
  writeFileSync(join(f.root, "data/tinkerglass/config/alpha.conf"), "value=kept\n");
  const removal = await planMarketplace(platform, snapshot, [], ["alpha"], fw.version, async () => release, async () => release);
  const second = await install(f.g, removal.bundle, { mods: [], bootStart: false }, f.opts());
  assert.equal(second.ok, true, second.error);
  assert.equal(readFileSync(join(f.root, "data/tinkerglass/config/alpha.conf"), "utf8"), "value=kept\n");
  assert.deepEqual((await readInstalled(f))?.mods, []);
});

test("ZIP mod installs unpacked panel and retains it through another install", async () => {
  const f = await goggles();
  const base = await bundle("0.1.1");
  const usbd = new TextEncoder().encode("usbd");
  const entry: FileEntry = { path: "bin/tg-usbd", sha256: await sha256Hex(usbd), size: usbd.length, mode: "0755", label: "exec" };
  const platform = { ...base, files: new Map([...base.files, [entry.path, usbd]]),
    meta: { ...base.meta, runtime: { files: [...base.meta.runtime.files, entry] },
      mods: base.meta.mods.filter((mod) => mod.manifest.id.startsWith("core.")) } };
  const manifest = validateManifest({ schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { preload: { src: ["main.c"] } }, web: { panel: "web/Panel.svelte" } });
  const lib = new TextEncoder().encode("alpha"), html = new TextEncoder().encode("<p>panel</p>");
  const file: FileEntry = { path: "mods/alpha/alpha.so", sha256: await sha256Hex(lib), size: lib.length, mode: "0644", label: "lib" };
  const meta: ModReleaseMeta = { schema: 1, sdk: device.sdk, manifest, files: [file],
    panel: { entry: "index.html", files: [{ path: "index.html", sha256: await sha256Hex(html), size: html.length }] } };
  const archive = writeModRelease(meta, new Map([[file.path, lib]]), new Map([["index.html", html]]));
  const local = { sha256: await sha256Hex(archive), mod: await readModRelease(archive) };
  const unexpected = async () => { throw new Error("unexpected network"); };
  const firstPlan = await planMarketplace(platform, null, [], [], fw.version, unexpected, unexpected, [local]);
  const first = await install(f.g, firstPlan.bundle, { mods: ["alpha"], bootStart: false }, f.opts());
  assert.equal(first.ok, true, first.error);
  const snapshot = await readInstalled(f);
  assert.ok(snapshot?.mods[0].local);
  const retain = () => readInstalledLocalMod(snapshot, snapshot.mods[0], (path) => f.dev.pull(path));
  assert.deepEqual((await retain()).mod.panel.get("index.html"), html);
  const secondPlan = await planMarketplace(platform, snapshot, [], [], fw.version, unexpected, unexpected, [], retain);
  const second = await install(f.g, secondPlan.bundle, { mods: ["alpha"], bootStart: false }, f.opts());
  assert.equal(second.ok, true, second.error);
  const installed = await readInstalled(f);
  assert.equal(installed?.mods[0].local?.sha256, local.sha256);
  assert.ok(installed);
  const beta = validateManifest({ schema: 3, id: "beta", name: "Beta", version: "1.0.0", summary: "test",
    sdk: "^1.0.0", platforms: { zv902: "*" }, build: { preload: { src: ["main.c"] } } });
  const betaBytes = new TextEncoder().encode("local beta");
  const betaFile: FileEntry = { path: "mods/beta/beta.so", sha256: await sha256Hex(betaBytes),
    size: betaBytes.length, mode: "0644", label: "lib" };
  const localBundle = { ...platform, source: "local" as const,
    files: new Map([...platform.files, [betaFile.path, betaBytes]]),
    meta: { ...platform.meta, mods: [...platform.meta.mods, { manifest: beta, files: [betaFile] }] } };
  const readLocal = (mod: typeof installed.mods[number]) =>
    readInstalledLocalMod(installed, mod, (path) => f.dev.pull(path));
  const ramPlan = await planLocalMods(localBundle, installed, ["beta"], fw.version, unexpected, readLocal);
  assert.equal(ramPlan.changes[0].to.localSha256, local.sha256);
  const ramTry = await install(f.g, ramPlan.bundle, { mods: ["alpha", "beta"], bootStart: false },
    f.opts({ target: "ram" }));
  assert.equal(ramTry.ok, true, ramTry.error);
  const ramSnapshot = await readInstalled(f);
  assert.ok(ramSnapshot?.ram);
  const retained = ramSnapshot.mods.find((mod) => mod.id === "alpha");
  assert.ok(retained?.local);
  assert.equal(retained.local.sha256, local.sha256);
  assert.deepEqual((await readInstalledLocalMod(ramSnapshot, retained, (path) => f.dev.pull(path))).mod.panel.get("index.html"), html);
});

test("install preflight rejects before changing device state", async () => {
  const f = await goggles();
  const prior = f.dev.commands.length;
  await assert.rejects(install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts({
    preflight: async () => { throw new Error("snapshot changed"); },
  })), /snapshot changed/);
  assert.deepEqual(f.dev.commands.slice(prior), []);
});

test("fresh install: phases, staged in the temp folder, the commit the one write, started, healthy; no config written", async () => {
  const f = await goggles();
  const steps: Step[] = [], detail: { step: Step | undefined; line: string; writing: boolean }[] = [], lines: string[] = [], written: (Step | undefined)[] = [];
  const res = await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, f.opts({
    log: (s) => lines.push(s), step: (s) => steps.push(s),
    detail: (line, writing) => detail.push({ step: steps.at(-1), line, writing }),
    written: () => written.push(steps.at(-1)),
  }));
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(steps, ["check", "prepare", "upload", "commit", "start", "health", "finish"]);
  assert.deepEqual(written, ["commit"], "the write is over before the USB switch and the start");
  const s = await status(f);
  assert.equal(s?.version, "0.1.0");
  assert.equal(s?.session.running, true);
  assert.deepEqual(s?.mods?.map((m) => m.id), ["core.display", "core.link", "background"]);
  assert.ok(!existsSync(join(f.root, "data/tinkerglass/config/background.conf")));
  assert.ok(lines.some((l) => /^upload stage: \/data\/tinkerglass\/tmp\/stage-[0-9a-f]{16}$/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /^uploaded \d+ files, \d+ KB in [\d.]+ s \(\d+ KB\/s over adb\)$/.test(l)));
  assert.deepEqual(readdirSync(join(f.root, "data/tinkerglass/tmp")).filter((n) => n.startsWith("stage-")), [], "the stage is gone after the commit");
  const writes = detail.filter((d) => d.writing);
  assert.ok(writes.length > 0 && writes.every((d) => d.step === "commit" || d.step === "finish"), JSON.stringify(detail));
  assert.ok(detail.some((d) => d.step === "commit" && /^tgd commit \/data\/tinkerglass\/tmp\/stage-/.test(d.line) && d.writing), "the commit names itself first");
  assert.ok(!f.dev.commands.some((c) => /tgd|\/data\/local\/tmp/.test(c)), `the shell only starts the server:\n${f.dev.commands.join("\n")}`);
  assert.match(tgLog(f), /I journal\[\d+\] install v0\.1\.0-\S+ \(core\.display,core\.link,background\) by host/);
});

test("a corrupted stage file: the commit fails, nothing on /vendor changes, the stage goes", async () => {
  const f = await goggles();
  const first = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  assert.equal(first.ok, true, first.error);
  const l = f.g.link, stage = await l.newStage();
  const plan = await makePlan(await bundle("0.2.0"), { mods: [], bootStart: false }, fw.version);
  for (const file of plan.files)
    await l.writeFile(`${stage}/files/${file.path}`, file.path === "lib/loader.so" ? txt("not the loader") : file.data);
  await l.writeFile(`${stage}/index`, txt(plan.index));
  const r = await l.commit(stage, false);
  assert.equal(r.code, Code.FAILED);
  assert.match(r.message, /hash mismatch: lib\/loader\.so/);
  assert.equal(r.committed, undefined);
  assert.equal(readlinkSync(join(f.root, "vendor/tinkerglass/current")), first.plan.dir);
  assert.ok(!existsSync(join(f.root, stage)), "the stage is removed after a failed commit");
  assert.equal((await status(f))?.vendor_ro, true);
  const bad = await l.commit("/data/tinkerglass/state", false);
  assert.equal(bad.code, Code.INVALID, "only a stage from NewStage");
});

test("a commit published but not synced (exit 3): not started, settled or reverted", async () => {
  const f = await goggles();
  await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  await f.g.link.stop();
  await commitOnly(f, "0.2.0");   // an identical retry publishes its receipt before the failing sync
  f.dev.env = { TG_TEST_FSYNC_FAIL: "1" };
  await f.g.link.close();
  f.g = await link(f.dev);
  const res = await install(f.g, await bundle("0.2.0"), { mods: [], bootStart: true }, f.opts());
  assert.equal(res.ok, false);
  assert.match(String(res.error), /published.*not synced.*not starting, settling or reverting it/);
  assert.equal(res.status?.session.running, false);
  assert.equal(res.status?.armed, false);
});

test("SELinux: the host's server switches it before it serves", async () => {
  const dev = stock();
  const enforce = () => readFileSync(join(dev.root, "dev/mem"))[MEM_B + fw.selinuxEnforceOffset];
  assert.equal(enforce(), 1, "a stock boot");
  const g = await link(dev);
  assert.equal(dev.firmware?.version, "01.00.1600");
  assert.equal(enforce(), 0, "permissive before it served");
  await g.link.close();
});

test("SELinux stays enforcing: the connection is refused at once with why, no retry", async () => {
  const dev = stock();
  dev.env = { TG_TEST_SELINUX_STUCK: "1" };   // the store on /dev/mem does not take: still enforcing
  await connected(dev);
  const t0 = Date.now();
  await assert.rejects(link(dev), (e: Error) => e instanceof StaysEnforcing &&
    /^SELinux stays enforcing: firmware 01\.00\.1600 has no known selinux_state address, so tinkerglass cannot switch it to permissive and does not work with these goggles\. Restart the goggles and connect again\.$/.test(e.message));
  assert.equal(dev.servers.length, 1, "one server start, not retried");
  assert.ok(Date.now() - t0 < 12_000);
});

test("update with the old session stopped: previous version removed after health; config kept", async () => {
  const f = await goggles();
  await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, f.opts());
  await f.g.link.stop();
  writeFileSync(join(f.root, "data/tinkerglass/config/background.conf"), "enabled=0\n");
  const res = await install(f.g, await bundle("0.2.0"), { mods: ["background"], bootStart: false }, f.opts());
  assert.equal(res.ok, true, res.error);
  const s = await status(f);
  assert.equal(s?.version, "0.2.0");
  assert.deepEqual(s?.other_versions, []);
  assert.equal(readFileSync(join(f.root, "data/tinkerglass/config/background.conf"), "utf8"), "enabled=0\n");
});

test("an update switches the running session to the new version, without the stock UI in between", async () => {
  const f = await goggles();
  const first = await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, f.opts());
  const before = sessionView(await status(f)).ui;
  const stockStarts = () => (tgLog(f).match(/starting the stock UI/g) ?? []).length;
  const n = stockStarts();
  const lines: string[] = [];
  const res = await install(f.g, await bundle("0.2.0"), { mods: ["background"], bootStart: false }, f.opts({ log: (s) => lines.push(s) }));
  assert.equal(res.ok, true, res.error);
  assert.ok(lines.some((l) => /switching the running session/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /stopping the running session/.test(l)));
  assert.match(tgLog(f), /switching to .*0\.2\.0/);
  assert.doesNotMatch(tgLog(f), /handing the session over/, "the same tgd: switched in place");
  assert.equal(stockStarts(), n, "the stock UI did not come back");
  const s = await status(f);
  assert.equal(s?.version, "0.2.0");
  assert.ok(sessionView(s).ui !== before, "a new UI");
  assert.ok((first.status?.session.info?.tgdPid ?? 0) > 0);
  assert.equal(s?.session.info?.tgdPid, first.status?.session.info?.tgdPid, "the same supervisor still runs");
  assert.equal(s?.session.info?.tgdVersion, "test", "the supervisor says its version");
  assert.equal(s?.vendor_ro, true);
});

test("an update whose tgd changed: the supervisor hands over to the new tgd, same process, no stock UI", async () => {
  const f = await goggles();
  const first = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  const pid = first.status!.session.info!.tgdPid;
  const stockStarts = () => (tgLog(f).match(/starting the stock UI/g) ?? []).length;
  const n = stockStarts();
  const other = new Uint8Array([...readFileSync(TGD), ...txt("\0another tgd")]);
  const res = await install(f.g, await bundle("0.2.0", other), { mods: [], bootStart: false }, f.opts());
  assert.equal(res.ok, true, res.error);
  assert.match(tgLog(f), /tgd changed: handing the session over to v0\.2\.0-/);
  assert.equal(res.status?.session.info?.tgdPid, pid, "the same pid");
  assert.equal(readlinkSync(`/proc/${pid}/exe`), join(f.root, "vendor/tinkerglass", res.plan.dir, "bin/tgd"));
  assert.equal(stockStarts(), n, "the stock UI did not come back");
});

test("an update that never gets healthy is rolled back", async () => {
  const f = await goggles();
  const first = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  assert.equal(first.ok, true);
  writeFileSync(join(f.root, "ui.mode"), "silent");
  const lines: string[] = [];
  const res = await install(f.g, await bundle("0.2.0"), { mods: [], bootStart: false }, f.opts({ healthTimeoutMs: 15000, log: (s) => lines.push(s) }));
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(res.rollbackError, undefined);
  assert.equal(readlinkSync(join(f.root, "vendor/tinkerglass/current")), first.plan.dir);
  assert.ok(lines.some((l) => /^rolled back to v0\.1\.0-/.test(l)), lines.join("\n"));
  assert.match(readFileSync(join(f.root, "data/tinkerglass/state/last_crash"), "utf8"), /not healthy/);
});

test("a rollback that throws is still a result: rollbackError, suspect kept", async () => {
  const f = await goggles();
  await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  writeFileSync(join(f.root, "ui.mode"), "silent");
  f.g.link.revert = () => Promise.reject(new Error("revert: no answer within 90 s"));
  const res = await install(f.g, await bundle("0.2.0"), { mods: [], bootStart: false }, f.opts({ healthTimeoutMs: 15000 }));
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, false);
  assert.equal(res.rollbackError, "rollback: revert: no answer within 90 s");
  assert.match(String(res.error), /did not become healthy.*; rollback: revert: no answer/);
});

test("a healthy update whose settle leaves /vendor writable fails, and nothing after it runs", async () => {
  const f = await goggles();
  await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  const lines: string[] = [];
  const res = await install(f.g, await bundle("0.2.0"), { mods: [], bootStart: false }, f.opts({
    log: (s) => lines.push(s),
    running: () => writeFileSync(join(f.root, "mounts/ro-fail"), ""),
  }));
  assert.equal(res.ok, false);
  assert.match(String(res.error), /not settled: .*NOT read-only/);
  assert.equal(res.suspect, undefined);
  assert.ok(!lines.some((l) => /boot start (armed|off)$|is running and healthy/.test(l)), lines.join("\n"));
});

for (const arm of [true, false]) test(`healthy install reports failed ${arm ? "arm" : "disarm"} without rollback`, async () => {
  const f = await goggles(), state = join(f.root, "data/tinkerglass/state");
  const res = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: arm }, f.opts({
    step: (s) => { if (s === "finish") {
      if (arm) writeFileSync(join(state, "disabled"), "on");
      else {
        assert.equal(tgdCli(f, "arm").status, 0);
        rmSync(join(state, "armed"));
        mkdirSync(join(state, "armed"));
      }
    } },
  }));
  assert.equal(res.ok, false);
  assert.match(String(res.error), arm ? /healthy.*kill switch/ : /healthy.*armed/);
  assert.equal(res.rolledBack, false);
  assert.equal(res.status?.session.running, true);
  if (!arm) assert.equal(res.status?.boot_trigger, false, "still remove the next boot's trigger");
});

/** /data/local/tmp with what earlier dev tools and a cut-off uninstall left, and someone else's file. */
function devTmp(f: Fake): string {
  const tmp = join(f.root, "data/local/tmp");
  mkdirSync(join(tmp, "tinkerglass-dev/sub"), { recursive: true });
  writeFileSync(join(tmp, "tinkerglass-dev/sub/f"), "x");
  writeFileSync(join(tmp, "tinkerglass-tgd.0123456789abcdef"), "x");
  writeFileSync(join(tmp, "other"), "x");
  return tmp;
}

test("uninstall keeps settings and removes everything on /vendor", async () => {
  const f = await goggles();
  await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, f.opts());
  writeFileSync(join(f.root, "data/tinkerglass/config/background.conf"), "picture=Aurora\n");
  const tmp = devTmp(f);
  const lines: string[] = [];
  assert.deepEqual((await uninstall(f.g, false, { log: (s) => lines.push(s) })).left, 0);
  assert.ok(!existsSync(join(f.root, "vendor/tinkerglass")));
  assert.deepEqual(readdirSync(tmp), ["other"], "dev tools' files and tgd copies go; others stay");
  assert.doesNotMatch(lines.join("\n"), /stay on \/vendor/);
  assert.ok(existsSync(join(f.root, "data/tinkerglass/config/background.conf")));
  assert.equal(await status(f), null);
});

test("uninstall keeps a version in use; after a restart, uninstall runs a copy of its tgd, which removes it", async () => {
  const f = await goggles();
  await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, f.opts());
  const vendor = join(f.root, "vendor/tinkerglass"), dir = readlinkSync(join(vendor, "current"));
  const fd = openSync(join(vendor, dir, "index"), "r");   // a process outliving the session (tg-usbd) holds it
  const lines: string[] = [];
  try {
    assert.equal((await uninstall(f.g, false, { log: (s) => lines.push(s) })).left, 1);
  } finally { closeSync(fd); }
  assert.match(lines.join("\n"), /1 old version\(s\) were still in use .* never started again; the next install deletes them/);
  assert.deepEqual(readdirSync(vendor), [dir]);
  assert.equal(await status(f), null);
  assert.equal((await uninstall(f.g, false, { log: quiet })).left, 0);
  assert.match(tgLog(f), /uninstall with the tgd of .*kept on \/vendor by an earlier uninstall/);
  assert.ok(!existsSync(vendor));
  assert.ok(!existsSync(join(f.root, "mounts/vendor.rw")), "/vendor read-only again");
  assert.ok(!existsSync(join(f.root, "data/tinkerglass/tmp")), "the temp folder goes, the copy with it");
  lines.length = 0;
  const tmp = devTmp(f);
  assert.equal((await uninstall(f.g, false, { log: (s) => lines.push(s) })).left, null);
  assert.match(lines.join("\n"), /nothing installed/);
  assert.deepEqual(readdirSync(tmp), ["other"]);
});

test("a leftover's older tgd: never run from /vendor; dirs it leaves count as still in use", async () => {
  const f = await goggles();
  const leftover = (keep: boolean) => {
    const bin = join(f.root, "vendor/tinkerglass/v0.0.9-old/bin/tgd");
    mkdirSync(dirname(bin), { recursive: true });
    // like a tgd without leave_vendor_image: deleting its own running binary would keep /vendor rw
    writeFileSync(bin, `#!/bin/sh\ncase "$0" in *vendor/tinkerglass/*) echo 'ran from /vendor'; exit 1;; esac\n` +
      `${keep ? "" : `rm -rf "$TG_ROOT/vendor/tinkerglass"\n`}echo removed\n`);
    chmodSync(bin, 0o755);
  };
  leftover(true);
  const lines: string[] = [];
  assert.equal((await uninstall(f.g, true, { log: (s) => lines.push(s) })).left, 1);
  assert.match(lines.join("\n"), /1 old version\(s\) were still in use/);
  leftover(false);
  assert.equal((await uninstall(f.g, true, { log: quiet })).left, 0);
  assert.ok(!existsSync(join(f.root, "vendor/tinkerglass")));
});

test("a firmware without a boot trigger installs the rc but does not arm", async () => {
  const f = await goggles();
  const lines: string[] = [];
  const unknown = firmwareInfo(null);
  assert.equal(unknown.bootStart, false);
  const res = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: true }, f.opts({ firmware: unknown, log: (s) => lines.push(s) }));
  assert.equal(res.ok, true, res.error);
  assert.ok(lines.some((l) => /no known boot trigger/.test(l)));
  assert.equal((await status(f))?.boot_start_installed, true, "the rc is part of the version");
  assert.equal((await status(f))?.armed, false);
});

test("install with --boot-start arms boot start and plants the trigger", async () => {
  const f = await goggles();
  const res = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: true }, f.opts());
  assert.equal(res.ok, true, res.error);
  const s = await status(f);
  assert.equal(s?.armed, true);
  assert.equal(s?.boot_trigger, true);
  assert.match(readFileSync(join(f.root, "cache/upgrade_test/upgrade_info"), "utf8"), /upgrade_tag:client_saved_cmd_size/);
});

test("start at power-on turned off during the final check: the install leaves it off", async () => {
  const f = await goggles();
  let off = false;
  const res = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: true }, f.opts({
    running: () => { off = true; },          // the early report: the check is still to come
    bootStartWanted: () => !off,
  }));
  assert.equal(res.ok, true, res.error);
  const s = await status(f);
  assert.equal(s?.armed, false);
  assert.equal(s?.boot_trigger, false);
});

test("boot never|off|on, stop and start: the kill switch and boot start, no step in between opening more", async () => {
  const f = await goggles();
  const res = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: true }, f.opts());
  assert.equal(res.ok, true, res.error);
  const mode = async () => {
    const s = await status(f);
    return { never: s?.disabled, armed: s?.armed, trigger: s?.boot_trigger, running: s?.session.running };
  };

  assert.match(await setBootMode(f.g, "never"), /kill switch on; the mods stopped/);
  assert.deepEqual(await mode(), { never: true, armed: true, trigger: true, running: false },
    "the session stops; the trigger stays for the next boot to prove the handoff (tgd boot then removes it)");
  await assert.rejects(startSession(f.g, { log: quiet }), /kill switch/, "not even started by hand");
  assert.equal((await status(f))?.session.running, false);

  await setBootMode(f.g, "off");
  assert.deepEqual(await mode(), { never: false, armed: false, trigger: false, running: false });

  await setBootMode(f.g, "never");
  await setBootMode(f.g, "on");
  assert.deepEqual(await mode(), { never: false, armed: true, trigger: true, running: false });

  assert.equal((await startSession(f.g, { log: quiet })).ok, true);
  assert.equal((await mode()).running, true);
  assert.equal((await f.g.link.stop()).ending, false, "over ADB the answer comes once the session stopped");
  assert.equal((await mode()).running, false);

  // arming that fails leaves the kill switch as it was
  await setBootMode(f.g, "off");
  await setBootMode(f.g, "never");
  rmSync(join(f.root, "vendor/tinkerglass/boot.rc"));
  await assert.rejects(setBootMode(f.g, "on"), /boot start is not installed/);
  assert.deepEqual(await mode(), { never: true, armed: false, trigger: false, running: false });
});

test("rollback swaps back to the previous version; the answer says what is current", async () => {
  const f = await goggles();
  const a = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  await f.g.link.stop();
  // a commit without its settle keeps the previous version
  const c = await commitOnly(f, "0.2.0");
  assert.deepEqual([c.committed?.dir, c.committed?.previous], [c.dir, a.plan.dir]);
  const r = await f.g.link.rollback();
  assert.equal(r.code, Code.OK, r.message);
  assert.deepEqual([r.rolled?.swapped, r.rolled?.current], [true, a.plan.dir]);
  assert.equal((await status(f))?.dir, a.plan.dir);
});

test("RAM try: tgd mounts it, nothing persistent on /vendor; data dirs get the contract mode", async () => {
  const f = await goggles();
  mkdirSync(join(f.root, "vendor/tinkerglass"));
  const res = await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, f.opts({ target: "ram" }));
  assert.equal(res.ok, true, res.error);
  const s = await status(f);
  assert.equal(s?.ram, true);
  assert.equal(s?.tree, null);
  assert.ok(!existsSync(join(f.root, "mounts/remount.log")), "/vendor never remounted");
  assert.equal((statSync(join(f.root, "data/tinkerglass")).mode & 0o777).toString(8), "771");
  assert.match((await f.g.link.leaveRam()).message, /^RAM try ended/);
  assert.equal(await status(f), null, "nothing on /vendor below it");
});

test("RAM try over an installed version does not remount vendor or change boot start; RAM and /vendor never switch in place", async () => {
  const f = await goggles();
  const first = await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: true }, f.opts());
  assert.equal(first.ok, true, first.error);
  const before = await status(f);
  const remounts = readFileSync(join(f.root, "mounts/remount.log"), "utf8");
  const lines: string[] = [];
  const result = await install(f.g, await bundle("0.2.0"), { mods: ["background"], bootStart: false }, f.opts({ target: "ram", log: (s) => lines.push(s) }));
  assert.equal(result.ok, true, result.error);
  assert.ok(lines.some((l) => /moves between RAM and \/vendor: stopping/.test(l)), lines.join("\n"));
  const after = await status(f);
  assert.equal(after?.ram, true);
  assert.equal(after?.version, "0.2.0");
  assert.equal(after?.armed, before?.armed);
  assert.equal(after?.boot_trigger, before?.boot_trigger);
  assert.equal(readFileSync(join(f.root, "mounts/remount.log"), "utf8"), remounts);
  await uninstall(f.g, false, { log: quiet });
  assert.ok(!existsSync(join(f.root, "vendor/tinkerglass")));
});

test("the mods count as running at the loader's early report; settle still waits for tgd's check", async () => {
  const f = await goggles();
  await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  let at = -1;
  const phases: string[] = [], seq: string[] = [];
  const res = await install(f.g, await bundle("0.2.0"), { mods: [], bootStart: false }, f.opts({
    running: (s) => { at = seq.length; assert.ok(isRunning(s)); },
    session: (p) => phases.push(p.phase),
    detail: (line) => seq.push(line),
  }));
  assert.equal(res.ok, true, res.error);
  assert.ok(at >= 0, "running was reported");
  assert.ok(!seq.slice(0, at).some((c) => /^tgd settle /.test(c)), "nothing settled before the report");
  assert.ok(seq.slice(at).some((c) => /^tgd settle /.test(c)), "settled afterwards");
  assert.equal(phases.at(-1), "healthy");
});

test("a start that looks fine early but never gets healthy is still rolled back", async () => {
  const f = await goggles();
  const first = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: false }, f.opts());
  writeFileSync(join(f.root, "ui.mode"), "late-crash");
  let early = false;
  const res = await install(f.g, await bundle("0.2.0"), { mods: [], bootStart: false }, f.opts({ healthTimeoutMs: 15000, running: () => { early = true; } }));
  assert.equal(early, true, "the early report was seen");
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(readlinkSync(join(f.root, "vendor/tinkerglass/current")), first.plan.dir);
});

test("settings: a running session reloads its UI, without the stock UI in between", async () => {
  const f = await goggles();
  await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, f.opts());
  const before = sessionView(await status(f)).ui;
  const stockStarts = () => (tgLog(f).match(/starting the stock UI/g) ?? []).length;
  const n = stockStarts();
  const r = await reloadSession(f.g, { log: quiet });
  assert.equal(r.ok, true);
  const after = sessionView(r.status);
  assert.ok(after.ui && after.ui !== before, "a new UI");
  assert.equal(stockStarts(), n, "the stock UI did not come back");
});

test("the log subscription: new lines as they are written, from the subscription on", async () => {
  const f = await goggles();
  mkdirSync(join(f.root, "data/tinkerglass/log"), { recursive: true });   // tgd's tree, as an install leaves it
  await f.g.link.journal("before the subscription");
  const got: string[] = [];
  f.g.link.onEvent((e: LinkEvent) => { if (e.$case === "log") got.push(e.value.text); });
  await f.g.link.subscribe([Topic.LOG]);
  await f.g.link.journal("one");   // right away: the subscription starts when the server took it
  await f.g.link.journal("two");
  const end = Date.now() + 5000;
  while (Date.now() < end && !got.join("").includes("two")) await new Promise((r) => setTimeout(r, 50));
  const text = got.join("");
  assert.match(text, /I journal\[\d+\] one\n[\s\S]*I journal\[\d+\] two\n$/);
  assert.doesNotMatch(text, /before the subscription/);
  assert.ok(got.every((t) => t.endsWith("\n")), "whole lines");
});

test("tg config reads the schema the goggles hold and refuses a value the goggles would replace by the default", async () => {
  const f = await goggles();
  const res = await install(f.g, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, f.opts());
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(await installedSchema(f.g, "background"), { enabled: { type: "bool", live: false, secret: false } });
  const conf = join(f.root, "data/tinkerglass/config/background.conf");
  const before = existsSync(conf) ? readFileSync(conf, "utf8") : null;
  await assert.rejects(changeConfig(f.g, "background", { enabled: "maybe" }), ConfigRefused);
  assert.equal(existsSync(conf) ? readFileSync(conf, "utf8") : null, before, "nothing written");
  const r = await changeConfig(f.g, "background", { enabled: "off" });
  assert.equal(r.config.enabled, "0");
  assert.match(readFileSync(conf, "utf8"), /^enabled=0$/m);
});

test("a downgrade: this version installs over a newer one whose state files have more fields, and keeps them readable", async () => {
  const f = await goggles();
  // the "newer" install: a version from a later release, its files carrying fields this one does not know
  const newer = await install(f.g, await bundle("9.9.0"), { mods: [], bootStart: true }, f.opts());
  assert.equal(newer.ok, true, newer.error);
  const state = join(f.root, "data/tinkerglass/state");
  writeFileSync(join(state, "install_id"), readFileSync(join(state, "install_id"), "utf8").trimEnd() + " future=1\n");
  writeFileSync(join(state, "last_boot"), "ok (updated from a host) future=1\n");
  const res = await install(f.g, await bundle("0.1.0"), { mods: [], bootStart: true }, f.opts());
  assert.equal(res.ok, true, res.error);
  const s = await status(f);
  assert.equal(s?.version, "0.1.0");
  assert.equal(s?.armed, true);
  // what this version writes has the fields it knows, in their place: a newer one reads them
  const receipt = readFileSync(join(state, "install_id"), "utf8").trim().split(" ");
  assert.deepEqual([receipt.length, receipt[0], receipt[2]], [4, "vendor", res.plan.dir]);
  const session = readFileSync(join(f.root, "data/tinkerglass/run/session"), "utf8").trim();
  assert.match(session, /^mode=\w+ tgd=\d+ ui=\d+ started=\d+ healthy=1 dir=\S+ version=test$/);
});

linuxC.describe("install", { concurrency: 8 }, () => {
  for (const [name, fn] of cases) linuxC.test(name, fn);
});
sealed = true;
