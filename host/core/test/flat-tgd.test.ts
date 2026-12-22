// The Goggles N3 from the host's side, with the real tgd and the host's own server, SELinux enforcing: install, start, settings, start at
// power-on, a version that does not start, uninstall. The install's own steps: flatinstall.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostLink, buildHostTgd, fakeEnv, fakeMem, makeFakeRoot, MEM_B } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { killAll, tmpDir } from "../../leftovers.ts";
import { linuxC } from "../../testing.ts";
import { serverOf } from "../src/adblink.ts";
import { backendOf } from "../src/backend.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { readInstalledMods } from "../src/mod/installed.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { sessionView, watchTiming } from "../src/session.ts";
import { FakeFlatGoggles } from "./fake.ts";

const { test, before, after } = linuxC;
const TMP = tmpDir("flat-tgd-"), TGD = join(TMP, "tgd"), LINK = join(TMP, "link"), roots: string[] = [], fakes: FakeFlatGoggles[] = [];
before(() => {
  const repo = resolve(fileURLToPath(import.meta.url), "../../../..");
  buildHostTgd(repo, TGD, "zv300");
  buildHostLink(repo, LINK, "zv300");
});
after(async () => {
  await killAll(fakes.flatMap((f) => f.servers));
  for (const r of roots) spawnSync(TGD, ["stop"], { env: fakeEnv(r) });
  rmSync(TMP, { recursive: true, force: true });
});
watchTiming.pollMs = 100;

const N3 = backendOf(firmwareInfo("01.00.0900", "zv300"));

async function bundle(version: string) {
  const files = new Map<string, Uint8Array>(), txt = (s: string) => new TextEncoder().encode(`${s} ${version}`);
  const entry = async (path: string, data: Uint8Array, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, data);
    return { path, sha256: await sha256Hex(data), size: data.length, mode, label } satisfies FileEntry;
  };
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: { files: [await entry("bin/tgd", new Uint8Array(readFileSync(TGD)), "exec", "0755"), await entry("lib/loader.so", txt("loader"), "lib"),
      await entry("lib/bootstrap.so", txt("bootstrap"), "lib"), await entry("boot.rc", txt("rc"), "file")] },
    mods: [{
      manifest: validateManifest({ schema: 2, id: "core.link", name: "Link", version, summary: "s", build: { bins: { tinkerglass_link: { src: ["link.c"] } } } }),
      files: [await entry(device.files.link, new Uint8Array(readFileSync(LINK)), "exec", "0755")],
    }, {
      manifest: validateManifest({ schema: 2, id: "demo", name: "Demo", version, summary: "s", default: true, build: { preload: { src: ["d.c"] } },
        config: { colour: { type: "enum", label: "Colour", default: "teal", options: ["teal", "amber"], live: true } } }),
      files: [await entry("mods/demo/demo.so", txt("demo"), "lib")],
    }],
  };
  return readBundle(writeBundle(meta, files), "official");
}

async function goggles() {
  const root = mkdtempSync(join(TMP, "n3-"));
  makeFakeRoot(root);
  roots.push(root);
  fakeMem(root, { [MEM_B]: 0x12345678 });   // no known selinux_state: these goggles stay enforcing
  const dev = new FakeFlatGoggles(root), g = await dev.connect(serverOf(await bundle("0.0.1"))), logs: string[] = [], o = { log: (s: string) => { logs.push(s); }, service: dev.service };
  const read = (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : "";
  fakes.push(dev);
  return { dev, g, o, logs, root, read,
    install: async (version: string, bootStart = false) => N3.install(g, await bundle(version), { mods: ["demo"], bootStart }, { ...o, firmware: dev.firmware, target: "vendor", healthTimeoutMs: 15000 }) };
}

test("install, settings, reload, start, stop and uninstall", async () => {
  const { dev, g, o, root, read, install } = await goggles();
  assert.equal(await g.status(), null);
  await assert.rejects(N3.start(g, o), /tinkerglass is not installed/);
  await assert.rejects(N3.setBootMode(g, "on", o), /tinkerglass is not installed/);
  const res = await install("0.1.0");
  assert.equal(res.ok, true, res.error);
  assert.deepEqual([res.status?.version, res.status?.tree, res.status?.armed, res.status?.vendor_ro], ["0.1.0", null, false, true]);
  assert.deepEqual((await readInstalledMods(g))?.mods.map((m) => m.id), ["demo"]);

  assert.deepEqual(await g.getConfig("demo"), { colour: "teal" });
  assert.deepEqual(await g.setConfig("demo", { colour: "amber" }), { config: { colour: "amber" }, reload: false, reloading: false });
  await assert.rejects(g.setConfig("demo", { size: "1" }), /no setting/);

  const ui = sessionView(res.status).ui, served = dev.served.length;
  const reloaded = await N3.reload(g, o);
  assert.equal(reloaded.ok, true);
  assert.notEqual(sessionView(reloaded.status).ui, ui);
  assert.equal(dev.served.length, served, "a reload needs no service channel");
  assert.equal((await N3.start(g, o)).ok, true);
  assert.match(await g.log(100), /install v0\.1\.0-[0-9a-f]{8} \(core\.link,demo\) by host/);

  await g.link.stop();
  assert.deepEqual([(await g.status())?.session.running, (await g.status())?.stock_ui], [false, "running"]);
  await N3.uninstall(g, false, o);
  assert.equal(await g.status(), null);
  assert.deepEqual(readdirSync(join(root, "vendor")), ["etc"]);
  assert.deepEqual(readdirSync(join(root, "data/tinkerglass")).sort(), ["config", "data", "log", "tmp"]);
  assert.match(read("data/tinkerglass/config/demo.conf"), /colour=amber/);
  assert.equal((await install("0.1.0")).ok, true, "and again");
  assert.deepEqual(await N3.uninstall(g, true, o), { left: null, status: null });
  assert.equal(read("data/tinkerglass/config/demo.conf"), "");
});

test("start at power-on and the kill switch", async () => {
  const { g, o, install, read } = await goggles();
  assert.equal((await install("0.1.0", true)).ok, true);
  const state = async () => { const s = await g.status(); return [s?.armed, s?.disabled, s?.boot_trigger, s?.session.running]; };
  assert.deepEqual(await state(), [true, false, true, true]);
  assert.match(read("cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD"), /ctl\.loadrc \/vendor\/tg_boot\.rc; .*: upgrade_test$/);
  await N3.setBootMode(g, "never", o);
  assert.deepEqual(await state(), [true, true, true, false]);
  await assert.rejects(N3.start(g, o), /the kill switch is on/);
  await assert.rejects(install("0.2.0"), /the kill switch is on/);
  await N3.setBootMode(g, "off", o);
  assert.deepEqual(await state(), [false, false, false, false]);
  await N3.setBootMode(g, "on", o);
  assert.deepEqual(await state(), [true, false, true, false]);
  await N3.setBootMode(g, "off", o);
  assert.deepEqual(await state(), [false, false, false, false]);
  await assert.rejects(N3.setBootMode(g, "on", {}), /needs the goggles' dji_services channel/);
});

test("a version that never becomes healthy gives way to the one before", async () => {
  const { root, install } = await goggles();
  assert.equal((await install("0.1.0")).ok, true);
  // this UI crashes with the new version's library only
  const ui = join(root, "system/bin/dji_glasses"), good = readFileSync(ui, "utf8");
  writeFileSync(ui, good.replace('R="$TG_ROOT"\n', () => 'R="$TG_ROOT"\nif grep -q 0.2.0 "$R/vendor/tg_demo.so"; then echo "init $R/vendor/tg_demo.so" > "$R/data/tinkerglass/run/breadcrumb"; kill -SEGV $$; fi\n'));
  const res = await install("0.2.0", true);
  assert.deepEqual([res.ok, res.rolledBack, res.suspect, res.rollbackError], [false, true, "demo", undefined]);
  assert.deepEqual([res.status?.version, res.status?.session.running, res.status?.armed], ["0.1.0", true, false]);
});

test("a test build with the shell launcher: its mods are read, an install ends it and forgets its state", async () => {
  const { g, root, install, logs } = await goggles(), old = join(root, "data/local/tmp/tg");
  mkdirSync(join(old, "launch.lock"), { recursive: true });
  writeFileSync(join(old, "BOOT"), "");
  mkdirSync(join(root, "data/tinkerglass/current"), { recursive: true });
  writeFileSync(join(root, "data/tinkerglass/current/flat.index"), ["tinkerglass-flat 1", "version 0.0.9", "id 12345678", "layout vendor_flat", "data /data/tinkerglass/current",
    "boot_so /vendor/tg_bootstrap.so", "boot_script /vendor/tg_boot.sh", "boot_rc /vendor/tg_boot.rc", `file vendor /vendor/tg_loader.so 0644 ${"a".repeat(64)} 6`, `file vendor /vendor/tg_boot.rc 0644 ${"a".repeat(64)} 6`,
    "preload /vendor/tg_loader.so lib/loader.so", "mod core.menu 1.0.0 core", "mod demo 1.0.0 mod", "dir menu", "dir demo", ""].join("\n"));
  const before = await g.status();
  assert.deepEqual([before?.version, before?.armed, before?.mods?.map((m) => m.id)], ["0.0.9", false, ["core.menu", "demo"]]);
  writeFileSync(join(root, "bin/sleep"), `#!/bin/sh\n[ ! -e ${old}/stop ] || rm -rf ${old}/launch.lock\nexec /bin/sleep 0.05\n`, { mode: 0o755 });
  const res = await install("0.1.0");
  assert.deepEqual([res.ok, res.status?.armed], [true, true], "start at power-on was on in it");
  assert.ok(logs.includes("ending the launcher of an older test build…"));
  assert.equal(existsSync(old), false);
});
