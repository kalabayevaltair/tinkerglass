// The Goggles N3's install, through its backend: what it writes, the /cache boot trigger, a
// return to the previous version, an install cut short anywhere, and the uninstall.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { backendOf } from "../src/backend.ts";
import { parseFlatIndex } from "../src/flat.ts";
import { BootMode, ModKind, SessionMode, type TgdStatus as LinkStatus } from "../src/gen/tinkerglass-control.ts";
import type { LinkGoggles } from "../src/goggles.ts";
import { fromLink } from "../src/tgd.ts";
import { watchTiming } from "../src/session.ts";
import { validateManifest, type Manifest } from "../src/mod/manifest.ts";

const enc = (s: string) => new TextEncoder().encode(s);
interface Entry { data: Uint8Array; mode: string }

async function fixture(version = "0.1.0") {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    const bytes = enc(`${data} ${version}`);
    files.set(path, bytes);
    return { path, sha256: await sha256Hex(bytes), size: bytes.length, mode, label } satisfies FileEntry;
  };
  const core = (id: string): Manifest => validateManifest({ schema: 2, id, name: id, version: "1.0.0", summary: "core", build: { preload: { src: ["x.c"] } } });
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: { files: [await entry("bin/tgd", "tgd", "exec", "0755"), await entry("lib/loader.so", "loader", "lib"),
      await entry("lib/bootstrap.so", "bootstrap", "lib"),
      await entry("boot.rc", "service tinkerglass_boot\n", "file")] },
    mods: [
      { manifest: core("core.menu"), files: [await entry("core/menu.so", "menu", "lib")] },
      { manifest: core("core.display"), files: [await entry("core/display.so", "display", "lib")] },
      {
        manifest: validateManifest({
          schema: 2, id: "analog", name: "Analog", version: "0.6.0", summary: "s", default: true,
          requires: ["core.display"], build: { preload: { src: ["hook.c"] } },
        }),
        files: [await entry("mods/analog/analog.so", "analog", "lib")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "local");
}

const SOCKET = "/data/tinkerglass/run/display/ui-sound.sock";   // the UI made it: the ADB shell may not remove it
const STATE = "/data/tinkerglass/state", CURRENT = "/data/tinkerglass/current", STOCK = "/vendor/lib64/libstock.so";
const ANSWER = "/data/tinkerglass/run/host.out", TRIGGER = "/cache/trigger";
watchTiming.pollMs = 1;

/** An N3 as files. `cutAfter`: the cable is pulled after that many changes to the files; `starts`:
 *  whether tgd brings the installed version up healthy. tgd is a stand-in here (the real one:
 *  flat-tgd.test.ts). */
function fakeDevice(opts: { starts?: (version: string) => boolean } = {}) {
  const files = new Map<string, Entry>([[STOCK, { data: enc("stock-lib"), mode: "0644" }]]);
  const commands: string[] = [];
  let rw = false, changes = 0;
  const state = { cutAfter: Infinity, running: false, fails: new Set<string>(), noRun: false };
  const change = (fn: () => void) => { if (changes++ >= state.cutAfter) throw new Error("the cable was pulled"); fn(); };
  const text = (path: string) => { const e = files.get(path); return e ? new TextDecoder().decode(e.data) : null; };
  const put = (path: string, data: Uint8Array | string, mode = "0644") => { files.set(path, { data: typeof data === "string" ? enc(data) : new Uint8Array(data), mode }); };
  const putFile = (path: string, data: string) => put(path, data);
  const tgdStatus = () => {
    if (changes > state.cutAfter) throw new Error("the cable was pulled");
    const index = parseFlatIndex(text(`${CURRENT}/flat.index`) ?? ""), has = (name: string) => files.has(`${STATE}/${name}`);
    return { tgd: "test", installed: !!index, version: index?.version, dir: CURRENT, mods: (index?.mods ?? []).map((m) => ({ ...m, kind: m.kind === "core" ? ModKind.CORE : ModKind.MOD })), otherVersions: [],
      armed: has("armed"), disabled: has("disabled"), attempts: 0, attemptsMax: 2, build: { current: "build-1", installed: text(`${STATE}/build`)?.trim() },
      lastCrash: text(`${STATE}/last_crash`)?.trim(), stockUi: state.running ? "stopped" : "running", vendorRo: !rw,
      session: { running: state.running, info: state.running ? { mode: SessionMode.START, tgdPid: 41, uiPid: 42, startedMs: 1, healthy: true, dir: CURRENT, tgdVersion: "test" } : undefined } } as unknown as LinkStatus;
  };
  const status = () => { const s = fromLink(tgdStatus()); return s.installed ? s : null; };
  const quoted = (s: string) => [...s.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const dev: Device & { files: Map<string, Entry>; commands: string[] } = {
    label: "fake-n3", files, commands,
    async sh(cmd: string): Promise<ShellResult> {
      if (changes > state.cutAfter) throw new Error("the cable was pulled");
      commands.push(cmd);
      const ok = (out = "", code = 0) => ({ out, code });
      if (cmd === "mount -o remount,rw /vendor") { rw = true; return ok(); }
      if (cmd === "mount -o remount,ro /vendor") { rw = false; return ok(); }
      if (cmd === "mount") return ok(`/dev/block/x /vendor ext4 ${rw ? "rw" : "ro"},seclabel 0 0\n`);
      if (cmd === "ls -a /vendor") return ok([...files.keys()].filter((f) => /^\/vendor\/[^/]+$/.test(f)).map((f) => f.slice(8)).concat(".", "..", "lib64", "tg").join("\n"));
      if (cmd === "test -d /data/local/tmp/tg") return ok("", 1);
      if (cmd === "test -d '/data/tinkerglass/run'") return ok("", state.noRun ? 1 : 0);
      let m = /^find '([^']+)' -type f$/.exec(cmd);
      if (m) return ok([...files.keys()].filter((f) => f.startsWith(`${m![1]}/`)).join("\n"));
      if ((m = /^test ! -e '([^']+)'$/.exec(cmd))) return ok("", files.has(m[1]) ? 1 : 0);
      if ((m = /^cat '([^']+)' 2>(?:\/dev\/null|&1)$/.exec(cmd))) {
        const t = text(m[1]);
        return ok(t ?? (cmd.endsWith("2>&1") ? "cat: No such file or directory\n" : ""), t === null ? 1 : 0);
      }
      if ((m = /^stat -c '%a %n' (.*) 2>\/dev\/null$/.exec(cmd)))
        return ok(quoted(m[1]).filter((f) => files.has(f)).map((f) => `${files.get(f)!.mode.replace(/^0/, "")} ${f}`).join("\n"));
      if (/^rm -rf '/.test(cmd) && files.has(SOCKET) && SOCKET.startsWith(`${quoted(cmd)[0]}/`)) return ok("Permission denied", 1);
      if (/^rm -rf '/.test(cmd)) { change(() => { for (const f of [...files.keys()]) if (f.startsWith(`${quoted(cmd)[0]}/`)) files.delete(f); }); return ok(); }
      if (/^rm -f '/.test(cmd)) { change(() => { for (const f of quoted(cmd)) files.delete(f); }); return ok(); }
      if ((m = /^sync && mv -f '([^']+)' '([^']+)' && sync$/.exec(cmd))) { change(() => { files.set(m![2], files.get(m![1])!); files.delete(m![1]); }); return ok(); }
      if ((m = /^chmod (\d+) '([^']+)'$/.exec(cmd))) { files.get(m[2])!.mode = m[1].padStart(4, "0"); return ok(); }
      if ((m = /^umask 022; echo "\$\(getprop .*\)" > '([^']+)'$/.exec(cmd))) { change(() => put(m![1], "build-1\n")); return ok(); }
      return ok();
    },
    async push(path, data) { change(() => put(path, data)); },
    async pull(path) {
      if (changes > state.cutAfter) throw new Error("the cable was pulled");
      const e = files.get(path);
      if (!e) throw new Error(`no file ${path}`);
      return new Uint8Array(e.data);
    },
  };
  const svc = async (cmd: string) => {
    const tgd = /^\(\/vendor\/tg_tgd (start --detach|arm|disarm|safe off); .*> (\S+)\.\$\$ .*; mv -f \S+ (\S+)$/.exec(cmd);
    if (tgd) {
      const answer = tgd[3];
      if (state.noRun && answer.startsWith("/data/tinkerglass/run/")) return;   // sh: cannot create: tgd does not run
      const put = (path: string, data: string) => putFile(path === ANSWER ? answer : path, data);
      if (!files.has("/vendor/tg_tgd")) return;
      const version = parseFlatIndex(text(`${CURRENT}/flat.index`) ?? "")?.version;
      put(ANSWER, "ok\n0\n");
      if (state.fails.has(tgd[1])) { put(ANSWER, `${tgd[1]}: cannot write the trigger\n1\n`); return; }
      if (tgd[1] === "arm") { put(`${STATE}/armed`, ""); put(TRIGGER, ""); }
      else if (tgd[1] === "safe off") files.delete(`${STATE}/disabled`);
      else if (tgd[1] === "disarm") { files.delete(`${STATE}/armed`); files.delete(TRIGGER); }
      else if (!version) put(ANSWER, "index: cannot open index\n1\n");
      else if (opts.starts?.(version) === false) put(`${STATE}/last_crash`, "2026-12-18T20:00:00Z dji_glasses exited with 1; suspect=analog; sig=11\n");
      else { state.running = true; put(SOCKET, ""); }
      return;
    }
    const rm = /^rm -f '([^']+)' && sync$/.exec(cmd);
    if (rm) { change(() => files.delete(rm[1])); return; }
    if (cmd === "rm -rf '/data/tinkerglass/run'") { change(() => { for (const f of [...files.keys()]) if (f.startsWith("/data/tinkerglass/run/")) files.delete(f); }); return; }
    const m = /^cp '([^']+)' '([^']+)' && sync && mv '([^']+)' '([^']+)' && chmod (\d+) '([^']+)' && sync && rm -f '([^']+)'$/.exec(cmd);
    if (!m) throw new Error(`unexpected service command: ${cmd}`);
    const src = files.get(m[1]);
    if (!src) throw new Error(`service cannot read stage ${m[1]}`);
    change(() => files.set(m[4], { data: src.data, mode: m[5] }));
  };
  const channel = { opened: 0, closed: 0 };
  const service = async () => { channel.opened++; return { run: svc, close: async () => { channel.closed++; } }; };
  // the host's server on them: what it answers itself, and the root shell (`dev`) over its link
  const g = { via: "adb", status: async () => status(), log: async () => "", device: () => dev, link: {
    lost: null,
    async status() { return { nowMs: 2000, tgdStatus: tgdStatus() }; },
    async readFile() { return { exists: false }; },
    async stop() { state.running = false; return { code: 0, message: "stopped", ending: false }; },
    async setBoot(mode: BootMode) { assert.equal(mode, BootMode.NEVER, "the rest writes /cache: not from here"); state.running = false; put(`${STATE}/disabled`, ""); return { message: "never" }; },
    async journal() {},
  } } as unknown as LinkGoggles;
  return { g, dev, svc, service, channel, put, state, changes: () => changes,
    /** /vendor and the programs under /data, without the settings */
    programs: () => new Map([...files].filter(([f]) => f.startsWith("/vendor/") || f.startsWith(`${CURRENT}/`)).map(([f, e]) => [f, `${e.mode} ${new TextDecoder().decode(e.data)}`])) };
}

const FW = firmwareInfo("01.00.0900", "zv300"), N3 = backendOf(FW);
const quiet = { log: () => {}, healthTimeoutMs: 300 };
type Fake = ReturnType<typeof fakeDevice>;
function goggles(opts?: Parameters<typeof fakeDevice>[0]): Fake {
  const g = fakeDevice(opts);
  g.dev.firmware = FW;
  return g;
}
const install = async (g: Fake, version: string, mods: string[], bootStart = false, more: object = {}) =>
  N3.install(g.g, await fixture(version), { mods, bootStart }, { ...quiet, firmware: FW, target: "vendor", service: g.service, ...more });
const vendor = (g: Fake) => [...g.dev.files.keys()].filter((f) => f.startsWith("/vendor/")).sort();

test("an install writes the programs and boot files to /vendor and the rest to /data, and leaves DJI's library alone", async () => {
  const g = goggles(), steps: string[] = [];
  const res = await install(g, "0.1.0", ["analog"], false, { step: (s: string) => steps.push(s) });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(steps, ["check", "prepare", "upload", "start", "health", "finish"]);
  assert.deepEqual(vendor(g), [STOCK, "/vendor/tg_analog.so", "/vendor/tg_boot.rc", "/vendor/tg_bootstrap.so",
    "/vendor/tg_core_display.so", "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd"]);
  assert.equal(g.dev.files.get("/vendor/tg_loader.so")!.mode, "0644");
  assert.equal(g.dev.files.get("/vendor/tg_tgd")!.mode, "0755");
  assert.equal(g.dev.files.get("/vendor/tg_bootstrap.so")!.mode, "0644");
  assert.equal(g.dev.files.get("/vendor/tg_boot.rc")!.mode, "0644");
  assert.equal(new TextDecoder().decode(g.dev.files.get(STOCK)!.data), "stock-lib");
  assert.deepEqual([res.status?.version, res.status?.session.running, res.status?.armed], ["0.1.0", true, false]);
  assert.ok(g.dev.commands.some((c) => c.includes("/data/tinkerglass/run") && c.includes("/data/tinkerglass/config")));
  assert.equal(g.dev.commands.filter((c) => /^mount -o/.test(c)).at(-1), "mount -o remount,ro /vendor");
  assert.deepEqual(g.channel, { opened: 1, closed: 1 });
});

test("start at power-on survives an update, and stays off when it was turned off", async () => {
  const g = goggles(), boot = { log: () => {}, service: g.service };
  await install(g, "0.1.0", []);
  await N3.setBootMode(g.g, "on", boot);
  const armed = async () => { const s = await g.g.status(); return [s?.version, s?.armed, g.dev.files.has(TRIGGER)]; };
  assert.deepEqual(await armed(), ["0.1.0", true, true]);
  assert.equal((await install(g, "0.2.0", [], true)).ok, true);
  assert.deepEqual(await armed(), ["0.2.0", true, true]);
  await N3.setBootMode(g.g, "off", boot);
  assert.equal((await install(g, "0.3.0", [], true, { bootStartWanted: () => false })).ok, true);
  assert.deepEqual(await armed(), ["0.3.0", false, false]);
});

test("a boot setting that fails after the install is reported, not thrown, and a wrong one is not called a success", async () => {
  const g = goggles(), logs: string[] = [], log = (s: string) => logs.push(s);
  g.state.fails.add("arm");
  let res = await install(g, "0.1.0", [], true, { log });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.status?.armed, false);
  assert.ok(logs.some((l) => /start at power-on stays off: arm: cannot write the trigger/.test(l)), logs.join("\n"));

  g.state.fails.clear();
  assert.equal((await install(g, "0.2.0", [], true)).ok, true);
  g.state.fails.add("arm").add("disarm");
  res = await install(g, "0.3.0", [], true, { log });
  assert.deepEqual([res.ok, res.rolledBack, res.status?.version, res.status?.session.running], [false, false, "0.3.0", true]);
  assert.match(res.error ?? "", /started healthy, but requested boot setting not confirmed \(boot start armed\)/);
});

test("an update removes what dropped mods and cut-off pushes left, only ours, and skips unchanged files", async () => {
  const g = goggles();
  await install(g, "0.1.0", ["analog"]);
  g.put("/vendor/tg_themes.so", "of an even earlier install");
  g.put("/vendor/.tg_0a1b2c3d", "half a push");
  g.put("/vendor/tgx_not_ours", "DJI's or the user's");
  g.put(`${CURRENT}/mods/analog/old.jpg`, "stale");
  g.put("/data/tinkerglass/config/analog.conf", "bandwidth=1\n");
  const logs: string[] = [];
  const res = await install(g, "0.1.0", [], false, { log: (s: string) => logs.push(s) });
  assert.equal(res.ok, true);
  assert.deepEqual(vendor(g), [STOCK, "/vendor/tg_boot.rc", "/vendor/tg_bootstrap.so",
    "/vendor/tg_core_display.so", "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd", "/vendor/tgx_not_ours"]);
  assert.ok(!g.dev.files.has(`${CURRENT}/mods/analog/old.jpg`));
  assert.ok(g.dev.files.has("/data/tinkerglass/config/analog.conf"), "settings stay");
  assert.ok(!logs.some((l) => l.includes("dji_services: installing")), "the same programs are not written again");
});

test("a version that does not start is replaced by the previous one", async () => {
  const g = goggles({ starts: (version) => version !== "0.2.0" });
  await install(g, "0.1.0", ["analog"], true);
  const before = g.programs();
  const res = await install(g, "0.2.0", [], true);
  assert.deepEqual([res.ok, res.rolledBack, res.rollbackError], [false, true, undefined]);
  assert.match(res.error!, /^the new version did not start \(suspect: analog\): /);
  assert.equal(res.suspect, "analog");
  assert.deepEqual([res.status?.version, res.status?.session.running, res.status?.armed], ["0.1.0", true, true]);
  assert.deepEqual(g.programs(), before);
});

test("a first install that does not start leaves the stock UI and start at power-on off", async () => {
  const g = goggles({ starts: () => false });
  const res = await install(g, "0.1.0", [], true);
  assert.deepEqual([res.ok, res.rolledBack, res.status?.session.running, res.status?.armed, g.dev.files.has(TRIGGER)], [false, false, false, false, false]);
  assert.equal(new TextDecoder().decode(g.dev.files.get(STOCK)!.data), "stock-lib");
});

test("a cable pulled at any point of an update never leaves a mix that counts as installed", async () => {
  const probe = goggles();
  await install(probe, "0.1.0", ["analog"]);
  const first = probe.changes(), old = probe.programs();
  await install(probe, "0.2.0", []);
  const last = probe.changes(), now = probe.programs();
  assert.ok(last - first > 10);
  const complete = (g: Fake, version: Map<string, string>) => [...version].every(([f, data]) => f === STOCK || g.programs().get(f) === data);
  for (let cut = first; cut < last; cut++) {
    const g = goggles();
    await install(g, "0.1.0", ["analog"]);
    assert.equal(g.changes(), first);
    g.state.cutAfter = cut;
    await install(g, "0.2.0", []).catch(() => {});
    g.state.cutAfter = Infinity;                 // plugged in again, after a restart
    g.state.running = false;
    const status = await g.g.status();
    if (status) assert.ok(complete(g, status.version === "0.1.0" ? old : now), `cut at change ${cut - first}: ${status.version} counts as installed but is incomplete`);
    const again = await install(g, "0.2.0", []);
    assert.equal(again.ok, true, `installing again after a cut at change ${cut - first}`);
    assert.deepEqual(g.programs(), now, `cut at change ${cut - first}`);
  }
});

test("installing again after a cut leaves the boot files alone, and repairs a file that lost its mode", async () => {
  const g = goggles(), logs: string[] = [], log = (s: string) => logs.push(s);
  await install(g, "0.1.0", []);
  g.dev.files.delete(`${CURRENT}/flat.index`);                       // as a cut-off update leaves it
  g.dev.files.get("/vendor/tg_tgd")!.mode = "0644";
  const res = await install(g, "0.1.0", [], false, { log });
  assert.equal(res.ok, true);
  assert.deepEqual(logs.filter((l) => l.startsWith("dji_services: installing")), ["dji_services: installing /vendor/tg_tgd"]);
  assert.equal(g.dev.files.get("/vendor/tg_tgd")!.mode, "0755");
});

test("a damaged previous version is not returned to", async () => {
  const g = goggles({ starts: (version) => version !== "0.2.0" }), logs: string[] = [];
  await install(g, "0.1.0", ["analog"]);
  g.put("/vendor/tg_analog.so", "changed behind our back");
  const res = await install(g, "0.2.0", [], false, { log: (s: string) => logs.push(s) });
  assert.deepEqual([res.ok, res.rolledBack], [false, false]);
  assert.ok(logs.some((l) => /damaged .*tg_analog\.so is not the installed file/.test(l)), logs.join("\n"));
});

test("uninstall disarms the trigger first, removes all of ours, and keeps DJI's and settings unless purged", async () => {
  const g = goggles();
  await install(g, "0.1.0", ["analog"], true);
  g.put("/vendor/tg_themes.so", "left behind");
  g.put("/data/tinkerglass/config/analog.conf", "bandwidth=1\n");
  const order: string[] = [];
  const service = async () => ({ run: async (cmd: string) => { order.push(cmd); await g.svc(cmd); }, close: async () => {} });
  assert.deepEqual(await N3.uninstall(g.g, false, { log: () => {}, service }), { left: null, status: null });
  assert.deepEqual(vendor(g), [STOCK]);
  assert.equal(new TextDecoder().decode(g.dev.files.get(STOCK)!.data), "stock-lib");
  assert.ok(order.findIndex((c) => c.includes("tg_tgd disarm")) < order.findIndex((c) => c.includes("rm -f '/vendor")));
  assert.ok(!g.dev.files.has(TRIGGER), "the next boot does not load the boot rc");
  assert.equal(await g.g.status(), null, "nothing counts as installed");
  assert.ok(g.dev.files.has("/data/tinkerglass/config/analog.conf"));
  assert.ok(![...g.dev.files.keys()].some((f) => f.startsWith(STATE)));
  assert.equal((await install(g, "0.1.0", [])).ok, true, "and it can be installed again");

  const p = goggles();
  await install(p, "0.1.0", ["analog"]);
  p.put("/data/tinkerglass/config/analog.conf", "bandwidth=1\n");
  await N3.uninstall(p.g, true, { log: () => {}, service: p.service });
  assert.deepEqual([...p.dev.files.keys()].filter((f) => f.startsWith("/data/")), []);
});

test("uninstall removes the boot trigger also when our run folder is gone", async () => {
  const g = goggles(), logs: string[] = [];
  await install(g, "0.1.0", ["analog"], true);
  assert.ok(g.dev.files.has(TRIGGER));
  g.state.noRun = true;
  await N3.uninstall(g.g, false, { log: (s: string) => logs.push(s), service: g.service });
  assert.ok(!g.dev.files.has(TRIGGER), logs.join("\n"));
  assert.ok(!logs.some((l) => /warning: the boot trigger may stay/.test(l)), logs.join("\n"));
  assert.ok(g.dev.commands.some((c) => c.startsWith("cat '/data/local/tmp/tinkerglass-host.out'")));
  assert.ok(!g.dev.files.has("/data/local/tmp/tinkerglass-host.out"), "and its answer file is removed");
});

test("an install is refused before it changes anything: RAM, the kill switch, no service channel", async () => {
  const g = goggles(), before = g.changes();
  await assert.rejects(install(g, "0.1.0", [], false, { target: "ram" }), /RAM install is not supported/);
  await assert.rejects(install(g, "0.1.0", [], false, { service: undefined }), /installing needs the goggles' dji_services channel/);
  assert.equal(g.changes(), before);
  await install(g, "0.1.0", []);
  await N3.setBootMode(g.g, "never", {});
  const killed = g.changes();
  await assert.rejects(install(g, "0.2.0", []), /the kill switch is on/);
  assert.equal(g.changes(), killed);
});

test("an update refuses a previous vendor mode it cannot restore before stopping the UI", async () => {
  const g = goggles({ starts: (version) => version !== "0.2.0" });
  assert.ok((await install(g, "0.1.0", ["analog"])).ok);
  const index = `${CURRENT}/flat.index`, path = "/vendor/tg_analog.so";
  const saved = new TextDecoder().decode(g.dev.files.get(index)!.data);
  assert.ok(saved.includes(`file vendor ${path} 0644 `));
  g.put(index, saved.replace(`file vendor ${path} 0644 `, `file vendor ${path} 0750 `));
  g.dev.files.get(path)!.mode = "0750";
  const before = g.programs(), changes = g.changes();
  await assert.rejects(install(g, "0.2.0", ["analog"]), /cannot restore.*tg_analog\.so.*0750/);
  assert.equal(g.changes(), changes);
  assert.deepEqual(g.programs(), before);
  assert.equal(g.state.running, true);
});
