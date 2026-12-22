// Host tests for tgd as it is built for the flat layout (Goggles N3): the session and the boot
// gates are the ones of the other files here, so these cover what differs (TG_FLAT).
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-flat.test.ts)
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { device, firmwareInfo } from "../../../../host/core/src/contract.ts";
import { describeLeftovers, killAll, leftovers, reap, tmpDir } from "../../../../host/leftovers.ts";
import { linuxC } from "../../../../host/testing.ts";
import { buildHostTgd, fakeEnv, makeFakeRoot, MEM_B } from "./hostbuild.ts";
import { parseStatus } from "./tgd.fixture.ts";

const { test, before, after, afterEach } = linuxC;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("tgd-flat-"), TGD = join(TMP, "tgd"), FLAT = firmwareInfo(null, "zv300").flat!;
const CURRENT = FLAT.data_current, STATE = device.paths.state, RUN = device.paths.run;
const BLOCK = `${device.paths.cache_dir}/${device.files.cache_block}`;

before(() => buildHostTgd(REPO, TGD, "zv300"));
after(() => rmSync(TMP, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const running: { g: Goggles; c: ChildProcess }[] = [];
type Goggles = ReturnType<typeof goggles>;

afterEach(async () => {
  const all = running.splice(0);
  for (const { g } of all) g.tgd("stop");
  await Promise.all(all.map(async ({ c }) => { if (!await Promise.race([ended(c).then(() => true), sleep(5000).then(() => false)])) await killAll([c]); }));
  const left = all.flatMap(({ g }) => reap(g.dir));
  if (left.length) assert.fail(`left running by the test:\n  ${describeLeftovers(left)}`);
});

const ended = (c: ChildProcess) => new Promise<number | null>((res) => { if (c.exitCode !== null || c.signalCode !== null) res(c.exitCode); else c.once("exit", res); });

/** An N3 with an installed version, the stock UI running for a minute. */
function goggles(opts: { index?: (text: string) => string } = {}) {
  const dir = join(TMP, `g${goggles.n++}`);
  makeFakeRoot(dir);
  const env: NodeJS.ProcessEnv = { ...fakeEnv(dir), TG_TEST_STOCK_WAIT_MS: "600" };
  const put = (path: string, text: string, mode = 0o644) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text, { mode }); };
  const files: [string, string, string][] = [["vendor", "/vendor/tg_tgd", "0755"], ["data", `${CURRENT}/bin/tgd`, "0755"], ["vendor", "/vendor/tg_loader.so", "0644"],
    ["vendor", "/vendor/tg_bootstrap.so", "0644"], ["vendor", FLAT.boot_rc, "0644"], ["vendor", "/vendor/tg_core_display.so", "0644"], ["vendor", "/vendor/tg_demo.so", "0644"]];
  for (const [, path, mode] of files) put(path, path, Number.parseInt(mode, 8));
  const index = ["tinkerglass-flat 1", "version 0.1.0", "id 12345678", `sdk ${device.sdk}`, "layout vendor_flat", `data ${CURRENT}`, `boot_so ${FLAT.boot_so}`, `boot_rc ${FLAT.boot_rc}`,
    ...files.map(([kind, path, mode]) => `file ${kind} ${path} ${mode} ${createHash("sha256").update(path).digest("hex")} ${path.length}`),
    "preload /vendor/tg_loader.so lib/loader.so", "preload /vendor/tg_core_display.so core/display.so", "preload /vendor/tg_demo.so mods/demo/demo.so",
    "mod core.display 1.0.0 core", "mod demo 1.0.0 mod", "dir display", "dir demo"].join("\n") + "\n";
  put(`${CURRENT}/flat.index`, opts.index?.(index) ?? index);
  put(`${STATE}/build`, "10.00.67.17|test-build\n");
  put("/stock_age", "60000\n");
  const g = {
    dir, env, put,
    read: (path: string) => existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : "",
    has: (path: string) => existsSync(join(dir, path)),
    tgd(...args: string[]): { ok: boolean; line: string; [k: string]: any } {
      const p = spawnSync(TGD, args, { env, encoding: "utf8", timeout: 20000 });
      return { ok: p.status === 0, line: p.stdout.trim().split("\n").pop() ?? "", ...(args[0] === "status" ? parseStatus(p.stdout) : {}) };
    },
    session(mode: "boot" | "start"): ChildProcess {
      const c = spawn(TGD, [mode], { env, stdio: "ignore" });
      running.push({ g, c });
      return c;
    },
    log: () => g.read(`${device.paths.log}/${device.files.log}`),
    lastBoot: () => g.read(`${STATE}/last_boot`).trim().split(" ").slice(1).join(" "),
    stockTouched: () => /ctl\.stop dji_glasses/.test(g.read("/props/ctl.log")),
  };
  return g;
}
goggles.n = 0;

async function until(what: string, f: () => boolean, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (f()) return; await sleep(30); }
  assert.fail(`timed out: ${what}`);
}

test("a boot start runs the flat files in the stock UI's place, SELinux untouched, and a stop gives the UI back", async () => {
  const g = goggles();
  assert.equal(g.tgd("arm").ok, true);
  assert.match(g.read(BLOCK), new RegExp(`setprop ctl\\.loadrc ${FLAT.boot_rc};`));
  rmSync(join(g.dir, BLOCK));                                    // the stock reader consumed it
  const c = g.session("boot");
  await until("healthy", () => g.lastBoot() === "ok");
  const v = (path: string) => join(g.dir, path);
  assert.match(g.read("/ui.log"), new RegExp(` preload=${v("/vendor/tg_loader.so")}:${v("/vendor/tg_core_display.so")}:${v("/vendor/tg_demo.so")} expect=2 current=${CURRENT}\n`));
  const s = g.tgd("status");
  assert.deepEqual([s.installed, s.version, s.dir, s.stock_ui, s.armed, s.boot_trigger, s.attempts, s.ram, s.usb], [true, "0.1.0", CURRENT, "stopped", true, true, "0 of 2", false, "off at boot start, not active now"]);
  assert.deepEqual(s.mods, ["core.display 1.0.0 (core)", "demo 1.0.0"]);
  assert.equal(g.lastBoot(), "ok");
  const mem = readFileSync(join(g.dir, "dev/mem"));
  assert.equal(mem.readUInt32LE(MEM_B), 0x01000100, "still enforcing");
  assert.equal(g.tgd("stop").ok, true);
  await ended(c);
  assert.deepEqual([g.tgd("status").stock_ui, g.tgd("status").session.running], ["running", false]);
});

test("the gates: off, the kill switch, BACK, another firmware, used-up attempts, a charger boot leave the stock UI alone", async () => {
  const cases: [string, (g: Goggles) => void, string | RegExp, boolean][] = [
    ["off", (g) => g.tgd("disarm"), "", false],
    ["kill switch", (g) => g.tgd("safe", "on"), "", false],
    ["BACK", (g) => { g.env.TG_TEST_KEY_HELD = String(device.keys.BACK.code); }, "bypassed: BACK at power-on", true],
    ["firmware", (g) => g.put("/props/ro.build.display.id", "another"), /^skipped: firmware build changed/, false],
    ["attempts", (g) => g.put(`${STATE}/attempts`, "2\n"), /^paused/, false],
    ["charger", (g) => g.put(device.paths.bootmode, "1\n"), /^skipped: bootmode 1/, true],
  ];
  await Promise.all(cases.map(async ([name, arrange, lastBoot, next]) => {
    const g = goggles();
    g.tgd("arm");
    arrange(g);
    assert.equal(await ended(g.session("boot")), 0, name);
    assert.deepEqual([g.read("/ui.log"), g.stockTouched()], ["", false], name);
    if (typeof lastBoot === "string") assert.equal(g.lastBoot(), lastBoot, name); else assert.match(g.lastBoot(), lastBoot, name);
    assert.equal(g.has(BLOCK), next, `${name}: the trigger for the next boot`);
  }));
});

test("the boot trigger can come before the stock UI: tgd waits for it, and gives up without counting the start", async () => {
  const g = goggles();
  g.tgd("arm");
  rmSync(join(g.dir, "stock_age"));
  g.env.TG_TEST_STOCK_WAIT_MS = "5000";
  const c = g.session("boot");
  await until("the start", () => /starting dji_glasses/.test(g.log()));
  await sleep(300);
  assert.equal(g.stockTouched(), false);
  g.put("/stock_age", "1000\n");
  await until("the UI", () => g.read("/ui.log") !== "");
  g.tgd("stop");
  await ended(c);

  const none = goggles();
  none.tgd("arm");
  rmSync(join(none.dir, "stock_age"));
  assert.equal(await ended(none.session("boot")), 0);
  assert.deepEqual([none.read("/ui.log"), none.stockTouched(), none.lastBoot(), none.read(`${STATE}/attempts`).trim()], ["", false, "skipped: the stock UI did not start", "0"]);
});

test("an install that was cut off has no index: not installed, and nothing starts", async () => {
  const g = goggles();
  g.tgd("arm");
  rmSync(join(g.dir, `${CURRENT}/flat.index`));
  const s = g.tgd("status");
  assert.deepEqual([s.installed, s.index_error, s.dir], [false, undefined, null]);
  assert.equal(await ended(g.session("boot")), 0);
  assert.deepEqual([g.read("/ui.log"), g.stockTouched()], ["", false]);
  assert.match(g.tgd("start").line, /cannot open index/);
});

test("an index of another layout, SDK or with files elsewhere is refused", () => {
  const error = (edit: (text: string) => string) => goggles({ index: edit }).tgd("status").index_error;
  assert.match(error((t) => t.replace("tinkerglass-flat", "tinkerglass-index")), /not an index/);
  // readable, so that an update can keep its mods, but not started
  for (const [sdk, said] of [["", /index SDK , runtime SDK/], ["sdk 0.0.1\n", /index SDK 0\.0\.1/]] as const) {
    const g = goggles({ index: (t) => t.replace(`sdk ${device.sdk}\n`, sdk) });
    assert.equal(g.tgd("status").installed, true);
    assert.match(g.tgd("start").line, said);
  }
  for (const path of ["/system/lib64/x.so", "vendor/tg_demo.so", "/vendor/lib64/x.so", `${CURRENT}/../x`])
    assert.match(error((t) => t.replace("file vendor /vendor/tg_demo.so", `file vendor ${path}`)), /bad path/, path);
  assert.match(error((t) => t.replace("preload /vendor/tg_loader.so lib/loader.so\n", "")), /first preload must be the loader/);
  assert.match(error((t) => t.replace(/^file vendor \/vendor\/tg_demo\.so .*\n/m, "")), /not in files/);
});

test("a crash names the mod of a flat library; boot start pauses after the limit", async () => {
  for (const [lib, who] of [["/vendor/tg_demo.so", "demo"], ["/vendor/tg_core_display.so", "core.display"], ["/vendor/tg_loader.so", "loader"], ["/system/lib64/libc.so", "unknown"]]) {
    const g = goggles();
    g.put("/ui.mode", "crash");
    g.tgd("arm");
    g.put("/system/bin/dji_glasses", `#!/bin/sh\necho "sig=11 pc=0x1 addr=0x0 lib=${lib}" > "$TG_ROOT${RUN}/crash"\nkill -SEGV $$\n`, 0o755);
    await ended(g.session("boot"));
    const s = g.tgd("status");
    assert.match(s.last_crash, new RegExp(`suspect=${who.replace(".", "\\.")};`));
    assert.deepEqual([s.stock_ui, s.attempts, s.session.running], ["running", "1 of 2", false]);
    if (who !== "demo") continue;
    await ended(g.session("boot"));
    assert.equal(g.lastBoot(), "failed: boot start paused until `tg arm`");
    assert.equal(g.has(BLOCK), false);
  }
});

test("the settings app's requests: a reload keeps the session, a reboot goes through it", async () => {
  const g = goggles();
  const c = g.session("start");
  const starts = () => g.read("/ui.log").split("\n").filter((l) => l.startsWith("start")).length;
  await until("the UI", () => starts() === 1);
  g.put(`${RUN}/${device.files.reload_req}`, "host\n");
  await until("a fresh UI", () => starts() === 2);
  assert.equal((g.read("/props/ctl.log").match(/ctl\./g) ?? []).length, 1, "no stock UI in between");
  assert.equal(g.tgd("power", "reboot").ok, true);
  assert.equal(await ended(c), 0);
  assert.match(g.log(), /rebooting the goggles/);
  process.kill(Number([...g.read("/ui.log").matchAll(/^start pid=(\d+)/gm)].at(-1)![1]), "SIGKILL");   // the reboot takes the UI along
  await until("the UI gone", () => leftovers(g.dir).length === 0);
});

test("what the hosts do on this layout is not in this tgd", () => {
  const g = goggles();
  for (const args of [["commit", "/data/tinkerglass/stage"], ["uninstall"], ["rollback"], ["leave-ram"], ["usb", "on"]])
    assert.equal(spawnSync(TGD, args, { env: g.env }).status, 2, args[0]);
});
