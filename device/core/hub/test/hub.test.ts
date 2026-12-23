// Host tests for the hub (core.hub) and its IMU provider: the hub built for the host (-DTG_HOST:
// paths under $TG_ROOT, a fake MCU whose state is the file $TG_ROOT/mcu and whose commands are
// lines in $TG_ROOT/mcu.log), clients built on the SDK helper (device/sdk/tg_hub.h).
// Run: pnpm test (or tsx --test device/core/hub/test/hub.test.ts)
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { fileURLToPath } from "node:url";
import { buildHostTgd, buildHostHub, fakeEnv, makeFakeRoot } from "../../../runtime/tgd/test/hostbuild.ts";
import { killAll, tmpDir } from "../../../../host/leftovers.ts";

const { after, before, describe, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BIN = tmpDir("hub-bin-");
const HUB = join(BIN, "tinkerglass_hub");
const CLIENT = join(BIN, "client");
const TGD = join(BIN, "tgd");
const procs: ChildProcess[] = [];

before(() => {
  buildHostHub(REPO, HUB);
  buildHostTgd(REPO, TGD);
  execFileSync("cc", ["-O1", "-g", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-I", join(REPO, "device/sdk"),
    "-o", CLIENT, join(REPO, "device/core/hub/test/client.c"), "-lm"], { stdio: "inherit" });
});
after(async () => {
  await killAll(procs);
  rmSync(BIN, { recursive: true, force: true });
});

interface Root { dir: string; env: NodeJS.ProcessEnv }

function makeRoot(env: NodeJS.ProcessEnv = {}): Root {
  const dir = tmpDir("hub-");
  for (const d of ["run/hub", "log"]) mkdirSync(join(dir, "data/tinkerglass", d), { recursive: true });
  mkdirSync(join(dir, "vendor"), { recursive: true });
  const run = join(dir, "data/tinkerglass/run");
  const sock = join(run, "hub/hub.sock");
  const bytes = Buffer.byteLength(sock);
  assert.ok(bytes < 108, `socket path too long for sun_path (${bytes} bytes): ${sock}`);
  return { dir, env: { ...process.env, TG_ROOT: dir, TG_RUN_ROOT: run, ...env } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 6000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}
const read = (r: Root, p: string) => (existsSync(join(r.dir, p)) ? readFileSync(join(r.dir, p), "utf8") : "");
const mcu = (r: Root) => read(r, "mcu").trim();                       // "on" | "off" | ""
const mcuLog = (r: Root) => read(r, "mcu.log").split("\n").filter(Boolean);
const starts = (r: Root) => mcuLog(r).filter((l) => l.startsWith("start")).length;
const stops = (r: Root) => mcuLog(r).filter((l) => l.startsWith("stop")).length;
const marker = (r: Root) => existsSync(join(r.dir, "data/tinkerglass/run/hub/imu_on"));
const usbMarker = (r: Root) => existsSync(join(r.dir, "data/tinkerglass/run/hub/usb_host"));
const usbRole = (r: Root) => read(r, "usb/otg_state_str").trim() || "peripheral";
const usbLog = (r: Root) => read(r, "usb.log").split("\n").filter(Boolean);
function setUsb(r: Root, files: Record<string, string>) {
  mkdirSync(join(r.dir, "usb"), { recursive: true });
  for (const [k, v] of Object.entries(files)) writeFileSync(join(r.dir, "usb", k), `${v}\n`);
}
const log = (r: Root) => read(r, "data/tinkerglass/log/tinkerglass.log");
const exited = (c: ChildProcess) => new Promise<number | null>((res) => {
  if (c.exitCode !== null || c.signalCode !== null) res(c.exitCode); else c.on("exit", (code) => res(code));
});

async function startHub(r: Root): Promise<ChildProcess> {
  const h = spawn(HUB, [], { env: r.env, stdio: "ignore" });
  procs.push(h);
  await until(() => existsSync(join(r.dir, "data/tinkerglass/run/hub/hub.sock")), 4000, "hub socket");
  return h;
}

interface Client { p: ChildProcess; out: () => string }
function client(r: Root, ...args: string[]): Client {
  const p = spawn(CLIENT, args, { env: r.env, stdio: ["ignore", "pipe", "inherit"] });
  procs.push(p);
  let out = "";
  p.stdout!.on("data", (d) => { out += d; });
  return { p, out: () => out };
}
async function run(r: Root, ...args: string[]): Promise<string> {
  const c = client(r, ...args);
  await exited(c.p);
  return c.out();
}
/** samples counted by a `hold` client so far (it prints a line per 50) */
const held = (c: Client) => [...c.out().matchAll(/samples (\d+)/g)].reduce((s, m) => s + Number(m[1]), 0);

async function stopHub(h: ChildProcess) {
  h.kill("SIGTERM");
  await exited(h);
}

describe("hub: IMU provider", () => {
  test("a subscriber gets the stream at 100 Hz; the first subscriber starts it, the last unsubscribe stops it", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    assert.equal(mcu(r), "", "nothing sent without subscribers");
    const t0 = Date.now();
    const out = await run(r, "a", "sub", "100");
    const ms = Date.now() - t0;
    assert.match(out, /welcome pid=\d+ topics=6\n/);
    assert.match(out, /subscribe 0\n/);
    assert.match(out, /samples 100 first=\d+ last=\d+ gaps=0 events=0\n/);
    assert.match(out, /unsubscribe 0\n/);
    assert.ok(ms > 800 && ms < 4000, `100 samples in ${ms} ms`);
    await until(() => mcu(r) === "off", 3000, "MCU off");
    assert.equal(starts(r), 1);
    assert.equal(stops(r), 1);
    // the hub removes the marker after the MCU acknowledges the stop, a moment after "off"
    await until(() => !marker(r), 3000, "marker removed after the acknowledged stop");
    await stopHub(h);
    assert.equal(stops(r), 1, "nothing more to stop at exit");
  });

  test("fan-out: several clients share one stream; refcounted start and stop; a dead client counts as gone", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const a = client(r, "a", "hold"), b = client(r, "b", "hold");
    await until(() => held(a) >= 50 && held(b) >= 50, 6000, "both clients streaming");
    const c = await run(r, "c", "sub", "50");
    assert.match(c, /samples 50 first=\d+ last=\d+ gaps=0/);
    assert.equal(starts(r), 1, "one MCU start for three subscribers");
    assert.equal(mcu(r), "on");
    a.p.kill("SIGKILL");                                        // dies without unsubscribing
    await exited(a.p);
    const before = held(b);
    await until(() => held(b) >= before + 50, 3000, "b keeps receiving");
    assert.equal(mcu(r), "on", "b still subscribed");
    assert.equal(stops(r), 0);
    b.p.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off after the last client died");
    assert.deepEqual([starts(r), stops(r)], [1, 1]);
    assert.match(log(r), /client b \(pid \d+\) left/);
    await stopHub(h);
  });

  test("a slow client loses samples, nobody else does", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const fast = client(r, "fast", "hold");
    const slow = client(r, "slow", "slow", "1500", "100");    // reads nothing for 1.5 s, then past its backlog
    await sleep(200);
    const t0 = Date.now();
    const other = await run(r, "other", "sub", "100");
    assert.match(other, /samples 100 .*gaps=0/, "a fast reader misses nothing while another one stalls");
    assert.ok(Date.now() - t0 < 2500, "and is not slowed down");
    await exited(slow.p);
    const m = slow.out().match(/samples (\d+) first=\d+ last=\d+ gaps=(\d+)/);
    assert.ok(m, slow.out());
    assert.equal(Number(m[1]), 100);
    assert.ok(Number(m[2]) > 50, `the slow client missed samples (gaps=${m[2]})`);
    assert.match(fast.out(), /gaps=0/);
    assert.doesNotMatch(fast.out(), /gaps=[1-9]/);
    fast.p.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off");
    assert.match(log(r), /client slow \(pid \d+\) left after [\d.]+ s: \d+ samples, [1-9]\d* dropped/);
    await stopHub(h);
  });

  test("the hub is killed: its helper sends the stop", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    h.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off after the hub died");
    assert.equal(stops(r), 1);
    const helper = mcuLog(r)[0].split(" ")[1];
    assert.equal(mcuLog(r)[1], `stop ${helper}`, "the helper itself (parent-death signal)");
    await until(() => !marker(r), 3000, "marker removed");
    assert.equal(await exited(a.p), 1, "the client saw the hub go");
    assert.match(a.out(), /closed/);
  });

  test("the helper dies: the hub sends the stop, tells the subscribers and starts it again", async () => {
    const r = makeRoot({ TG_TEST_IMU: "crash-once" });
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => starts(r) === 2, 8000, "second start");
    const l = mcuLog(r);
    assert.equal(l[0].split(" ")[0], "start");
    assert.equal(l[1].split(" ")[0], "stop", "stop before the new start");
    assert.notEqual(l[1].split(" ")[1], l[0].split(" ")[1], "sent by the stopper, not the dead helper");
    await until(() => mcu(r) === "on", 3000, "MCU on after the restart");   // the state file follows the start line
    await until(() => /event -6/.test(a.out()), 3000, "TG_HUB_E_FAILED event");
    const n = held(a);
    await until(() => held(a) >= n + 50, 4000, "streaming again");
    a.p.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off");
    assert.match(log(r), /helper killed by signal 11/);
    await stopHub(h);
  });

  test("hub and helper die together: the marker makes the next hub send the stop", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    const helper = Number(mcuLog(r)[0].split(" ")[1]);
    process.kill(helper, "SIGSTOP");                            // it can't react to its parent's death
    h.kill("SIGKILL");
    await exited(h);
    process.kill(helper, "SIGKILL");
    await sleep(100);
    assert.equal(mcu(r), "on", "the stream outlives both");
    assert.ok(marker(r));
    const h2 = await startHub(r);
    await until(() => mcu(r) === "off", 4000, "stopper of the new hub");
    await until(() => !marker(r), 3000, "marker removed");
    assert.match(log(r), /an earlier helper may have left the MCU stream on/);
    await stopHub(h2);
  });

  test("the helper hangs in its stop: the hub kills it at exit and runs the stopper", async () => {
    const r = makeRoot({ TG_TEST_IMU: "hang" });
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    const t0 = Date.now();
    await stopHub(h);
    const ms = Date.now() - t0;
    assert.equal(mcu(r), "off");
    assert.ok(ms >= 1400 && ms < 5000, `stopped in ${ms} ms`);
    assert.match(log(r), /helper did not stop in 1500 ms, killing it/);
    assert.match(log(r), /stopper done/);
  });

  test("test:3 unavailable: nothing is started, subscribers hear why, the hub retries", async () => {
    const r = makeRoot({ TG_TEST_IMU: "unavailable" });
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => /event -5/.test(a.out()), 3000, "TG_HUB_E_UNAVAILABLE event");
    assert.deepEqual(mcuLog(r), [], "neither start nor stop");
    a.p.kill("SIGKILL");
    await stopHub(h);
    assert.deepEqual(mcuLog(r), []);
  });

  test("packets that are not a unit quaternion are dropped by the helper", async () => {
    const r = makeRoot({ TG_TEST_IMU: "bad" });
    const h = await startHub(r);
    const out = await run(r, "a", "sub", "30");
    assert.match(out, /samples 30 .*gaps=0/, "the client exits with an error on a bad sample");
    await stopHub(h);
  });
});

describe("hub: protocol", () => {
  test("another protocol version is refused cleanly, others keep working", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const out = await run(r, "future", "version", "2");
    assert.match(out, /reply type=0x81 status=-1 version=1 seq=7\nthen closed\n/);
    assert.match(log(r), /speaks hub protocol 2, this hub 1: refused/);
    assert.match(await run(r, "a", "sub", "10"), /samples 10 /);
    await stopHub(h);
  });

  test("garbage and unknown topics are refused", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    assert.match(await run(r, "x", "garbage"), /reply status=-2\nthen closed\n/);
    assert.match(await run(r, "x", "topic", "5"), /subscribe -3\n/);
    assert.equal(mcu(r), "");
    await stopHub(h);
  });

  test("no hub: clients get TG_HUB_E_NOHUB", async () => {
    const r = makeRoot();
    assert.match(await run(r, "a", "sub", "1"), /^open -7 no hub running/);
  });

  test("at most hub_clients_max clients", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const max = 16;
    const cs = Array.from({ length: max }, (_, i) => client(r, `c${i}`, "topic", "5"));
    // `topic` clients exit at once; hold the slots with clients that stay
    for (const c of cs) await exited(c.p);
    const holds = Array.from({ length: max }, (_, i) => client(r, `h${i}`, "hold"));
    await until(() => holds.every((c) => /subscribe 0/.test(c.out())), 6000, "all subscribed");
    assert.match(await run(r, "extra", "sub", "1"), /^open -4 too many hub clients/);
    for (const c of holds) c.p.kill("SIGKILL");
    await until(() => mcu(r) === "off", 3000, "MCU off");
    assert.deepEqual([starts(r), stops(r)], [1, 1]);
    await stopHub(h);
  });

  test("only one hub at a time", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const p = spawnSync(HUB, [], { env: r.env, timeout: 5000 });
    assert.equal(p.status, 1);
    assert.match(log(r), /another hub is running/);
    await stopHub(h);
  });
});

describe("hub: -Z (recovery stopper)", () => {
  test("leaves a running hub's stream alone unless forced; sends the stop when no hub runs", async () => {
    const r = makeRoot();
    const h = await startHub(r);
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    let p = spawnSync(HUB, ["-Z"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0);
    assert.match(p.stderr, /MCU attitude stream belongs to the running hub \(pid \d+\)/);
    assert.equal(mcu(r), "on");
    p = spawnSync(HUB, ["-Z", "-f"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0);
    assert.match(p.stderr, /MCU attitude stop -> imu:2: acknowledged/);
    assert.equal(mcu(r), "off");
    a.p.kill("SIGKILL");
    await stopHub(h);
    p = spawnSync(HUB, ["-Z"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0);
    assert.match(p.stderr, /acknowledged/);
  });
});

describe("hub under tgd", () => {
  /** an install with the real (host) hub, committed by the real (host) tgd */
  function install(): Root {
    const dir = tmpDir("hub-tgd-");
    makeFakeRoot(dir);
    const st = join(dir, "data/tinkerglass/stage");
    const files: [string, Buffer, string, string][] = [
      ["bin/tgd", Buffer.from("tgd"), "0755", "exec"],
      ["lib/loader.so", Buffer.from("loader"), "0644", "lib"],
      ["core/display.so", Buffer.from("display"), "0644", "lib"],
      ["core/bin/tinkerglass_hub", readFileSync(HUB), "0755", "exec"],
    ];
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const lines = ["tinkerglass-index 1", "version 0.1.0", "id 0123abcd", `sdk ${device.sdk}`];
    for (const [path, data, mode, label] of files) {
      mkdirSync(dirname(join(st, "files", path)), { recursive: true });
      writeFileSync(join(st, "files", path), data);
      lines.push(`file ${path} ${mode} ${label} ${sha(data)} ${data.length}`);
    }
    lines.push("preload lib/loader.so", "preload core/display.so", "mod core.display 1.0.0 core", "mod core.hub 1.0.0 core",
      "dir display", "dir hub");
    writeFileSync(join(st, "index"), lines.join("\n") + "\n");
    const env = { ...fakeEnv(dir), TG_RUN_ROOT: join(dir, "data/tinkerglass/run") };
    const c = spawnSync(TGD, ["commit", "/data/tinkerglass/stage"], { env, encoding: "utf8" });
    assert.equal(c.status, 0, c.stdout + c.stderr);
    return { dir, env };
  }

  test("tgd starts the hub with the session; a client streams; a hub crash restarts it; tgd stop stops the MCU", async () => {
    const r = install();
    const s = spawn(TGD, ["start"], { env: r.env, stdio: "ignore" });
    procs.push(s);
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/hub/hub.sock")), 6000, "hub socket");
    const a = client(r, "a", "hold");
    await until(() => held(a) >= 50, 6000, "streaming");
    const hubPid = Number(read(r, "data/tinkerglass/run/hub/hub.lock").trim());
    process.kill(hubPid, "SIGKILL");                            // a hub crash
    await until(() => mcu(r) === "off", 3000, "the helper stopped the MCU");
    assert.equal(await exited(a.p), 1);
    await until(() => /hub killed by signal 9/.test(log(r)) && /hub started/.test(log(r).split("hub killed")[1] ?? ""),
      6000, "restart");
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/hub/hub.sock")), 6000, "socket again");
    const b = client(r, "b", "hold");
    await until(() => held(b) >= 50, 6000, "streaming from the new hub");
    assert.equal(mcu(r), "on");
    assert.equal(spawnSync(TGD, ["stop"], { env: r.env, encoding: "utf8" }).status, 0);
    await exited(s);
    assert.equal(mcu(r), "off", "the session's end stopped the stream");
    assert.deepEqual([starts(r), stops(r)], [2, 2]);
    assert.ok(!marker(r));
    assert.equal(await exited(b.p), 1);
  });

  test("tgd stop restores USB peripheral via --usb-restore if the hub died with the usb_host marker", async () => {
    const r = install();
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "f9100000.usb" });
    const s = spawn(TGD, ["start"], { env: r.env, stdio: "ignore" });
    procs.push(s);
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/hub/hub.sock")), 6000, "hub socket");
    const c = client(r, "bfconfig", "usb-hold");
    await until(() => usbRole(r) === "host" && usbMarker(r), 4000, "USB host active");
    const hubPid = Number(read(r, "data/tinkerglass/run/hub/hub.lock").trim());
    // Stop the session while simultaneously killing the hub so tgd's cores_finish() must run --usb-restore.
    process.kill(hubPid, "SIGSTOP");
    const stop = spawnSync(TGD, ["stop"], { env: r.env, encoding: "utf8" });
    assert.equal(stop.status, 0, stop.stdout + stop.stderr);
    await exited(s);
    assert.equal(usbRole(r), "peripheral", "tgd restored peripheral via --usb-restore");
    assert.ok(!usbMarker(r), "usb_host marker removed after restore");
    assert.match(log(r), /left USB in host mode: restoring peripheral/);
    c.p.kill("SIGKILL");
    await exited(c.p);
  });
});

describe("hub: USB host provider", () => {
  test("forced host lifecycle: switches 0 -> 2, reports bus-3 FC device, restores 0 -> 1 on release", async () => {
    const r = makeRoot();
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1",
      device: "0483:5740 ttyACM0", udc: "f9100000.usb" });
    const h = await startHub(r);
    const out = await run(r, "bfconfig", "usb-try");
    assert.match(out, /usb_acquire 0 ok\n/);
    assert.match(out, /usb role=3 flags=15 vid=0483 pid=5740 tty=ttyACM0\n/);
    assert.match(out, /usb_release 0\n/);
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "USB peripheral restored");
    assert.deepEqual(usbLog(r), ["action 0", "action 2", "action 0", "action 1"], "always transitions through idle (0)");
    await stopHub(h);
  });

  test("hardware M7 DRP host already active: adopted without bouncing otg_state or writing marker", async () => {
    const r = makeRoot();
    setUsb(r, { otg_state_str: "host", android0_state: "DISCONNECTED", vbus_state: "1", device: "0483:5740 ttyACM0" });
    const h = await startHub(r);
    const out = await run(r, "bfconfig", "usb-try");
    assert.match(out, /usb_acquire 0 ok\n/);
    // flags = VBUS(2) | DEVICE(4) | ACM(8) = 14 (no FORCED bit 1)
    assert.match(out, /usb role=3 flags=14 vid=0483 pid=5740 tty=ttyACM0\n/);
    assert.match(out, /usb_release 0\n/);
    assert.deepEqual(usbLog(r), [], "hardware DRP host is never bounced");
    assert.equal(usbRole(r), "host", "M7 DRP state left alone on release");
    assert.ok(!usbMarker(r));
    await stopHub(h);
  });

  test("conflicts refused with TG_HUB_E_BUSY: second subscriber, connecting/active/unreadable PC gadget, and PC race before host write", async () => {
    const r = makeRoot({ TG_TEST_USB_IDLE_MS: "250" });
    setUsb(r, { otg_state_str: "peripheral", android0_state: "CONFIGURED", vbus_state: "1" });
    const h = await startHub(r);

    // 1. Active PC USB host (android0=CONFIGURED)
    let out = await run(r, "bfconfig", "usb-try");
    assert.match(out, /usb_acquire -10 resource busy/);
    assert.deepEqual(usbLog(r), []);

    // 2. Connecting PC USB host (android0=CONNECTED)
    setUsb(r, { android0_state: "CONNECTED" });
    out = await run(r, "bfconfig", "usb-try");
    assert.match(out, /usb_acquire -10 resource busy/);
    assert.deepEqual(usbLog(r), []);

    // 3. Unreadable android0/state (fail-closed)
    setUsb(r, { android0_state: "DISCONNECTED", fail: "android-err" });
    out = await run(r, "bfconfig", "usb-try");
    assert.match(out, /usb_acquire -10 resource busy/);
    assert.deepEqual(usbLog(r), []);

    // 4. PC connects during idle settle window -> host action (2) is never written, client gets E_BUSY, peripheral restored
    rmSync(join(r.dir, "usb/fail"), { force: true });
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1" });
    const racer = client(r, "bf-race", "usb-hold");
    await until(() => usbLog(r).includes("action 0"), 2000, "entered idle settle");
    setUsb(r, { android0_state: "CONNECTED" });
    await exited(racer.p);
    assert.match(racer.out(), /event -10\n/, "aborted before host write with TG_HUB_E_BUSY");
    assert.ok(!usbLog(r).includes("action 2"), "never wrote host action after PC started connecting");
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "restored peripheral after abort");

    // 5. Exclusive second subscriber while first holds lease
    setUsb(r, { android0_state: "DISCONNECTED" });
    const holder = client(r, "bf1", "usb-hold");
    await until(() => /usb role=3 /.test(holder.out()), 3000, "bf1 holds host");
    out = await run(r, "bf2", "usb-try");
    assert.match(out, /usb_acquire -10 resource busy/);
    holder.p.kill("SIGKILL");
    await exited(holder.p);
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "restored after holder died");
    await stopHub(h);
  });

  test("client SIGKILL restores peripheral automatically", async () => {
    const r = makeRoot();
    setUsb(r, { otg_state_str: "idle", android0_state: "DISCONNECTED", vbus_state: "1" });
    const h = await startHub(r);
    const c = client(r, "bfconfig", "usb-hold");
    await until(() => usbRole(r) === "host" && usbMarker(r), 3000, "host active");
    c.p.kill("SIGKILL");
    await exited(c.p);
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "peripheral restored on client death");
    assert.deepEqual(usbLog(r), ["action 2", "action 0", "action 1"], "already idle -> direct 2, restore 0 -> 1");
    await stopHub(h);
  });

  test("watchdog revokes hung client without keepalive; periodic keepalive extends lease", async () => {
    const r = makeRoot({ TG_TEST_USB_LEASE_MS: "350" });
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1" });
    const h = await startHub(r);

    // Keepalive keeps lease alive well past 350 ms (5 * 120 ms = 600 ms)
    const kept = await run(r, "good", "usb-keep", "120", "5");
    assert.match(kept, /usb_acquire 0\n/);
    assert.equal((kept.match(/keepalive 0\n/g) ?? []).length, 5);
    assert.match(kept, /usb_release 0\n/);
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "restored after keepalive release");

    // Hung client (no keepalive) gets TG_HUB_E_TIMEOUT (-8) and peripheral is restored
    const hung = client(r, "hung", "usb-hold");
    await exited(hung.p);
    assert.match(hung.out(), /event -8\n/);
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "restored after watchdog expiry");
    assert.match(log(r), /USB host lease expired/);
    await stopHub(h);
  });

  test("hub SIGKILL with stale usb_host marker: next hub start and --usb-restore CLI recover peripheral (with UDC rebind fallback)", async () => {
    const r = makeRoot();
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "" });
    const h = await startHub(r);
    const c = client(r, "bfconfig", "usb-hold");
    await until(() => usbRole(r) === "host" && usbMarker(r), 3000, "host active");

    // Without -f, --usb-restore refuses to touch USB owned by a running hub
    let p = spawnSync(HUB, ["--usb-restore"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0);
    assert.match(p.stderr, /USB belongs to the running hub/);
    assert.equal(usbRole(r), "host");

    // Hub dies via SIGKILL: marker and host mode remain
    h.kill("SIGKILL");
    await exited(h);
    await exited(c.p);
    assert.equal(usbRole(r), "host");
    assert.ok(usbMarker(r));

    // Next hub start sees stale marker, restores peripheral, and directly binds empty g1/UDC
    const h2 = await startHub(r);
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "next hub restored peripheral");
    assert.ok(usbLog(r).includes("bind-udc f9100000.usb"), "empty UDC triggered direct UDC bind fallback");
    assert.match(log(r), /an earlier hub may have left USB in host mode/);
    await stopHub(h2);

    // Offline --usb-restore -f also works directly when no hub runs
    setUsb(r, { otg_state_str: "host", udc: "f9100000.usb" });
    p = spawnSync(HUB, ["--usb-restore", "-f"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0);
    assert.equal(usbRole(r), "peripheral");
  });

  test("failed UDC bind keeps marker, refuses leases in retry state, and recovers once UDC binds", async () => {
    const r = makeRoot({ TG_TEST_USB_SWITCH_MS: "250", TG_TEST_USB_RETRY_MS: "100" });
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "f9100000.usb" });
    const h = await startHub(r);
    const holder = client(r, "bfconfig", "usb-hold");
    await until(() => usbRole(r) === "host" && usbMarker(r), 3000, "host active");

    // Simulate UDC staying empty and direct UDC bind failing on peripheral restore
    setUsb(r, { udc: "", fail: "udc" });
    holder.p.kill("SIGKILL");
    await exited(holder.p);
    await until(() => usbRole(r) === "peripheral" && usbLog(r).includes("bind-udc f9100000.usb"), 3000, "attempted direct UDC bind");
    await until(() => /peripheral restore incomplete/.test(log(r)), 3000, "entered USB_ST_RESTORE_RETRY");

    assert.ok(usbMarker(r), "recovery marker kept while UDC remains unbound");
    assert.match(await run(r, "bf2", "usb-try"), /usb_acquire -10 resource busy/, "new leases refused during retry state");

    // Clear UDC fault -> retry binds UDC and clears marker
    rmSync(join(r.dir, "usb/fail"), { force: true });
    await until(() => !usbMarker(r) && read(r, "usb/udc").trim() === "f9100000.usb", 3000, "retry bound UDC and cleared marker");
    await stopHub(h);

    // Offline --usb-restore also fails (exit 1) and retains marker if UDC stays empty
    writeFileSync(join(r.dir, "data/tinkerglass/run/hub/usb_host"), "client=bf pid=1\n");
    setUsb(r, { otg_state_str: "host", udc: "", fail: "udc" });
    const p = spawnSync(HUB, ["--usb-restore"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 1, "CLI restore fails when UDC stays unbound");
    assert.ok(usbMarker(r), "CLI restore keeps marker when UDC stays unbound");
  });

  test("failed restore write stays in retry state (never clears g_forced via DRP adoption) and recovers", async () => {
    const r = makeRoot({ TG_TEST_USB_SWITCH_MS: "250", TG_TEST_USB_RETRY_MS: "100" });
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "f9100000.usb" });
    const h = await startHub(r);
    const holder = client(r, "bfconfig", "usb-hold");
    await until(() => usbRole(r) === "host" && usbMarker(r), 3000, "host active");

    // Inject OTG write error before releasing so restore fails immediately while role is still "host"
    setUsb(r, { fail: "write" });
    holder.p.kill("SIGKILL");
    await exited(holder.p);
    await until(() => /peripheral restore incomplete \(write idle failed\)/.test(log(r)), 3000, "entered retry on write fail");
    assert.equal(usbRole(r), "host");
    assert.ok(usbMarker(r));
    // Must refuse new lease with E_BUSY (must NOT enter IDLE and adopt "host" as DRP!)
    assert.match(await run(r, "bf2", "usb-try"), /usb_acquire -10 resource busy/);

    // Once OTG writes work again, retry restores peripheral and removes marker
    rmSync(join(r.dir, "usb/fail"), { force: true });
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "retry restored peripheral");
    await stopHub(h);
  });

  test("UDC grace period avoids competing bind, and udc-busy defers until gadget switch ends", async () => {
    // Case 1: UDC binds within generous grace period -> bind-udc is never invoked
    const r1 = makeRoot({ TG_TEST_USB_SWITCH_MS: "800", TG_TEST_USB_RETRY_MS: "100", TG_TEST_USB_UDC_GRACE_MS: "300" });
    setUsb(r1, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "f9100000.usb" });
    const h1 = await startHub(r1);
    let holder = client(r1, "bf1", "usb-hold");
    await until(() => usbRole(r1) === "host" && usbMarker(r1), 3000, "host active 1");
    setUsb(r1, { udc: "" });
    holder.p.kill("SIGKILL");
    await exited(holder.p);
    await until(() => usbRole(r1) === "peripheral", 3000, "peripheral reached");
    setUsb(r1, { udc: "f9100000.usb" });
    await until(() => !usbMarker(r1), 3000, "marker cleared via grace period");
    assert.ok(!usbLog(r1).includes("bind-udc f9100000.usb"), "grace period avoided competing UDC bind");
    await stopHub(h1);

    // Case 2: usb_hw_bind_udc() returns EBUSY while mode switch runs -> defers, then binds once cleared
    const r2 = makeRoot({ TG_TEST_USB_SWITCH_MS: "500", TG_TEST_USB_RETRY_MS: "100" });
    setUsb(r2, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "f9100000.usb" });
    const h2 = await startHub(r2);
    holder = client(r2, "bf2", "usb-hold");
    await until(() => usbRole(r2) === "host" && usbMarker(r2), 3000, "host active 2");
    setUsb(r2, { udc: "", fail: "udc-busy" });
    holder.p.kill("SIGKILL");
    await exited(holder.p);
    await until(() => usbLog(r2).includes("bind-udc-busy"), 3000, "deferred on EBUSY");
    assert.ok(usbMarker(r2), "marker kept while UDC bind is deferred");
    rmSync(join(r2.dir, "usb/fail"), { force: true });
    await until(() => !usbMarker(r2) && read(r2, "usb/udc").trim() === "f9100000.usb", 3000, "bound after EBUSY cleared");
    assert.ok(usbLog(r2).includes("bind-udc f9100000.usb"), "retried direct UDC bind after EBUSY cleared");
    await stopHub(h2);
  });

  test("backpressured client with pending reply still receives USB revocation TG_HUB_EVENT in order", async () => {
    const r = makeRoot({ TG_TEST_USB_LEASE_MS: "250" });
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "f9100000.usb" });
    const h = await startHub(r);
    const out = await run(r, "bf", "usb-backpressure");
    assert.match(out, /usb_acquire 0\n/);
    const m = out.match(/sent=(\d+) replies=(\d+) event_status=(-?\d+) event_after_seq=(\d+) order_ok=(\d+)/);
    assert.ok(m, `unexpected backpressure output: ${out}`);
    const [, sentS, repliesS, evStS, evAfterS, orderOkS] = m;
    const sent = Number(sentS), replies = Number(repliesS), evSt = Number(evStS), evAfter = Number(evAfterS);
    assert.equal(Number(orderOkS), 1, out);
    assert.equal(replies, sent, out);
    assert.equal(evSt, -8, "TG_HUB_E_TIMEOUT");
    assert.ok(evAfter >= 1 && evAfter < sent, `expected revocation while pending_n > 0 paused reads: ${out}`);
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "peripheral restored after revocation");
    await stopHub(h);
  });

  test("active forced lease revoked by unreadable/PC state keeps marker until peripheral + UDC restore completes", async () => {
    const r = makeRoot({ TG_TEST_USB_SWITCH_MS: "800", TG_TEST_USB_RETRY_MS: "100", TG_TEST_USB_UDC_GRACE_MS: "500" });
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "f9100000.usb" });
    const h = await startHub(r);
    const holder = client(r, "bf-act", "usb-hold");
    await until(() => /usb role=3 /.test(holder.out()) && usbMarker(r), 3000, "forced host active");

    // Role drops out of host while android0/state becomes unreadable and UDC is unbound.
    setUsb(r, { otg_state_str: "idle", udc: "", fail: "android-err" });
    await exited(holder.p);
    assert.match(holder.out(), /event -5\n/, "revoked with TG_HUB_E_UNAVAILABLE");
    assert.equal(usbMarker(r), true, "marker must stay while peripheral + UDC are not yet confirmed");
    await until(() => usbRole(r) === "peripheral", 3000, "begin_restore drove controller to peripheral");
    // Unbound UDC keeps marker intact until bound again.
    await sleep(150);
    assert.ok(usbMarker(r), "marker kept while UDC remains unbound");
    setUsb(r, { udc: "f9100000.usb" });
    rmSync(join(r.dir, "usb/fail"), { force: true });
    await until(() => !usbMarker(r), 3000, "marker cleared once peripheral + UDC confirmed");
    await stopHub(h);
  });

  test("direct IDLE -> HOST rechecks PC state after marker sync and refuses without writing HOST", async () => {
    const r = makeRoot();
    setUsb(r, { otg_state_str: "idle", android0_state: "DISCONNECTED", vbus_state: "1", fail: "connect-after-marker" });
    const h = await startHub(r);
    const out = await run(r, "bf-idle", "usb-try");
    assert.match(out, /usb_acquire -10 resource busy/);
    assert.deepEqual(usbLog(r), [], "never wrote HOST action after PC connected during marker sync");
    assert.ok(!usbMarker(r), "marker cleaned up on direct-host refusal");
    await stopHub(h);
  });

  test("usb_start refuses with TG_HUB_E_BUSY while tgd holds exclusive vendor lock", async () => {
    const r = makeRoot();
    setUsb(r, { otg_state_str: "peripheral", android0_state: "DISCONNECTED", vbus_state: "1", udc: "f9100000.usb" });
    const h = await startHub(r);
    const locker = client(r, "tgd", "lock-vendor");
    await until(() => /locked\n/.test(locker.out()), 2000, "vendor lock held");
    const blocked = await run(r, "bf-vlock", "usb-try");
    assert.match(blocked, /usb_acquire -10 resource busy/);
    assert.deepEqual(usbLog(r), [], "no OTG writes while vendor lock is held");
    assert.ok(!usbMarker(r), "no marker created while vendor lock is held");
    locker.p.kill("SIGKILL");
    await exited(locker.p);
    const ok = await run(r, "bf-vlock", "usb-try");
    assert.match(ok, /usb_acquire 0 ok\n/);
    await until(() => usbRole(r) === "peripheral" && !usbMarker(r), 3000, "restored after lock released");
    await stopHub(h);
  });

  test("hardware write error and switch timeout fail safely without leaking marker", async () => {
    const r1 = makeRoot({ TG_TEST_USB_FAIL: "write" });
    setUsb(r1, { otg_state_str: "peripheral", android0_state: "DISCONNECTED" });
    const h1 = await startHub(r1);
    const out1 = await run(r1, "bfconfig", "usb-try");
    assert.match(out1, /usb_acquire -6 /);
    assert.ok(!usbMarker(r1));
    await stopHub(h1);

    const r2 = makeRoot({ TG_TEST_USB_FAIL: "no-settle", TG_TEST_USB_SWITCH_MS: "250" });
    setUsb(r2, { otg_state_str: "idle", android0_state: "DISCONNECTED" });
    const h2 = await startHub(r2);
    const c2 = client(r2, "bfconfig", "usb-hold");
    await exited(c2.p);
    assert.match(c2.out(), /event -6\n/);
    assert.match(log(r2), /timed out waiting for USB host mode/);
    await stopHub(h2);
  });
});
