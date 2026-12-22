// The goggles-side bridge's session (bridge/screencast_bridge.c) with fake sources over a socketpair.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { hello, Reader } from "../web/wire.ts";
import { device } from "../../../host/core/src/contract.ts";
import { linuxC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const TMP = tmpDir("screencast-bridge-");
const BIN = join(TMP, "bridge");
const DRONE = join(TMP, "drone");
before(() => {
  const cc = ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-pthread", "-I", resolve(HERE, "../bridge"),
    "-I", join(ROOT, "device/sdk")];
  execFileSync("cc", [...cc, "-o", BIN, resolve(HERE, "bridge_test.c"), resolve(HERE, "../bridge/net.c"), resolve(HERE, "../bridge/net_ask.c")]);
  execFileSync("cc", [...cc, "-o", DRONE, resolve(HERE, "drone_test.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("a stale HELO, a refused request and a changed request; the link stream and STAT's interval", () => {
  assert.equal(execFileSync(BIN, { timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(), "screencast bridge ok");
});

const loop = "127.0.0.1";
const reserve = async () => {
  const s = createServer().listen(0, loop);
  await once(s, "listening");
  return s;
};
const freePorts = async (n: number) => {
  const s = await Promise.all(Array.from({ length: n }, reserve));
  const ports = s.map((x) => (x.address() as AddressInfo).port);
  await Promise.all(s.map(async (x) => { const closed = once(x, "close"); x.close(); await closed; }));
  return ports;
};

let runs = 0;
function goggles() {
  const dir = join(TMP, `run${runs++}`);
  const conf = join(dir, "screencast.conf"), network = join(dir, "network.sh");
  mkdirSync(join(dir, "network"), { recursive: true });
  writeFileSync(network, `#!/bin/sh
case "$1" in
 status) if [ -f "$TG_RUN_DIR/slow" ]; then touch "$TG_RUN_DIR/checking"; while [ ! -e "$TG_RUN_DIR/gate" ]; do sleep 0.02; done; fi
  if [ -f "$TG_RUN_DIR/status" ]; then . "$TG_RUN_DIR/status"; else printf 'state=up\\ninterface=lo\\naddress=127.0.0.1\\nlink=wifi\\nmode=hotspot\\npid=22\\nstart=33\\n'; fi; echo configured=hotspot;;
 *) echo "$*" >> "$TG_RUN_DIR/unexpected"; exit 1;;
esac\n`, { mode: 0o700 });
  const env = { ...process.env, TG_CONFIG_FILE: conf, TG_NETWORK_BIN: network, TG_RUN_ROOT: dir, TG_RUN_DIR: dir };
  const log = join(dir, "bridge.log"), ready = join(dir, "ready");
  const logText = () => (existsSync(log) ? readFileSync(log, "utf8") : "no log");
  return {
    dir, env, log, ready, logText,
    /** the Home status file, "" when there is none */
    status: () => (existsSync(join(dir, "status")) ? readFileSync(join(dir, "status"), "utf8") : ""),
    save: (port: number, discovery: number | null) => {
      writeFileSync(conf + ".tmp", `port=${port}\ndiscovery=${Number(discovery !== null)}\ndiscovery_port=${discovery ?? 1}\n`);
      renameSync(conf + ".tmp", conf);
    },
    /** a tap in the menu */
    tap: () => spawn(BIN, ["--serve"], { env: { ...env, TG_LAUNCHED_BY: "menu" }, stdio: "ignore" }),
    /** a launch request, as from tg screencast or the panel */
    request: () => spawn(BIN, ["--serve"], { env: { ...env, TG_LAUNCHED_BY: "request" }, stdio: "ignore" }),
    /** tg screencast --serve (a request that names the network) and --stop */
    serve: () => spawn(BIN, ["--serve", "--network"], { env: { ...env, TG_LAUNCHED_BY: "request" }, stdio: "ignore" }),
    stop: () => spawn(BIN, ["--serve", "--stop"], { env: { ...env, TG_LAUNCHED_BY: "request" }, stdio: "ignore" }),
    until: async (why: string, ok: () => boolean, ms = 5000) => {
      const end = Date.now() + ms;
      while (!ok() && Date.now() < end) await pause(25);
      assert.ok(ok(), `${why}: ${logText()}`);
    },
  };
}

test("an empty port is the default without a log line; a bad one is logged", { timeout: 20000 }, async () => {
  for (const [value, logged] of [["", false], ["abc", true]] as const) {
    const g = goggles();
    writeFileSync(join(g.dir, "screencast.conf"), `port=${value}\ndiscovery=0\n`);
    const bridge = g.tap();
    const exited = once(bridge, "exit");
    try {
      await g.until("startup", () => existsSync(g.ready));
      assert.equal(g.logText().includes("not a port from 1 to 65535"), logged, g.logText());
    } finally {
      if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
      await exited;
    }
  }
});

test("a serving bridge moves its listeners without dropping a viewer; a launch request replaces it with USB", { timeout: 20000 }, async () => {
  const [first, next, discovery] = await freePorts(3);
  const g = goggles();
  g.save(first, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    const waiting = `pid=${bridge.pid}\ntone=blue\nvalue=LAN\ndetail=Waiting for a viewer on ${loop}:${first}\nshort=On\npill=cast blue -\n`;
    const pinned = () => g.status().replace(/^(pid=\d+\n)start=\d+\n/, "$1");
    await g.until("Home: waiting", () => pinned() === waiting);
    assert.match(g.status(), /^pid=\d+\nstart=\d+\n/, "pinned with the process's start time (tg_status_self)");
    const viewer = connect(first, loop);
    const probe = createSocket("udp4");
    try {
      await once(viewer, "connect");
      viewer.write(hello(42, { format: "h264" }));
      await once(viewer, "data", { signal: AbortSignal.timeout(3000) });
      await g.until("Home: casting", () => g.status().includes("viewer="));
      assert.equal(pinned(), `pid=${bridge.pid}\ntone=green\nvalue=LAN\ndetail=1 watching\nshort=Casting\n` +
        `pill=cast green 1\nviewer=${loop}\tH.264\n`);
      g.save(next, discovery);
      await g.until("new UDP listener", () => g.logText().includes(`discovery on UDP ${discovery}`));
      const reply = once(probe, "message", { signal: AbortSignal.timeout(2000) });
      probe.send("TGD?", discovery, loop);
      assert.equal(String((await reply)[0]), `TGD! ${loop} ${next}\n`);
      const fresh = connect(next, loop);
      try { await once(fresh, "connect"); } finally { fresh.destroy(); }
      const old = connect(first, loop);
      try { await assert.rejects(once(old, "connect"), { code: "ECONNREFUSED" }); } finally { old.destroy(); }
      await once(viewer, "data", { signal: AbortSignal.timeout(2000) });
      const blocker = await reserve();
      const taken = (blocker.address() as AddressInfo).port;
      try {
        g.save(taken, discovery);
        await g.until("taken port reported", () => g.logText().includes(`cannot listen on TCP port ${taken}`));
      } finally {
        const freed = once(blocker, "close");
        blocker.close();
        await freed;
      }
      await g.until("freed port bound without a new save", () => g.logText().includes(`listening on ${loop} TCP ${taken}`));
      assert.equal(g.logText().split(`cannot listen on TCP port ${taken}`).length, 2, "a failure is logged once");
      await once(viewer, "data", { signal: AbortSignal.timeout(2000) });
    } finally { viewer.destroy(); probe.close(); }
    // No fake USB endpoints: the new bridge must attempt USB (and fail), not simply stop the old bridge and report success.
    const replacement = g.request();
    assert.equal((await once(replacement, "exit", { signal: AbortSignal.timeout(10000) }))[0], 1);
    assert.match(g.logText(), /mode usb \(asked\)/);
    assert.equal((await exited)[0], 0);
    assert.ok(!existsSync(join(g.dir, "network/unexpected")), "the network belongs to the switch");
    assert.ok(!existsSync(g.ready));
    assert.equal(g.status(), "", "stopped: Home shows the idle reading");
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

for (const [what, status] of [
  ["gives the link up", "printf 'state=down\\npid=0\\nstart=0\\n'"],
  ["cannot be asked", "exit 1"],
  ["does not answer", "exec sleep 30"],
]) test(`when the network mod ${what}, the bridge closes its listener and tells the viewer`, { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    const viewer = connect(port, loop);
    try {
      await once(viewer, "connect");
      const reader = new Reader(7);
      const done = new Promise<string>((ok, fail) => {
        viewer.on("data", (b: Buffer) => { for (const m of reader.push(new Uint8Array(b))) if (m.type === "done") ok(m.reason); });
        viewer.on("close", () => fail(new Error(`closed without DONE: ${g.logText()}`)));
      });
      viewer.write(hello(7, { format: "h264" }));
      await g.until("casting", () => g.logText().includes("casting the liveview stream"));
      // the address stays (DJI's Wi-Fi took the interface as it was): only the holder confirms the grant
      writeFileSync(join(g.dir, "network/status"), `${status}\n`);
      assert.equal(await done, "the bridge was stopped");
    } finally { viewer.destroy(); }
    assert.equal((await exited)[0], 0);
    assert.match(g.logText(), /does not confirm the link/);
    assert.equal(g.status(), "", "the grant ended: Home shows the idle reading");
    const refused = connect(port, loop);
    try { await assert.rejects(once(refused, "connect"), { code: "ECONNREFUSED" }); } finally { refused.destroy(); }
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

test("a USB bridge that does not exit is killed by its replacement; a tap stops a running bridge", { timeout: 30000 }, async () => {
  const g = goggles();
  const stuck = spawn(BIN, ["--hold-usb"], { env: g.env, stdio: "ignore" });
  const gone = once(stuck, "exit");
  try {
    await g.until("holder", () => existsSync(join(g.dir, "held")));
    const replacement = g.request();
    assert.equal((await once(replacement, "exit", { signal: AbortSignal.timeout(15000) }))[0], 1, g.logText());
    assert.equal((await gone)[1], "SIGKILL");
    assert.match(g.logText(), /mode usb \(asked\)/);
  } finally {
    if (stuck.exitCode === null && stuck.signalCode === null) stuck.kill("SIGKILL");
    await gone;
  }
  const [port] = await freePorts(1);
  g.save(port, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    const second = g.tap();
    assert.equal((await once(second, "exit", { signal: AbortSignal.timeout(10000) }))[0], 0);
    assert.equal((await exited)[0], 0);
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

test("a request that names the network serves it, replacing a running bridge, and --stop only stops", { timeout: 30000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const idle = g.stop();
  assert.equal((await once(idle, "exit", { signal: AbortSignal.timeout(5000) }))[0], 0, "nothing to stop");
  assert.ok(!existsSync(g.log) && !existsSync(g.ready), "a stop with no bridge starts nothing");
  const first = g.serve();
  const firstExit = once(first, "exit");
  let second: ReturnType<typeof g.serve> | undefined;
  try {
    await g.until("startup", () => existsSync(g.ready));
    assert.match(g.logText(), /mode network \(asked\)/);
    const viewer = connect(port, loop);
    try { await once(viewer, "connect"); } finally { viewer.destroy(); }
    second = g.serve();
    assert.equal((await firstExit)[0], 0, "a second request replaces the first, as any request does");
    await g.until("served again", () => existsSync(g.ready) && g.logText().includes(`listening on ${loop} TCP ${port}`));
    const secondExit = once(second, "exit");
    const stop = g.stop();
    assert.equal((await once(stop, "exit", { signal: AbortSignal.timeout(10000) }))[0], 0);
    assert.equal((await secondExit)[0], 0);
    assert.ok(!existsSync(g.ready));
    assert.equal(g.status(), "", "stopped: Home shows the idle reading");
    assert.ok(!existsSync(join(g.dir, "network/unexpected")), "the network belongs to the switch");
  } finally {
    for (const b of [first, second]) if (b && b.exitCode === null && b.signalCode === null) b.kill();
    await firstExit;
  }
});

test("--stop stops a bridge whose binary an install replaced", { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const old = join(g.dir, "bridge");
  copyFileSync(BIN, old);
  const bridge = spawn(old, ["--serve", "--network"], { env: { ...g.env, TG_LAUNCHED_BY: "request" }, stdio: "ignore" });
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    rmSync(old);
    const stop = g.stop();
    assert.equal((await once(stop, "exit", { signal: AbortSignal.timeout(10000) }))[0], 0);
    assert.equal((await exited)[0], 0, g.logText());
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    await exited;
  }
});

test("a connection that never says HELO does not keep a viewer out; a second viewer is refused until the first leaves", { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  const socks: ReturnType<typeof connect>[] = [];
  /** a viewer's first answer: "frame", or DONE's reason */
  const watch = async (nonce: number) => {
    const c = connect(port, loop);
    socks.push(c);
    await once(c, "connect");
    const reader = new Reader(nonce);
    const first = new Promise<string>((ok, fail) => {
      c.on("data", (b: Buffer) => {
        for (const m of reader.push(new Uint8Array(b))) if (m.type === "done" || m.type === "frame") ok(m.type === "done" ? m.reason : "frame");
      });
      c.on("close", () => fail(new Error(`closed: ${g.logText()}`)));
    });
    c.write(hello(nonce, { format: "h264" }));
    return { c, first: await Promise.race([first, pause(5000, "nothing", { ref: false })]) };
  };
  try {
    await g.until("startup", () => existsSync(g.ready));
    const idle = connect(port, loop);
    socks.push(idle);
    await once(idle, "connect");
    await g.until("the idle connection's session process", () => g.logText().includes("PC connected"));
    const a = await watch(1);
    assert.equal(a.first, "frame");
    assert.equal((await watch(2)).first, "another PC is already casting: one at a time");
    a.c.destroy();
    await g.until("the first viewer gone", () => g.logText().includes("session ended"));
    let next = "";
    for (let i = 0; i < 20 && next !== "frame"; i++) next = (await watch(3 + i)).first;
    assert.equal(next, "frame", g.logText());
  } finally {
    for (const c of socks) c.destroy();
    bridge.kill();
    await exited;
  }
});

test("a request that names the network fails without a link and never falls back to USB", { timeout: 20000 }, async () => {
  const g = goggles();
  g.save(47800, null);
  mkdirSync(join(g.dir, "network"), { recursive: true });
  writeFileSync(join(g.dir, "network/status"), "printf 'state=down\\npid=0\\nstart=0\\n'\n");
  const bridge = g.serve();
  assert.equal((await once(bridge, "exit", { signal: AbortSignal.timeout(10000) }))[0], 1);
  assert.match(g.logText(), /not serving: the network mod has no link to give/);
  assert.doesNotMatch(g.logText(), /mode usb/);
  assert.ok(!existsSync(g.ready));
  assert.equal(g.status(), "");
  const tapped = g.tap();
  const exited = once(tapped, "exit");
  try {
    await g.until("a tap still falls back to USB", () => g.logText().includes("mode usb (the network mod has no link to give)"));
  } finally {
    tapped.kill();
    await exited;
  }
});

test("a launch that fails before its own log says why in the running bridge's", { timeout: 20000 }, async () => {
  const g = goggles();
  writeFileSync(g.log, "1 an earlier bridge\n");
  writeFileSync(join(g.dir, "other"), "");
  linkSync(join(g.dir, "other"), join(g.dir, "bridge.lock"));
  const bridge = g.serve();
  assert.equal((await once(bridge, "exit", { signal: AbortSignal.timeout(5000) }))[0], 1);
  assert.match(g.logText(), /^1 an earlier bridge\n\d+ not serving: cannot use \S+bridge\.lock: not a regular file of its own\n$/);
});

test("an unknown argument is a usage error", async () => {
  const g = goggles();
  const bad = spawn(BIN, ["--serve", "--bogus"], { env: g.env, stdio: "ignore" });
  assert.equal((await once(bad, "exit", { signal: AbortSignal.timeout(5000) }))[0], 2);
});

test("connections at any rate write at most the per-minute quota of log lines (I7)", { timeout: 20000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  try {
    await g.until("startup", () => existsSync(g.ready));
    // A connection the listen backlog cannot hold loses its SYN, and the kernel retries it only after 1 s: a client
    // that gives up after 100 ms and connects again does not make the test wait for a loaded machine.
    const deadline = Date.now() + 15000;
    for (let made = 0; made < 2 * device.screencast_net.log_lines_per_min;) {
      assert.ok(Date.now() < deadline, `${made} connections in 15 s: ${g.logText()}`);
      const c = connect(port, loop);
      try {
        const up = await Promise.race([once(c, "connect").then(() => true), pause(100).then(() => false)]);
        c.destroy();
        if (up) {
          await once(c, "close");
          made++;
        }
      } finally { c.destroy(); }
    }
    const lines = () => g.logText().trim().split("\n").length;
    await g.until("the quota reached", () => lines() >= device.screencast_net.log_lines_per_min);
    await pause(500);
    // each connection makes two or three lines: the quota, not the connections, sets how many reach the file
    assert.equal(lines(), device.screencast_net.log_lines_per_min, g.logText());
  } finally {
    bridge.kill();
    await exited;
  }
});

test("a slow link check does not hold up accepting a viewer or answering discovery", { timeout: 20000 }, async () => {
  const [port, discovery] = await freePorts(2);
  const g = goggles();
  g.save(port, discovery);
  const bridge = g.tap();
  const exited = once(bridge, "exit");
  const gate = join(g.dir, "network/gate");
  try {
    await g.until("startup", () => existsSync(g.ready) && g.logText().includes(`discovery on UDP ${discovery}`));
    writeFileSync(join(g.dir, "network/slow"), "");
    await g.until("a slow check running", () => existsSync(join(g.dir, "network/checking")), 3000);
    const t0 = Date.now();
    const viewer = connect(port, loop);
    const probe = createSocket("udp4");
    try {
      await once(viewer, "connect");
      viewer.write(hello(42, { format: "h264" }));
      const reply = once(probe, "message", { signal: AbortSignal.timeout(3000) });
      probe.send("TGD?", discovery, loop);
      await Promise.all([once(viewer, "data", { signal: AbortSignal.timeout(3000) }), reply]);
      const took = Date.now() - t0;
      // the check is still held at the gate: only a bridge that does not wait for it has answered by now
      assert.ok(took < 300, `served after ${took} ms while the check was held`);
    } finally { viewer.destroy(); probe.close(); }
  } finally {
    writeFileSync(gate, "");
    bridge.kill();
    await exited;
  }
});

test("a session process that survives SIGKILL keeps the bridge, and the rest of the shutdown goes on", { timeout: 30000 }, async () => {
  const [port] = await freePorts(1);
  const g = goggles();
  g.save(port, null);
  const bridge = spawn(BIN, ["--serve"], { env: { ...g.env, TG_LAUNCHED_BY: "menu", TG_TEST_STUCK_KIDS: "1" }, stdio: "ignore" });
  const exited = once(bridge, "exit");
  let viewer: ReturnType<typeof connect> | undefined;
  try {
    await g.until("startup", () => existsSync(g.ready));
    viewer = connect(port, loop);
    await once(viewer, "connect");
    await g.until("a session process", () => g.logText().includes("PC connected"));
    bridge.kill();
    await g.until("the bridge stopped serving", () => /session process\(es\) do not exit: staying/.test(g.logText()), 4000);
    assert.equal(bridge.exitCode, null, "the bridge, which holds bridge.lock, stays for the session process");
    const refused = connect(port, loop);
    try { await assert.rejects(once(refused, "connect"), { code: "ECONNREFUSED" }); } finally { refused.destroy(); }
    assert.match(g.logText(), /does not exit: killed/);
    assert.equal((await exited)[0], 0, g.logText());
    assert.match(g.logText(), /the last session process is gone/);
  } finally {
    viewer?.destroy();
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill("SIGKILL");
    await exited;
  }
});

test("the drone source keeps its average rate with at most one frame of burst and stops without the fallback", () => {
  assert.equal(execFileSync(DRONE, { timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(), "drone source ok");
});
