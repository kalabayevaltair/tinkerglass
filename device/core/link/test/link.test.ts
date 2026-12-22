// Host tests for the link (core.link): the host build (-DTG_HOST: paths under $TG_ROOT) with
// fifos as its endpoint files, or with --socket on an abstract socket (as a host runs it over ADB), the
// TypeScript client of host/core/src/link.ts as the host (so they also check ts-proto's code
// against the nanopb code), and the test playing core.menu (it takes the launch requests in
// run/menu/ and starts the app).
// Run: pnpm test (or tsx --test device/core/link/test/link.test.ts); Linux and a C compiler (mkfifo, /proc; skipped elsewhere).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, utimesSync, chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, statfsSync, symlinkSync, unlinkSync, writeFileSync, type ReadStream, type WriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { fileURLToPath } from "node:url";
import { buildHostLink, buildHostTgd, fakeMem, MEM_B } from "../../../runtime/tgd/test/hostbuild.ts";
import { BootMode, ClientMessage, Code, ControlLink, FILE_CHUNK, FRAME_HEADER, FrameReader, LinkError, PROTOCOL, PowerAction, SessionMode, Role, ServerMessage, Topic, UsbAction, frame, settings, type LinkEvent, type Pipe } from "../../../../host/core/src/link.ts";
import { LinkGoggles } from "../../../../host/core/src/goggles.ts";
import { readyLine, socketPipe } from "../../../../host/cli/src/adb.ts";
import { connect as netConnect, createServer, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { killAll, tmpDir } from "../../../../host/leftovers.ts";
import { fromLink, isHealthy } from "../../../../host/core/src/tgd.ts";
import { device, firmware } from "../../../../host/core/src/contract.ts";

const { after, before, describe, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BIN = tmpDir("link-bin-");
const LINK = join(BIN, "tinkerglass_link");
const TGD = join(BIN, "tgd");
// the apps: our own programs, compiled here. Not copies of sleep/true: where coreutils is one
// multi-call binary (uutils, Ubuntu 26.04) a copy named "app" is neither.
const APPS = { demo: join(BIN, "sleeper"), quick: join(BIN, "exiter") };
const MOD_STREAM = join(BIN, "mod_stream");
const APP_SRC = {
  // a second argument "worker": also a child running this same program, as a network Screen Cast session is
  demo: "#include <stdlib.h>\n#include <unistd.h>\nint main(int c, char **v) { if (c > 2 && fork() == 0) { sleep(30); _exit(0); } sleep(c > 1 ? (unsigned)atoi(v[1]) : 30); return 0; }\n",
  quick: "int main(void) { return 0; }\n",
};
const procs: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 5000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(20); }
  throw new Error(`timed out waiting for ${what}`);
}

before(() => {
  buildHostLink(REPO, LINK);
  buildHostTgd(REPO, TGD);
  for (const [m, out] of Object.entries(APPS)) {
    writeFileSync(`${out}.c`, APP_SRC[m as keyof typeof APPS]);
    execFileSync("cc", ["-O1", "-o", out, `${out}.c`], { stdio: "inherit" });
  }
  execFileSync("cc", ["-O1", "-Wall", "-Werror", "-I", join(REPO, "device/sdk"), "-o", MOD_STREAM,
    join(REPO, "device/core/link/test/mod_stream.c"), "-lpthread"], { stdio: "inherit" });
});
after(async () => {
  await killAll(procs);
  rmSync(BIN, { recursive: true, force: true });
});

interface Root { dir: string; version: string; run: string; env: NodeJS.ProcessEnv; menu?: NodeJS.Timeout }

const MENU = [
  // <id> <priority> <label> <subtitle> <icon> <run> <args>
  "demo.app\t100\tDemo\tA demo\t\tmods/demo/bin/app\t-b",
  "quick.app\t90\tQuick\t\t\tmods/quick/bin/app\t",
  "core.settings.app\t80\tSettings\t\t\tcore/bin/settings\t",
];

// the most that a manifest allows: 16 options of 60 characters
const LOOKS = Array.from({ length: 16 }, (_, i) => `look ${String(i + 1).padStart(2, "0")} `.padEnd(60, "x"));

// what the install writes to manifests/<id>.json: compact JSON, any field passed through
const MANIFEST_MAX = device.limits.mod_manifest_max;
const MANIFESTS = {
  demo: { schema: 2, id: "demo", name: "Demo", config: { colour: { type: "enum", label: "Colour", default: "teal", options: ["teal", "amber", "ink"], help: "The tint" } } },
  quick: { schema: 2, id: "quick", name: "Quick", future: { anything: [1, 2] } },
};

const SETTINGS = [
  "tinkerglass-settings\t1",
  "mod\tdemo\tDemo",
  "enum\tdemo\tcolour\tteal\tColour\tteal|amber|ink",
  "live\tdemo\tcolour",
  "int\tdemo\tvolume\t100\tVolume\t10|200|10|%",
  "live\tdemo\tvolume",
  "bool\tdemo\tfast\t0\tFast",
  "string\tdemo\tname\tgoggles\tName",
  "mod\tquick\tQuick",
  "bool\tquick\ton\t1\tOn",
  `enum\tquick\tlook\t${LOOKS[0]}\tLook\t${LOOKS.join("|")}`,
];

function makeRoot(): Root {
  const dir = realpathSync(tmpDir("link-"));
  const version = join(dir, "vendor/tinkerglass/v1-test");
  const run = join(dir, "data/tinkerglass/run");
  for (const d of ["menu", "link", "demo", "quick"]) mkdirSync(join(run, d), { recursive: true });
  mkdirSync(join(dir, "data/tinkerglass/log"), { recursive: true });
  fakeMem(dir, { [MEM_B]: 0x01000000 });   // a permissive kernel: the mode reads 0
  for (const f of ["tgc0", "tgc1"]) {
    mkdirSync(join(dir, "dev/usb-ffs", f), { recursive: true });
    for (const ep of ["ep1", "ep2"]) execFileSync("mkfifo", [join(dir, "dev/usb-ffs", f, ep)]);
  }
  // the apps, copied per root (their /proc/<pid>/exe is the copy): demo sleeps, quick exits at once
  for (const [m, bin] of Object.entries(APPS)) {
    mkdirSync(join(version, "mods", m, "bin"), { recursive: true });
    copyFileSync(bin, join(version, "mods", m, "bin/app"));
    execFileSync("chmod", ["755", join(version, "mods", m, "bin/app")]);
  }
  writeFileSync(join(version, "menu"), MENU.join("\n") + "\n");
  writeFileSync(join(version, "settings"), SETTINGS.join("\n") + "\n");
  mkdirSync(join(version, "manifests"));
  for (const [id, m] of Object.entries(MANIFESTS)) writeFileSync(join(version, "manifests", `${id}.json`), JSON.stringify(m));
  symlinkSync("v1-test", join(dir, "vendor/tinkerglass/current"));   // a bare dir name, as tgd writes it
  mkdirSync(join(dir, "data/tinkerglass/config"), { recursive: true });
  mkdirSync(join(dir, "data/tinkerglass/state"), { recursive: true });
  writeFileSync(join(run, "session"), "mode=boot tgd=1 ui=2 started=3 healthy=1 dir=v1-test\n");
  return { dir, version, run, env: { ...process.env, TG_ROOT: dir } };
}

/** The session's lock, held as tgd start holds it; one process (flock's command would be a
 *  child that killing flock leaves running). */
async function holdSession(r: Root) {
  const lock = join(r.run, "session.lock");
  procs.push(spawn("sh", ["-c", 'exec 9>"$1" && flock -x 9 && exec sleep 30', "sh", lock], { stdio: "ignore" }));
  const held = () => { try { execFileSync("flock", ["-xn", lock, "true"]); return false; } catch { return true; } };
  await until(held, 2000, "the session lock");
}

function startLink(r: Root): ChildProcess {
  const p = spawn(LINK, [r.version], { env: r.env, stdio: "ignore" });
  procs.push(p);
  return p;
}

/** core.menu's part: take each request (claimed by renaming it, tg_request.h), start the app;
 *  `ready` after readyMs (demo writes it). */
function playMenu(r: Root, opts: { readyMs?: number; startMs?: number; onRequest?: () => void } = {}): string[] {
  const lines: string[] = [];
  const dir = join(r.run, "menu");
  r.menu = setInterval(() => {
    for (const name of readdirSync(dir).filter((f) => f.startsWith("launch-"))) {
      const taken = join(dir, `.taken-${name}`);
      renameSync(join(dir, name), taken);
      const line = readFileSync(taken, "utf8").trim();
      unlinkSync(taken);
      lines.push(line);
      opts.onRequest?.();
      const mod = line.split(" ")[0].split(".")[0];
      setTimeout(() => {
        const app = spawn(join(r.version, "mods", mod, "bin/app"), ["30"], { stdio: "ignore", detached: true });
        procs.push(app);
        if (mod === "demo" && opts.readyMs !== undefined)
          setTimeout(() => writeFileSync(join(r.run, "demo/ready"), `${app.pid}
`), opts.readyMs);
      }, opts.startMs ?? 0);
    }
  }, 20);
  return lines;
}

function cleanup(r: Root) {
  if (r.menu) clearInterval(r.menu);
}

/** The host end of one control interface: write frames into ep1, read ep2. */
function fifoPipe(r: Root, n: 0 | 1): Pipe & { raw(b: Uint8Array): void; pause(): void; resume(): void } {
  const dir = join(r.dir, "dev/usb-ffs", `tgc${n}`);
  const w: WriteStream = createWriteStream(join(dir, "ep1"));
  const rd: ReadStream = createReadStream(join(dir, "ep2"));
  const chunks: Buffer[] = [];
  let wake: (() => void) | null = null;
  rd.on("data", (c) => { chunks.push(c as Buffer); wake?.(); });
  return {
    raw: (b) => { w.write(b); },
    send: async (b) => { await new Promise<void>((ok, fail) => w.write(b, (e) => (e ? fail(e) : ok()))); },
    recv: async () => {
      while (!chunks.length) await new Promise<void>((ok) => { wake = ok; });
      wake = null;
      return new Uint8Array(chunks.shift()!);
    },
    close: async () => { w.end(); rd.destroy(); },
    pause: () => { rd.pause(); },
    resume: () => { rd.resume(); },
  };
}

async function connect(r: Root, n: 0 | 1 = 1): Promise<ControlLink & { fifo: ReturnType<typeof fifoPipe> }> {
  const pipe = fifoPipe(r, n);
  const link = new ControlLink(pipe) as ControlLink & { fifo: ReturnType<typeof fifoPipe> };
  link.fifo = pipe;
  return link;
}

// a timeout for the suite (~10 s): a read on a fifo waits for ever, so a broken link would hang the run
describe("core.link", { timeout: 60_000 }, () => {
  test("hello on either interface: the same server, the same answer", async () => {
    const r = makeRoot();
    startLink(r);
    for (const n of [0, 1] as const) {
      const l = await connect(r, n);
      const w = await l.hello(Role.PC_APP, "test 1.0", 4000);
      assert.deepEqual(w, { protocol: PROTOCOL, version: "test" });
      await l.close();
    }
    assert.match(readFileSync(join(r.dir, "data/tinkerglass/log/tinkerglass.log"), "utf8"), /link 1: hello from "test 1.0" \(role 2, protocol 2\)/);
  });

  test("status on both interfaces at once: each reads the index on its own", async () => {
    const r = makeRoot();
    writeFileSync(join(r.version, "index"), ["tinkerglass-index 1", "version 1.0", "id 0badc0de", `sdk ${device.sdk}`,
      `file bin/tgd 0755 exec ${SHA0} 0`, ...["lib/loader.so", ...Array.from({ length: 200 }, (_, i) => `lib/f${i}.so`)].map((f) => `file ${f} 0644 lib ${SHA0} 0`), "preload lib/loader.so",
      "mod core.link 1.1.0 core", "mod demo 2.0.0 mod", "dir demo", ""].join("\n"));
    const p = startLink(r);
    const links = [await connect(r, 0), await connect(r, 1)];
    for (const l of links) await l.hello(Role.CLI, "test", 4000);
    await Promise.all(links.map(async (l) => {
      for (let i = 0; i < 150; i++) { const s = (await l.status()).tgdStatus; assert.equal(s?.version, "1.0", s?.indexError); }
    }));
    assert.equal(p.exitCode, null, "still running");
    for (const l of links) await l.close();
  });

  test("status: version, session, the installed apps and which of them run", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.CLI, "test", 4000);
    const app = spawn(join(r.version, "mods/demo/bin/app"), ["30"], { stdio: "ignore" });
    procs.push(app);
    writeFileSync(join(r.run, "demo/ready"), `${app.pid}\n`);
    await holdSession(r);
    await sleep(100);
    const s = await l.status();
    assert.equal(s.version, "test");
    const t = fromLink(s.tgdStatus!);
    assert.ok(t.ok && t.session.info?.mode === SessionMode.BOOT && isHealthy(t), JSON.stringify(t));
    assert.deepEqual(s.apps.map((a) => a.entry), ["demo.app", "quick.app", "core.settings.app"]);
    assert.deepEqual(s.apps[0], { entry: "demo.app", label: "Demo", pid: app.pid, ready: true });
    assert.equal(s.apps[1].pid, 0);
    app.kill("SIGKILL");
    await l.close();
  });

  test("launch: through the menu's request, waits for ready, answers with the pid", async () => {
    const r = makeRoot();
    startLink(r);
    const lines = playMenu(r, { readyMs: 300 });
    try {
      const l = await connect(r);
      await l.hello(Role.PC_APP, "test", 4000);
      const t0 = performance.now();            // monotonic: the wall clock may be adjusted meanwhile
      const res = await l.launch({ entry: "demo", args: ["-1", "-x"], replace: true, readyTimeoutMs: 5000 });
      assert.equal(res.code, Code.OK);
      assert.equal(res.ready, true);
      assert.ok(performance.now() - t0 >= 250, "answered after ready, not at the start");
      assert.deepEqual(lines, ["demo.app -1 -x"], "the mod id resolves to its entry; args after it");
      assert.equal(readFileSync(join(r.run, "demo/ready"), "utf8").trim(), String(res.pid));

      // running: without replace the answer says so; with replace it starts again (the app takes over)
      const again = await l.launch({ entry: "demo.app", readyTimeoutMs: 1000 });
      assert.equal(again.code, Code.ALREADY_RUNNING);
      assert.equal(again.pid, res.pid);
      assert.equal(again.ready, true);
      const replaced = await l.launch({ entry: "demo.app", replace: true, readyTimeoutMs: 5000 });
      assert.equal(replaced.code, Code.OK);
      assert.notEqual(replaced.pid, res.pid, "a new process, not the old one's ready marker");
      await l.close();
    } finally { cleanup(r); }
  });

  test("launch over a running app: its workers are not the app (the old one leaving, the new one not yet there)", async () => {
    const r = makeRoot();
    startLink(r);
    const old = spawn(join(r.version, "mods/demo/bin/app"), ["30", "worker"], { stdio: "ignore", detached: true });
    procs.push(old);
    const children = `/proc/${old.pid}/task/${old.pid}/children`;
    await until(() => existsSync(children) && readFileSync(children, "utf8").trim() !== "", 5000, "the old app's worker");
    const worker = Number(readFileSync(children, "utf8").trim().split(" ")[0]);
    writeFileSync(join(r.run, "demo/ready"), `${old.pid}\n`);
    // the menu takes the request: the old app stops its worker at 100 ms and leaves at 200 ms, the new app comes at 500 ms
    playMenu(r, { readyMs: 100, startMs: 500, onRequest: () => {
      setTimeout(() => process.kill(worker, "SIGKILL"), 100);
      setTimeout(() => process.kill(old.pid!, "SIGKILL"), 200);
    } });
    try {
      const l = await connect(r);
      await l.hello(Role.PC_APP, "test", 4000);
      const res = await l.launch({ entry: "demo.app", replace: true, readyTimeoutMs: 5000 });
      assert.equal(res.code, Code.OK, "a worker that left is not a start that failed");
      assert.equal(res.ready, true);
      assert.notEqual(res.pid, old.pid);
      assert.notEqual(res.pid, worker);
      assert.equal(readFileSync(join(r.run, "demo/ready"), "utf8").trim(), String(res.pid));
      await l.close();
    } finally { cleanup(r); }
  });

  test("launch errors: unknown entry, bad argument, no menu, exits at start, never ready", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.PC_APP, "test", 4000);
    const code = async (p: Promise<unknown>) => { try { await p; return -1; } catch (e) { return (e as LinkError).code; } };
    assert.equal(await code(l.launch({ entry: "nope" })), Code.NOT_INSTALLED);
    assert.equal(await code(l.launch({ entry: "demo", args: ["a b"] })), Code.INVALID);
    assert.equal(await code(l.launch({ entry: "" })), Code.INVALID);
    assert.equal(await code(l.launch({ entry: "demo", readyTimeoutMs: 1000 })), Code.NO_UI, "nobody takes the request");
    assert.deepEqual(readdirSync(join(r.run, "menu")), [], "an untaken request is withdrawn, nothing else left");
    playMenu(r);                                   // demo never writes ready
    try {
      assert.equal(await code(l.launch({ entry: "quick", readyTimeoutMs: 2000 })), Code.FAILED);
      assert.equal(await code(l.launch({ entry: "demo", replace: true, readyTimeoutMs: 400 })), Code.TIMEOUT);
      const started = await l.launch({ entry: "quick" });   // no wait: answered once it started
      assert.equal(started.code, Code.OK);
    } catch (e) {
      // `true` may be gone before the link sees it: then it is FAILED, which is right too
      assert.equal((e as LinkError).code, Code.FAILED);
    } finally { cleanup(r); }
    await l.close();
  });

  test("unknown requests, broken frames and a client that went away", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    const status = (id: number) => frame(ClientMessage.encode({ body: { $case: "request", value: { id, body: { $case: "status", value: {} } } } }).finish());
    const next = messages(l.fifo);
    // before Hello (a client that kept its connection across a new server): told once to
    // reconnect, not served
    l.fifo.raw(status(3));
    const told = await next();
    assert.ok(told?.$case === "event" && told.value.body?.$case === "closing" && /say Hello first/.test(told.value.body.value.reason), JSON.stringify(told));
    l.fifo.raw(status(4));
    l.fifo.raw(hello(PROTOCOL, "raw"));
    assert.equal((await next())?.$case, "welcome", "no answer and no second Closing before Hello");
    l.fifo.raw(Uint8Array.from([0x58, 1, 0, 0, 0, 0, 0, 0]));         // not 'T'
    await sleep(100);
    l.fifo.raw(frame(Uint8Array.from([0x12, 0x05, 0x08, 0x07, 0xf2, 0x01, 0x00])));   // Request{id 7, field 30: unknown}
    // the unknown request is answered; read it raw
    const got = await l.fifo.recv();
    assert.equal(got[0], 0x54);
    const body = got.subarray(FRAME_HEADER);
    assert.deepEqual([...body.subarray(0, 2)], [0x12, body.length - 2], "a Response");
    assert.ok(Buffer.from(body).includes(Buffer.from([0x08, 0x07, 0x10, 0x01])), "id 7, CODE_UNKNOWN_REQUEST");
    await l.close();
    // the next client gets a fresh start
    await sleep(700);
    const l2 = await connect(r);
    assert.equal((await l2.hello(Role.WEB_APP, "again", 4000)).version, "test");
    await l2.close();
  });

  test("settings: all that a manifest allows, read and written in one request", async () => {
    const r = makeRoot();
    const keys = Array.from({ length: device.limits.settings_fields }, (_, i) => `k${String(i + 1).padStart(2, "0")}`);
    writeFileSync(join(r.version, "settings"), [...SETTINGS, "mod\tmany\tMany", ...keys.map((k) => `bool\tmany\t${k}\t0\t${k}`)].join("\n") + "\n");
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.CLI, "test", 4000);
    const all = (v: string) => Object.fromEntries(keys.map((k) => [k, v]));
    assert.deepEqual(settings((await l.getConfig("many")).mods[0].values), all("0"));
    assert.deepEqual(settings((await l.setConfig("many", all("1"), false)).values), all("1"));
    assert.deepEqual(settings((await l.getConfig("many")).mods[0].values), all("1"));
    await l.close();
  });

  test("settings: defaults from the schema, values checked, merged key by key, other lines kept", async () => {
    const r = makeRoot();
    await holdSession(r);                          // a reload needs a session to do it
    startLink(r);
    const conf = join(r.dir, "data/tinkerglass/config/demo.conf");
    writeFileSync(conf, "colour=amber\nlegacy=1\n");
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const config = async (mod?: string) => Object.fromEntries((await l.getConfig(mod)).mods.map((m) => [m.mod, settings(m.values)]));
    assert.deepEqual(await config("demo"), { demo: { colour: "amber", volume: "100", fast: "0", name: "goggles" } });
    assert.deepEqual(Object.keys(await config()), ["demo", "quick"], "every mod with settings");
    // live keys: no reload; a bad choice and an out-of-range number are corrected
    let set = await l.setConfig("demo", { colour: "purple", volume: "500" }, true);
    assert.deepEqual({ ...set, values: settings(set.values) }, { values: { colour: "teal", volume: "200" }, reloadNeeded: false, reloading: false });
    assert.equal(readFileSync(conf, "utf8"), "colour=teal\nlegacy=1\nvolume=200\n", "merged, the unknown line kept");
    // a key that is not live: a reload, requested with apply
    set = await l.setConfig("demo", { fast: "true" }, true);
    assert.deepEqual({ ...set, values: settings(set.values) }, { values: { fast: "1" }, reloadNeeded: true, reloading: true });
    assert.ok(existsSync(join(r.run, "reload.req")), "tgd's reload request");
    unlinkSync(join(r.run, "reload.req"));
    set = await l.setConfig("demo", { fast: "1" }, true);
    assert.equal(set.reloadNeeded, false, "the same value again changes nothing");
    await assert.rejects(l.setConfig("demo", { nope: "1" }, false), (e: LinkError) => e.code === Code.NOT_FOUND && /no setting "nope"/.test(e.message));
    await assert.rejects(l.getConfig("ghost"), (e: LinkError) => e.code === Code.NOT_FOUND);
    await l.reload();
    assert.ok(existsSync(join(r.run, "reload.req")));
    const demo = await l.getManifest("demo");
    assert.equal(demo.mod, "demo");
    assert.equal(demo.manifest, JSON.stringify(MANIFESTS.demo), "the installed file as it is");
    assert.deepEqual(JSON.parse((await l.getManifest("quick")).manifest), MANIFESTS.quick, "fields the goggles don't know pass through");
    await assert.rejects(l.getManifest("ghost"), (e: LinkError) => e.code === Code.NOT_FOUND && /reinstall/.test(e.message));
    await assert.rejects(l.getManifest("../demo"), (e: LinkError) => e.code === Code.INVALID, "an id, not a path");
    writeFileSync(join(r.version, "manifests/demo.json"), "x".repeat(MANIFEST_MAX + 1));
    await assert.rejects(l.getManifest("demo"), (e: LinkError) => e.code === Code.IO, "longer than the limit");
    writeFileSync(join(r.version, "manifests/demo.json"), "x".repeat(MANIFEST_MAX));
    assert.equal((await l.getManifest("demo")).manifest.length, MANIFEST_MAX, "exactly the limit fits one answer");
    set = await l.setConfig("quick", { look: LOOKS[15] }, false);
    assert.equal(settings(set.values).look, LOOKS[15], "the last option is a valid choice, not replaced by the default");
    await l.close();
  });

  test("power: tgd's power request for the session; an action and a session are needed", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    const req = join(r.run, "power.req");
    const next = messages(l.fifo);
    l.fifo.raw(hello(PROTOCOL, "raw"));
    assert.equal((await next())?.$case, "welcome");
    l.fifo.raw(frame(ClientMessage.encode({ body: { $case: "request", value: { id: 9, body: { $case: "power", value: { action: PowerAction.UNSPECIFIED } } } } }).finish()));
    const bad = await next();
    assert.ok(bad?.$case === "response" && bad.value.id === 9 && bad.value.code === Code.INVALID, "no action");
    assert.ok(!existsSync(req));
    await l.hello(Role.WEB_APP, "test", 4000);
    await assert.rejects(l.power(false), (e: LinkError) => e.code === Code.NO_UI && /no session runs/.test(e.message));
    assert.ok(!existsSync(req), "nobody would take it");
    await holdSession(r);
    // the request goes once the answer is out: the session stops this server on its way
    await l.power(false);
    await until(() => existsSync(req), 2000, "the power request");
    assert.equal(readFileSync(req, "utf8"), "reboot\n");
    unlinkSync(req);
    await l.power(true);
    await until(() => existsSync(req), 2000, "the power request");
    assert.equal(readFileSync(req, "utf8"), "off\n", "as `tgd power off` writes it");
    unlinkSync(req);
    // a request that cannot be written is not answered OK (a directory where its file belongs:
    // unlike a read-only run dir that also fails as root, as the test container runs)
    const blocked = join(r.run, "power.req.link");
    mkdirSync(blocked);
    try {
      await assert.rejects(l.power(false), (e: LinkError) => e.code === Code.IO && /cannot write the power request/.test(e.message));
    } finally { rmSync(blocked, { recursive: true, force: true }); }
    assert.ok(!existsSync(req));
    await l.close();
  });

  test("power: one request at a time across the links (BUSY while another one is on its way)", async () => {
    const r = makeRoot();
    startLink(r);
    await holdSession(r);
    const [a, b] = [await connect(r, 0), await connect(r, 1)];
    for (const l of [a, b]) await l.hello(Role.CLI, "test", 4000);
    const req = join(r.run, "power.req");
    // a's writer blocks on a command's output, so its reboot is prepared, not answered or published
    const pidFile = join(r.dir, "yes.pid");
    a.shellExec(`echo $$ > ${pidFile}; exec yes`, 5000).catch(() => {});
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), 3000, "the command to start");
    a.fifo.pause();
    await sleep(300);
    const reboot = a.power(false);
    await until(() => existsSync(join(r.run, "power.req.link")), 2000, "the prepared reboot");
    await assert.rejects(b.power(true), (e: LinkError) => e.code === Code.BUSY && /another power request/.test(e.message));
    assert.ok(!existsSync(req));
    a.fifo.resume();
    await reboot;
    await until(() => existsSync(req), 2000, "the power request");
    assert.equal(readFileSync(req, "utf8"), "reboot\n", "the first one, not replaced by the other link's");
    unlinkSync(req);
    await b.power(true);
    await until(() => existsSync(req), 2000, "the power request");
    assert.equal(readFileSync(req, "utf8"), "off\n", "free again once the first one is out");
    for (const l of [a, b]) await l.close();
  });

  test("files: read pieces (from the end too), write whole files in pieces, delete; /system and /vendor refused", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const big = Uint8Array.from({ length: FILE_CHUNK * 2 + 100 }, (_, i) => i % 251);
    const path = "/data/tinkerglass/data/demo/pic.jpg";
    await l.writeFile(path, big);
    const real = join(r.dir, path);
    assert.deepEqual(new Uint8Array(readFileSync(real)), big);
    assert.ok(!existsSync(`${real}.part`), "renamed into place");
    assert.deepEqual(await l.readWhole(path), big);
    const end = await l.readFile(path, -10);
    assert.deepEqual([end.size, end.offset, end.data.length], [big.length, big.length - 10, 10]);
    assert.equal((await l.readFile("/data/nothing/here")).exists, false);
    await l.writeFile("/data/tinkerglass/data/demo/empty", new Uint8Array());
    assert.equal(readFileSync(join(r.dir, "data/tinkerglass/data/demo/empty")).length, 0);
    await l.removeFile(path);
    assert.ok(!existsSync(real));
    await assert.rejects(l.writeFile("/vendor/tinkerglass/x", new Uint8Array([1])), (e: LinkError) => e.code === Code.DENIED);
    await assert.rejects(l.writeFile("/system/etc/x", new Uint8Array([1])), (e: LinkError) => e.code === Code.DENIED);
    await assert.rejects(l.readFile("relative/path"), (e: LinkError) => e.code === Code.INVALID);
    await assert.rejects(l.writeFile("/data/../vendor/x", new Uint8Array([1])), (e: LinkError) => e.code === Code.INVALID);
    for (const sneaky of ["//system/etc/x", "/data//x", "//vendor/tinkerglass/x", "/data/x/"])
      await assert.rejects(l.writeFile(sneaky, new Uint8Array([1])), (e: LinkError) => e.code === Code.INVALID, sneaky);
    assert.ok(!existsSync(join(r.dir, "system/etc/x")) && !existsSync(join(r.dir, "vendor/tinkerglass/x")));
    // "/" as the one block device among others: statvfs of the path it names (not the temp
    // folder: a space in its path would split the mounts line)
    mkdirSync(join(r.dir, "proc"));
    writeFileSync(join(r.dir, "proc/mounts"), "tmpfs /dev tmpfs rw 0 0\n/dev/block/test / ext4 rw 0 0\nproc /proc proc rw 0 0\n");
    const fs = statfsSync("/"), kb = (n: number) => Math.floor(n * fs.bsize / 1024);
    const [mount, ...more] = await l.diskUsage();
    assert.deepEqual([mount?.device, mount?.path, mount?.totalKb, more.length], ["/dev/block/test", "/", kb(fs.blocks), 0]);
    assert.ok(mount.usedKb <= mount.totalKb && mount.availKb <= mount.totalKb, JSON.stringify(mount));
    await l.close();
  });

  test("the web app's view: tgd's status, the log's last lines across its rotation, memory", async () => {
    const r = makeRoot();
    startLink(r);
    const log = join(r.dir, "data/tinkerglass/log/tinkerglass.log");
    await until(() => existsSync(log), 3000, "the link's first log line");
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const g = new LinkGoggles(l, "usb");
    assert.equal((await g.status())?.index_error, "cannot open index", "a version without an index: tgd's status says so");
    const lines = (n: number, from: number) => Array.from({ length: n }, (_, i) => `line ${from + i} ${"x".repeat(80)}`).join("\n") + "\n";
    writeFileSync(`${log}.1`, lines(300, 0));
    writeFileSync(log, lines(200, 300));
    const tail = (await g.log(250)).split("\n");
    assert.equal(tail.length, 250);
    assert.match(tail[0], /^line 250 /);
    assert.match(tail.at(-1)!, /^line 499 /);
    assert.equal(await g.tail("/data/none.log", 5), "");
    assert.ok((await g.systemInfo()).memory, "/proc/meminfo over the link");
    // a /proc file reports size 0: read past the first piece, to its end
    const smaps = (await l.readWhole("/proc/self/smaps"))!;
    assert.ok(smaps.length > FILE_CHUNK, `${smaps.length} bytes of smaps`);
    await l.close();
  });

  test("tgd's status arrives typed, the same as `tgd status` says in its text", async () => {
    const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const r = makeRoot();
    // `tgd status`: one "name: value" line per field, for people
    const text = () => Object.fromEntries(execFileSync(TGD, ["status"], { env: r.env, encoding: "utf8" }).trim().split("\n")
      .map((l) => /^([a-z_]+): (.*)$/.exec(l)).filter((m) => !!m).map((m) => [m[1], m[2]]));
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const current = join(r.dir, "vendor/tinkerglass/current");
    unlinkSync(current);
    const none = fromLink((await l.status()).tgdStatus!);
    assert.ok(!none.installed && !("index_error" in none), JSON.stringify(none));
    assert.equal(text().installed, "no", "nothing installed");
    symlinkSync("v1-test", current);
    const broken = fromLink((await l.status()).tgdStatus!);
    assert.ok(broken.index_error && text().index_error === broken.index_error, "an index that does not load");
    // installed, a previous version, a crash, a battery below 0 °C (a negative int32)
    writeFileSync(join(r.version, "index"), ["tinkerglass-index 1", "version 1.0", "id 0badc0de", `sdk ${device.sdk}`,
      ...["bin/tgd 0755 exec", "lib/loader.so 0644 lib"].map((f) => `file ${f} ${EMPTY_SHA} 0`), "preload lib/loader.so",
      "mod core.link 1.1.0 core", "mod demo 2.0.0 mod", "dir demo", ""].join("\n"));
    mkdirSync(join(r.dir, "vendor/tinkerglass/v0-old"));
    writeFileSync(join(r.dir, "data/tinkerglass/state/last_crash"), "then; suspect=demo\n");
    mkdirSync(join(r.dir, "blackbox/system"), { recursive: true });
    writeFileSync(join(r.dir, "blackbox/system/system.log"), "I DUSS7F  : 1,10,real_soc:42,bat_on_charge:0,temperature:-15,len:43\n");
    // a running session: run/session (makeRoot's, with the supervisor's version) and the loader's report
    writeFileSync(join(r.run, "session"), "mode=boot tgd=1 ui=2 started=3 healthy=1 dir=v1-test version=0.9.0\n");
    writeFileSync(join(r.run, "health"), "pid=2 loaded=2 expected=2 frames=-1 t=10\n");
    await holdSession(r);
    const s = fromLink((await l.status()).tgdStatus!), t = text();
    assert.ok(s.installed && s.other_versions.length === 1 && s.battery?.temp_c10 === -15 &&
      s.session.info?.mode === SessionMode.BOOT && s.session.info.tgdVersion === "0.9.0" && s.session.health?.frames === -1, JSON.stringify(s));
    assert.deepEqual([t.installed, t.version, t.other_versions, t.battery, t.last_crash],
      ["yes", s.version, s.other_versions.join(" "), "42%, -1.5 C", s.last_crash]);
    assert.equal(t.session, "boot, tgd 1 (0.9.0), ui 2, healthy, dir v1-test");
    assert.equal(t.health, "ui 2, 2 of 2 modules, -1 frames, 10 s");
    // the longest version dir an index allows: v<63-character version>-<id>
    const long = `v${"9".repeat(63)}-0badc0de`;
    mkdirSync(join(r.dir, "vendor/tinkerglass", long));
    writeFileSync(join(r.run, "session"), `mode=boot tgd=1 ui=2 started=3 healthy=1 dir=${long} version=0.9.0\n`);
    const st = fromLink((await l.status()).tgdStatus!);
    assert.equal(st.session.info?.dir, long);
    assert.ok(st.other_versions.includes(long), JSON.stringify(st.other_versions));
    await l.close();
  });

  test("changes run the installed tgd: its log lines as progress, its line as the answer; a stop over the interface answers first", async () => {
    const r = makeRoot();
    const calls = join(r.dir, "tgd.calls");
    mkdirSync(join(r.version, "bin"), { recursive: true });
    writeFileSync(join(r.version, "bin/tgd"), `#!/bin/sh\necho "$*" >> "${calls}"\necho "working on $1" >&2\n` +
      `case "$1" in rollback) echo "half way" >&2; echo "rolled back, but /vendor is NOT read-only"; exit 3;; esac\necho "done $1"\n`);
    execFileSync("chmod", ["755", join(r.version, "bin/tgd")]);
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.CLI, "test", 4000);
    const seen: [string, boolean][] = [];
    const rb = await l.rollback((step, writing) => seen.push([step, writing]));
    assert.equal(rb.code, Code.FAILED, "exit 3: partly done is not done");
    assert.equal(rb.message, "rolled back, but /vendor is NOT read-only");
    assert.deepEqual(seen, [["tgd rollback", true], ["working on rollback", true], ["half way", true]]);
    assert.deepEqual([rb.rolled?.swapped, rb.rolled?.current], [false, "v1-test"]);
    // the session this interface belongs to: the answer first, then tgd
    await holdSession(r);
    const stop = await l.stop();
    assert.equal(stop.ending, true);
    assert.match(stop.message, /this link closes with the session/);
    await until(() => existsSync(calls) && readFileSync(calls, "utf8").includes("stop\n"), 3000, "tgd stop after the answer");
    // never: the kill switch over tgd, then the stop (still answered first)
    const never = await l.setBoot(BootMode.NEVER);
    assert.equal(never.ending, true);
    await until(() => readFileSync(calls, "utf8").endsWith("safe on\nstop\n"), 3000, "safe on, then stop");
    // an uninstall's result has to reach the host: refused while the session runs, nothing run
    await assert.rejects(l.uninstall(false), (e: LinkError) => e.code === Code.NO_UI && /stop it first/.test(e.message));
    assert.ok(!readFileSync(calls, "utf8").includes("uninstall"));
    const usb = await l.usb();
    assert.deepEqual([usb.enabled, usb.active], [true, false]);
    await assert.rejects(l.usb(99 as UsbAction), (e: LinkError) => e.code === Code.INVALID && /unknown USB action 99/.test(e.message));
    await l.journal("from the test\nsecond line");
    assert.match(readFileSync(join(r.dir, "data/tinkerglass/log/tinkerglass.log"), "utf8"), /I journal\[\d+\] from the test second line\n/);
    const stage = await l.newStage();
    assert.match(stage, /^\/data\/tinkerglass\/tmp\/stage-[0-9a-f]{16}$/);
    assert.ok(existsSync(join(r.dir, stage)));
    await l.writeFile(`${stage}/files/gave-up`, new Uint8Array([1]));
    await l.discard(stage);
    assert.ok(!existsSync(join(r.dir, stage)), "a stage given up before Commit is removed");
    // only the exact name NewStage makes: another folder of the temp folder is never removed
    for (const other of ["not-a-stage", "stage-", "stage-tgd", "stage-0123456789abcdef0", "stage-0123456789ABCDEF", "stage-0123456789abcdef/x"]) {
      mkdirSync(join(r.dir, "data/tinkerglass/tmp", other), { recursive: true });
      await assert.rejects(l.discard(`/data/tinkerglass/tmp/${other}`), (e: LinkError) => e.code === Code.INVALID, other);
      assert.ok(existsSync(join(r.dir, "data/tinkerglass/tmp", other)), other);
    }
    await l.close();
  });

  test("commit: tgd's own line names the install when another commit replaced the shared receipt", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.CLI, "test", 4000);
    const st = await l.newStage();
    const cur = join(r.dir, "vendor/tinkerglass/current"), state = join(r.dir, "data/tinkerglass/state");
    const idf = join(r.dir, "want-id");
    mkdirSync(join(r.dir, st, "files/bin"), { recursive: true });
    const other = "b".repeat(32);
    writeFileSync(join(r.dir, st, "files/bin/tgd"),
      `#!/bin/sh\nfor a in "$@"; do [ "$prev" = "--id" ] && id=$a; prev=$a; done\necho "$id" > "${idf}"\n` +
      `ln -sfn v2-fake "${cur}"\necho "vendor $id v2-fake v1-test" > "${state}/install_id"\n` +
      // a later commit takes the shared receipt and current before this one's answer goes out
      `echo "vendor ${other} v3-other v2-fake" > "${state}/install_id"\nln -sfn v3-other "${cur}"\n` +
      `echo "installed v2-fake (install id $id, previous v1-test)"\n`);
    const res = await l.commit(st, false);
    assert.equal(res.code, Code.OK, res.message);
    assert.equal(res.committed?.dir, "v2-fake");
    assert.equal(res.committed?.installId, readFileSync(idf, "utf8").trim());
    assert.equal(res.committed?.previous, "v1-test");
    await l.close();
  });

  test("boot on from never: a failed safe off puts the kill switch back, and says when that fails too", async () => {
    const r = makeRoot();
    const calls = join(r.dir, "tgd.calls");
    mkdirSync(join(r.version, "bin"), { recursive: true });
    writeFileSync(join(r.version, "bin/tgd"), `#!/bin/sh\necho "$*" >> "${calls}"\n` +
      `case "$1 $2" in "safe off") echo "kill switch off, but the boot trigger could not be planted"; exit 1;; "safe on") echo "cannot write state"; exit 1;; esac\necho "done $1"\n`);
    execFileSync("chmod", ["755", join(r.version, "bin/tgd")]);
    writeFileSync(join(r.dir, "data/tinkerglass/state/disabled"), "disabled\n");
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.CLI, "test", 4000);
    const on = await l.setBoot(BootMode.ON).then(() => assert.fail("boot on succeeded"), (e: LinkError) => e);
    assert.equal(on.code, Code.FAILED);
    assert.equal(on.message, "kill switch off, but the boot trigger could not be planted; the kill switch could not be put back: cannot write state");
    assert.equal(readFileSync(calls, "utf8"), "safe off\nsafe on\n", "no arm after the failed safe off");
    await l.close();
  });

  test("rolled: swapped only when tgd swapped, not when current changed for another reason", async () => {
    const r = makeRoot();
    const root = join(r.dir, "vendor/tinkerglass"), current = join(root, "current");
    const fake = `#!/bin/sh\ncase "$1" in rollback) ln -sfn v0-old "${current}"; echo "rolled back to v0-old, but /vendor is NOT read-only"; exit 3;;\n` +
      `revert) ln -sfn v2-other "${current}"; echo "a later install replaced it"; exit 1;; esac\n`;
    for (const dir of [r.version, join(root, "v0-old"), join(root, "v2-other")]) {
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(join(dir, "bin/tgd"), fake);
      execFileSync("chmod", ["755", join(dir, "bin/tgd")]);
    }
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.CLI, "test", 4000);
    const rb = await l.rollback();
    assert.deepEqual([rb.code, rb.rolled?.swapped, rb.rolled?.current], [Code.FAILED, true, "v0-old"], "exit 3: swapped, a later step failed");
    // a refused revert while another commit moved current (the fake does that)
    const rv = await l.revert("v0-old", "0123", "v1-test");
    assert.deepEqual([rv.code, rv.rolled?.swapped, rv.rolled?.current], [Code.FAILED, false, "v2-other"]);
    await l.close();
  });

  test("events: a subscriber hears of settings and status changes, between its answers", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const seen: LinkEvent[] = [];
    l.onEvent((e) => seen.push(e));
    await l.subscribe([Topic.STATUS, Topic.CONFIG]);
    await sleep(700);
    writeFileSync(join(r.dir, "data/tinkerglass/config/quick.conf"), "on=0\n");
    await until(() => seen.some((e) => e.$case === "config" && e.value.mod === "quick"), 3000, "the config event");
    writeFileSync(join(r.run, "session"), "mode=boot tgd=1 ui=5 started=4 healthy=0 dir=v1-test\n");
    await until(() => seen.some((e) => e.$case === "status"), 3000, "the status event");
    // answers still find their requests between events
    assert.equal(settings((await l.getConfig("quick")).mods[0].values).on, "0");
    await l.close();
  });

  test("log events: across a rotation, the old log's rest before the new log", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    let text = "";
    l.onEvent((e) => { if (e.$case === "log") text += e.value.text; });
    await l.subscribe([Topic.LOG]);
    await sleep(700);                                // the subscription's mark is taken
    const log = join(r.dir, "data/tinkerglass/log/tinkerglass.log");
    appendFileSync(log, "the old log's last line\n");
    renameSync(log, `${log}.1`);                     // as tgc_log rotates it
    writeFileSync(log, "the new log's first line\n");
    await until(() => text.includes("the new log's first line"), 3000, "the new log's line");
    assert.ok(text.includes("the old log's last line"), text);
    assert.ok(text.indexOf("the old log's last line") < text.indexOf("the new log's first line"), text);
    await l.close();
  });

  test("SIGTERM stops it while it waits in its endpoints", async () => {
    const r = makeRoot();
    const p = startLink(r);
    const log = join(r.dir, "data/tinkerglass/log/tinkerglass.log");
    await until(() => existsSync(log) && readFileSync(log, "utf8").includes("started"), 3000, "start");
    await sleep(200);
    const t0 = Date.now();
    p.kill("SIGTERM");
    await new Promise((ok) => p.on("exit", ok));
    assert.ok(Date.now() - t0 < 2500, "bounded");
    assert.equal(p.exitCode, 0);
  });

  test("stopping, it tells a greeted client to reconnect (Closing): requests fail at once, not at their timeout", async () => {
    const r = makeRoot();
    const p = startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const events: string[] = [];
    l.onEvent((e) => events.push(e.$case));
    p.kill("SIGTERM");
    await new Promise((ok) => p.on("exit", ok));
    await until(() => !!l.lost, 2000, "the link marked lost");
    assert.match(l.lost!.message, /the server stops/);
    assert.deepEqual(events, ["closing"]);
    const t0 = Date.now();
    await assert.rejects(l.status(5000), /control link is gone/);
    assert.ok(Date.now() - t0 < 500);
    await l.close();
  });

  test("one link at a time", async () => {
    const r = makeRoot();
    startLink(r);
    await sleep(200);
    const p2 = startLink(r);
    await new Promise((ok) => p2.on("exit", ok));
    assert.equal(p2.exitCode, 1);
  });
});

/** `tinkerglass_link --socket <name>` as a host runs it over ADB: started with a stdin kept open
 *  (the ADB shell), connected once it printed its line (socketPipe is tg's). */
async function startServer(r: Root, bin = LINK, env: NodeJS.ProcessEnv = {}) {
  const name = `tg-test-${randomBytes(8).toString("hex")}`;
  const p = spawn(bin, ["--socket", name], { env: { ...r.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(p);
  await readyLine(p, `listening ${name}`, 5000, "the server");
  const sock = netConnect({ path: `\0${name}` });
  await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
  return { p, name, sock, pipe: socketPipe(sock, p, "the server") };
}
const serverLink = async (r: Root, bin = LINK, env: NodeJS.ProcessEnv = {}) => {
  const s = await startServer(r, bin, env);
  return { p: s.p, link: new ControlLink(s.pipe) };
};
const exited = (p: ChildProcess) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise((ok) => p.on("exit", ok)));

/** The server's messages one by one, read raw (for what ControlLink would not hand on). */
function messages(pipe: Pipe) {
  const reader = new FrameReader(), queue: Uint8Array[] = [];
  return async () => {
    while (!queue.length) queue.push(...reader.push(await pipe.recv()).filter((f) => !f.channel).map((f) => f.payload));
    return ServerMessage.decode(queue.shift()!).body;
  };
}
const hello = (protocol: number, client: string) =>
  frame(ClientMessage.encode({ body: { $case: "hello", value: { role: Role.PC_APP, protocol, client } } }).finish());

const SHA0 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** An install as 0.1.1 or 0.3.0 left it: its data in /data/vendor/tinkerglass, SDK "1" in its index,
 *  run/session without dir=; a host's upload area already in the new data root (made before a commit). */
function oldRoot(version: "0.1.1" | "0.3.0"): Root {
  const dir = realpathSync(tmpDir("link-old-"));
  const name = `v${version}-0badc0de`, ver = join(dir, "vendor/tinkerglass", name), old = join(dir, "data/vendor/tinkerglass");
  mkdirSync(ver, { recursive: true });
  writeFileSync(join(ver, "index"), ["tinkerglass-index 1", `version ${version}`, "id 0badc0de", "sdk 1",
    ...["bin/tgd 0755 exec", "lib/loader.so 0644 lib", "boot.rc 0644 file"].map((f) => `file ${f} ${SHA0} 0`),
    "preload lib/loader.so", "mod core.menu 1.0.0 core", "mod background 1.0.0 mod", "dir background", "boot_rc boot.rc", ""].join("\n"));
  writeFileSync(join(ver, "settings"), "tinkerglass-settings 1\nmod\tbackground\tBackground\nstring\tbackground\timage\tnone\tImage\n");
  symlinkSync(name, join(dir, "vendor/tinkerglass/current"));
  fakeMem(dir, { [MEM_B]: 0x01000000 });   // permissive, as a host session left it
  for (const d of ["state", "run", "config", "log"]) mkdirSync(join(old, d), { recursive: true });
  writeFileSync(join(old, "state/armed"), "armed\n");
  writeFileSync(join(old, "state/attempts"), "1\n");
  writeFileSync(join(old, "run/session"), "mode=boot tgd=1 ui=2 started=3 healthy=1\n");
  writeFileSync(join(old, "config/background.conf"), "image=sky\n");
  writeFileSync(join(old, "log/tinkerglass.log"), `2026-01-01T00:00:00.000Z I tgd[1] boot: ${version}\n`);
  return { dir, version: ver, run: join(old, "run"), env: { ...process.env, TG_ROOT: dir } };
}

const linkLines = (r: Root) => readFileSync(join(r.dir, "data/tinkerglass/log/tinkerglass.log"), "utf8").split("\n").filter((l) => / link\[/.test(l));
const refused = (name: string) => new Promise<string>((ok) => {
  const c = netConnect({ path: `\0${name}` });
  c.once("connect", () => { c.destroy(); ok("connected"); });
  c.once("error", (e: NodeJS.ErrnoException) => ok(e.code ?? e.message));
});

describe("core.link --socket (the host's server over ADB)", { timeout: 60_000 }, () => {
  test("adbd's SIGHUP ends it while its client is connected, whichever thread takes the signal", async () => {
    const r = makeRoot();
    for (let i = 0; i < 3; i++) {
      const { p, link: l } = await serverLink(r);
      await l.hello(Role.CLI, "tg test", 4000);
      const t0 = Date.now();
      p.kill("SIGHUP");
      await exited(p);
      assert.ok(Date.now() - t0 < 1500, `ended after ${Date.now() - t0} ms`);
      await l.close().catch(() => {});
    }
  });

  test("a header that is not a frame ends the connection: the next frame's start is unknown", async () => {
    const r = makeRoot();
    const s = await startServer(r);
    const next = messages(s.pipe);
    await s.pipe.send(hello(PROTOCOL, "raw"));
    assert.equal((await next())?.$case, "welcome");
    await s.pipe.send(Uint8Array.from([0x54, 1, 0, 0, 0xff, 0xff, 0xff, 0x7f]));   // over the payload limit
    await exited(s.p);
    assert.ok(linkLines(r).some((l) => /adb: not a frame: ending the connection/.test(l)));
    s.sock.destroy();
  });

  test("the same requests and events on its socket, with nothing installed or a broken install; one log line; ends with the client", async () => {
    const r = makeRoot();
    const current = join(r.dir, "vendor/tinkerglass/current");
    unlinkSync(current);
    const { p, link: l } = await serverLink(r);
    assert.deepEqual(await l.hello(Role.CLI, "tg test", 4000), { protocol: PROTOCOL, version: "test" });
    const g = new LinkGoggles(l, "adb");
    assert.equal(await g.status(), null, "nothing installed");
    for (const req of [l.getConfig("demo"), l.getManifest("demo"), l.launch({ entry: "demo" })])
      await assert.rejects(req, (e: LinkError) => e.code === Code.NOT_INSTALLED && /tinkerglass is not installed/.test(e.message));
    await assert.rejects(l.reload(), (e: LinkError) => e.code === Code.NO_UI, "no session: nobody would reload");
    assert.ok(!existsSync(join(r.run, "reload.req")));
    // `current` is read at each request: an install made while the host is connected counts
    symlinkSync("v1-test", current);
    const broken = await g.status();
    assert.ok(broken && !broken.installed && broken.index_error, "a broken install is not \"nothing installed\"");
    assert.deepEqual(settings((await l.getConfig("demo")).mods[0].values), { colour: "teal", volume: "100", fast: "0", name: "goggles" });
    assert.deepEqual((await l.status()).apps.map((a) => a.entry), ["demo.app", "quick.app", "core.settings.app"]);
    // bytes as they are both ways (CR, LF, NUL, 0x1a): a socket carries frames, not text
    const bin = Uint8Array.from({ length: FILE_CHUNK + 333 }, (_, i) => [0x0d, 0x0a, 0x00, 0x1a, 0xff][i % 5] ^ (i >> 8 & 0xff));
    await l.writeFile("/data/tinkerglass/data/demo/raw.bin", bin);
    assert.deepEqual(await l.readWhole("/data/tinkerglass/data/demo/raw.bin"), bin);
    const seen: LinkEvent[] = [];
    l.onEvent((e) => seen.push(e));
    await l.subscribe([Topic.CONFIG]);
    await sleep(700);
    writeFileSync(join(r.dir, "data/tinkerglass/config/quick.conf"), "on=0\n");
    await until(() => seen.some((e) => e.$case === "config" && e.value.mod === "quick"), 3000, "the config event");
    assert.ok(existsSync(join(r.dir, "data/tinkerglass/tmp/.boot")), "the temp folder, through tgc_tmp_dir");
    const t0 = Date.now();
    await l.close();
    await exited(p);
    assert.equal(p.exitCode, 0);
    assert.ok(Date.now() - t0 < 3000, "ends when the client leaves");
    const lines = linkLines(r).filter((l) => !/ wrote \//.test(l));   // the write request's own line
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0], /adb: hello from "tg test" \(role 3, protocol \d+\)$/);
  });

  test("a stock boot whose mode cannot be read is switched before it serves", async () => {
    const r = makeRoot();
    fakeMem(r.dir, { [MEM_B]: 0x01000100 });   // a stock boot: enforcing
    const enforce = () => readFileSync(join(r.dir, "dev/mem"))[MEM_B + firmware.selinux_enforce_offset];
    assert.equal(enforce(), 1);
    const { link: l } = await serverLink(r, LINK, { TG_TEST_SELINUX_DENIED: "1" });
    await l.hello(Role.CLI, "tg test", 4000);
    assert.equal(enforce(), 0, "permissive before it served");
    assert.match(linkLines(r).join("\n"), /adb: SELinux permissive \(selinux_state at /);
    await l.close();
  });

  test("firmware without a known address: refused at once, without waiting for the switch", async () => {
    const r = makeRoot();
    fakeMem(r.dir, { [MEM_B]: 0x12345678 });   // no signature matches: nothing to write
    const p = spawn(LINK, ["--socket", `tg-test-${randomBytes(8).toString("hex")}`], { env: { ...r.env, TG_TEST_SELINUX_DENIED: "1" }, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(p);
    let out = "";
    p.stdout!.on("data", (b) => { out += b; });
    const t0 = Date.now();
    await new Promise((ok) => p.once("close", ok));   // after its output, unlike "exit"
    assert.equal(p.exitCode, 3);
    assert.equal(out, "enforcing\n");
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  });

  test("one client: a second is refused; the server ends when its client leaves, with the shell still open", async () => {
    const s = await startServer(makeRoot());
    const l = new ControlLink(s.pipe);
    await l.hello(Role.CLI, "tg test", 4000);
    assert.equal(await refused(s.name), "ECONNREFUSED");
    await l.diskUsage();   // the first client is still served
    s.sock.destroy();   // only the socket: stdin stays open
    const t0 = Date.now();
    await exited(s.p);
    assert.equal(s.p.exitCode, 0);
    assert.ok(Date.now() - t0 < 2000, `after ${Date.now() - t0} ms`);
  });

  test("the shell going away ends the server, connected or not, and fails what waits for it", async () => {
    const r = makeRoot();
    const s = await startServer(r);
    const l = new ControlLink(s.pipe);
    await l.hello(Role.CLI, "tg test", 4000);
    const pending = l.launch({ entry: "demo", readyTimeoutMs: 5000 });   // nobody takes it
    await sleep(200);
    const t0 = Date.now();
    s.p.stdin.end();
    await assert.rejects(pending, /control link is gone/);
    await exited(s.p);
    assert.ok(Date.now() - t0 < 2000, `after ${Date.now() - t0} ms`);
    // before a client connected: ends too, and says so
    const name = `tg-test-${randomBytes(8).toString("hex")}`;
    const p = spawn(LINK, ["--socket", name], { env: r.env, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(p);
    await readyLine(p, `listening ${name}`, 5000, "the server");
    p.stdin.end();
    await exited(p);
    assert.equal(p.exitCode, 1);
    assert.equal(await refused(name), "ECONNREFUSED", "nothing listens any more");
    assert.match(linkLines(r).at(-1)!, /adb: the host's shell closed before it connected$/);
    // adbd hangs up when the host's adb went away
    const name2 = `tg-test-${randomBytes(8).toString("hex")}`;
    const q = spawn(LINK, ["--socket", name2], { env: r.env, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(q);
    await readyLine(q, `listening ${name2}`, 5000, "the server");
    q.kill("SIGHUP");
    await exited(q);
    assert.equal(q.exitCode, 1);
    assert.equal(linkLines(r).filter((l) => /before it connected$/.test(l)).length, 2);
  });

  test("nobody connecting in time ends the server; a bad socket name is refused", async () => {
    const r = makeRoot();
    const name = `tg-test-${randomBytes(8).toString("hex")}`;
    const p = spawn(LINK, ["--socket", name], { env: r.env, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(p);
    await readyLine(p, `listening ${name}`, 5000, "the server");
    const t0 = Date.now();
    await exited(p);
    const took = Date.now() - t0;
    assert.equal(p.exitCode, 1);
    assert.ok(took > device.limits.link_accept_ms - 1000 && took < device.limits.link_accept_ms + 2000, `after ${took} ms`);
    assert.match(linkLines(r).at(-1)!, /adb: nobody connected in time$/);
    for (const bad of ["", "a b", "x/../y", "x".repeat(65)]) {
      const q = spawnSync(LINK, ["--socket", bad], { env: r.env, encoding: "utf8", input: "" });
      assert.equal(q.status, 2, bad);
      assert.match(q.stderr, /usage:/);
    }
  });

  test("a server that dies fails the requests waiting for it at once, not at their timeout", async () => {
    const r = makeRoot();
    const { p, link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const pending = l.launch({ entry: "demo", readyTimeoutMs: 5000 });   // nobody takes it: 2 s of waiting
    await sleep(200);
    const t0 = Date.now();
    p.kill("SIGKILL");
    await assert.rejects(pending, /control link is gone: the server (ended \(SIGKILL\)|closed the connection)/);
    assert.ok(Date.now() - t0 < 1000, `after ${Date.now() - t0} ms`);
    await assert.rejects(l.status(), /control link is gone/);
  });

  test("a Hello of another protocol gets the Welcome, then Closing with what to update, then nothing", async () => {
    const r = makeRoot();
    // on an interface: the client is told and ignored until its next Hello
    startLink(r);
    const usb = await connect(r, 1);
    const next = messages(usb.fifo);
    usb.fifo.raw(hello(PROTOCOL + 1, "eyepiece-pc 9.0"));
    assert.deepEqual(await next(), { $case: "welcome", value: { protocol: PROTOCOL, version: "test" } });
    const closing = await next();
    assert.ok(closing?.$case === "event" && closing.value.body?.$case === "closing", JSON.stringify(closing));
    assert.match(closing.value.body.value.reason, new RegExp(`speaks control protocol ${PROTOCOL}, "eyepiece-pc 9\\.0" speaks ${PROTOCOL + 1}: update tinkerglass on the goggles`));
    usb.fifo.raw(frame(ClientMessage.encode({ body: { $case: "request", value: { id: 5, body: { $case: "status", value: {} } } } }).finish()));
    const nothing = await Promise.race([next().then(() => "answered"), sleep(600).then(() => "nothing")]);
    assert.equal(nothing, "nothing", "no request is served after the refusal");
    // a subsequent client with the right protocol still gets answered on the same interface
    usb.fifo.raw(hello(PROTOCOL, "tg"));
    assert.deepEqual(await next(), { $case: "welcome", value: { protocol: PROTOCOL, version: "test" } });
    await usb.fifo.close();
    // --socket: the same, then the server ends
    const s = await startServer(r);
    const read = messages(s.pipe);
    await s.pipe.send(hello(PROTOCOL - 1, "tg 0.3.0"));
    assert.equal((await read())?.$case, "welcome");
    const ev = await read();
    assert.ok(ev?.$case === "event" && ev.value.body?.$case === "closing" && /update tg 0\.3\.0$/.test(ev.value.body.value.reason), JSON.stringify(ev));
    await exited(s.p);
    assert.equal(s.p.exitCode, 0);
  });

  test("a socket has no transfers: several messages in one write are each answered", async () => {
    const s = await startServer(makeRoot());
    const read = messages(s.pipe);
    const req = (id: number) => frame(ClientMessage.encode({ body: { $case: "request", value: { id, body: { $case: "diskUsage", value: {} } } } }).finish());
    const all = [hello(PROTOCOL, "tg test"), req(1), req(2)];
    const one = new Uint8Array(all.reduce((n, f) => n + f.length, 0));
    all.reduce((at, f) => (one.set(f, at), at + f.length), 0);
    await s.pipe.send(one);
    assert.equal((await read())?.$case, "welcome");
    const ids = [await read(), await read()].map((m) => (m?.$case === "response" ? m.value.id : -1));
    assert.deepEqual(ids, [1, 2]);
    await s.pipe.close();
    await exited(s.p);
  });

  test("the temp folder is emptied once per boot by the first of our programs, which keeps itself; other builds' servers go at every start", async () => {
    const r = makeRoot();
    const tmp = join(r.dir, "data/tinkerglass/tmp"), own = join(tmp, "host-0123456789abcdef");
    mkdirSync(own, { recursive: true });
    copyFileSync(LINK, join(own, "tinkerglass_link"));
    execFileSync("chmod", ["755", join(own, "tinkerglass_link")]);
    writeFileSync(join(own, "tinkerglass_link.1a2b3c4d"), "an upload that was cut off");
    mkdirSync(join(tmp, "host-fedcba9876543210"));
    writeFileSync(join(tmp, "host-fedcba9876543210/tinkerglass_link"), "another host's server");
    const old = (d: string) => utimesSync(d, new Date(Date.now() - 2 * device.limits.tmp_host_fresh_s * 1000), new Date(Date.now() - 2 * device.limits.tmp_host_fresh_s * 1000));
    old(join(tmp, "host-fedcba9876543210"));        // a fresh one may be an upload in progress
    writeFileSync(join(tmp, "tgd.123"), "tgd's copy");
    writeFileSync(join(tmp, ".boot"), "boot-A\n");
    const run = async (boot: string) => {
      const { p, link } = await serverLink(r, join(own, "tinkerglass_link"), { TG_TEST_BOOT_ID: boot });
      await link.hello(Role.CLI, "tg test", 4000);
      await link.close();
      await exited(p);
    };
    await run("boot-A");
    assert.deepEqual(readdirSync(tmp).sort(), [".boot", ".lock", "host-0123456789abcdef", "tgd.123"], "the same boot: only the other build's server goes");
    assert.deepEqual(readdirSync(own).sort(), ["tinkerglass_link", "tinkerglass_link.1a2b3c4d"], "its own folder untouched");
    // a running server whose files go keeps serving
    mkdirSync(join(tmp, "host-fedcba9876543210"));
    copyFileSync(LINK, join(tmp, "host-fedcba9876543210/tinkerglass_link"));
    execFileSync("chmod", ["755", join(tmp, "host-fedcba9876543210/tinkerglass_link")]);
    old(join(tmp, "host-fedcba9876543210"));
    old(own);
    const other = await serverLink(r, join(tmp, "host-fedcba9876543210/tinkerglass_link"), { TG_TEST_BOOT_ID: "boot-A" });
    await other.link.hello(Role.CLI, "tg other", 4000);
    assert.ok(!existsSync(own), "it removed ours");
    mkdirSync(own);
    copyFileSync(LINK, join(own, "tinkerglass_link"));
    execFileSync("chmod", ["755", join(own, "tinkerglass_link")]);
    await run("boot-A");
    assert.ok(!existsSync(join(tmp, "host-fedcba9876543210")));
    await other.link.diskUsage();   // still served
    await other.link.close();
    await exited(other.p);
    await run("boot-B");
    assert.deepEqual(readdirSync(tmp).sort(), [".boot", ".lock", "host-0123456789abcdef"], "a new boot: emptied");
    assert.deepEqual(readdirSync(own), ["tinkerglass_link"], "the running program kept, nothing else");
    assert.equal(readFileSync(join(tmp, ".boot"), "utf8"), "boot-B\n");
    writeFileSync(join(tmp, "later"), "written after the server started");
    await run("boot-B");
    assert.ok(existsSync(join(tmp, "later")), "once per boot");
    // another host's upload in progress (changed just now) survives both cleanups
    const pending = join(tmp, "host-1111111111111111");
    mkdirSync(pending);
    writeFileSync(join(pending, "tinkerglass_link.part"), "uploading");
    await run("boot-C");
    assert.ok(existsSync(pending), "not at a new boot's emptying");
    await run("boot-C");
    assert.ok(existsSync(pending), "not as another build's server");
    old(pending);
    await run("boot-C");
    assert.ok(!existsSync(pending), "once it is old");
  });

  test("a temp folder whose boot marker cannot be written is an error", async (t) => {
    if (process.getuid?.() === 0) return t.skip("root ignores the directory permissions that make the write fail");
    const r = makeRoot();
    const tmp = join(r.dir, "data/tinkerglass/tmp");
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, ".lock"), "");
    writeFileSync(join(tmp, ".boot"), "boot-A\n");
    chmodSync(tmp, 0o555);
    try {
      const { p, link } = await serverLink(r, LINK, { TG_TEST_BOOT_ID: "boot-B" });
      await link.hello(Role.CLI, "tg test", 4000);
      await link.close();
      await exited(p);
    } finally { chmodSync(tmp, 0o755); }
    assert.equal(readFileSync(join(tmp, ".boot"), "utf8"), "boot-A\n");
    assert.ok(linkLines(r).some((l) => /temp folder .*: Permission denied$/.test(l)), linkLines(r).join("\n"));
  });

  for (const version of ["0.1.1", "0.3.0"] as const) {
    test(`reads an install as ${version} left it: installed, its version and mods, boot start, the session, settings, log`, async () => {
      const r = oldRoot(version);
      await holdSession(r);
      const { link: l } = await serverLink(r);
      await l.hello(Role.WEB_APP, "web test", 4000);
      const g = new LinkGoggles(l, "adb");
      const s = await g.status();
      assert.ok(s, "installed");
      assert.equal(s.installed, true, JSON.stringify(s));
      assert.equal(s.version, version);
      assert.equal(s.tgd, version, "tgd's build is the installed one, not this server's");
      assert.deepEqual(s.mods, [{ id: "core.menu", version: "1.0.0", kind: "core" }, { id: "background", version: "1.0.0", kind: "mod" }]);
      assert.deepEqual([s.armed, s.attempts], [true, 1], "its boot start, from its own state folder");
      assert.ok(s.session.running && s.session.info?.mode === SessionMode.BOOT && isHealthy(s), JSON.stringify(s.session));
      assert.deepEqual(await g.getConfig("background"), { image: "sky" });
      await g.setConfig("background", { image: "sea" }, false);
      assert.equal(readFileSync(join(r.dir, "data/vendor/tinkerglass/config/background.conf"), "utf8"), "image=sea\n", "where that version reads it");
      assert.match(await g.log(5), new RegExp(`boot: ${version.replace(/\./g, "\\.")}`));
      assert.ok(!existsSync(join(r.dir, "data/tinkerglass/state")) && !existsSync(join(r.dir, "data/tinkerglass/config")), "nothing made in the new tree");
      await l.close();
    });
  }

  test("both data trees (a downgrade or a rollback to 0.3.0): the one of the installed version", async () => {
    const r = oldRoot("0.3.0");
    const fresh = join(r.dir, "data/tinkerglass");
    for (const d of ["state", "config"]) mkdirSync(join(fresh, d), { recursive: true });
    writeFileSync(join(fresh, "config/background.conf"), "image=sea\n");
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const g = new LinkGoggles(l, "adb");
    assert.deepEqual(await g.getConfig("background"), { image: "sky" }, "0.3.0 installed: its tree");
    const index = join(r.version, "index");
    writeFileSync(index, readFileSync(index, "utf8").replace("\nsdk 1\n", "\nsdk 1.1.0\n"));
    assert.deepEqual(await g.getConfig("background"), { image: "sea" }, "a later version installed: the new tree");
    await l.close();
  });

  test("shellExec runs one-shot commands with multi-chunk output, stderr and exit codes; LinkDevice wraps it", async () => {
    const r = makeRoot();
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const dev = new LinkGoggles(l, "adb").device();
    const ok = await dev.sh("echo out; echo err >&2");
    assert.equal(ok.code, 0);
    assert.match(ok.out, /out/);
    assert.match(ok.out, /err/);
    const fail = await dev.sh("echo nope; exit 7");
    assert.equal(fail.code, 7);
    assert.equal(fail.out.trim(), "nope");
    // output larger than one 8 KB ShellData chunk and larger than PAYLOAD_MAX (16 KB)
    const big = await dev.sh("head -c 25000 /dev/zero | tr '\\0' 'x'");
    assert.equal(big.code, 0);
    assert.equal(big.out.length, 25000);
    // push + pull through LinkDevice
    const p = "/data/tinkerglass/tmp/hello.bin";
    await dev.push(p, new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual([...await dev.pull(p)], [1, 2, 3, 4]);
    await l.close();
  });

  test("openShell runs an interactive PTY: input, output, resize, exit code and close", async () => {
    const r = makeRoot();
    const { link: l } = await serverLink(r);
    await l.hello(Role.WEB_APP, "web test", 4000);
    let out = "";
    const dec = new TextDecoder();
    const sh = await l.openShell({
      rows: 24, cols: 80, term: "xterm-256color",
      onData: (b) => { out += dec.decode(b, { stream: true }); },
    });
    await sh.resize(30, 100);
    await sh.write("stty size; echo TERM=$TERM; exit 42\n");
    const code = await sh.exited;
    assert.equal(code, 42);
    assert.match(out, /30 100/);
    assert.match(out, /TERM=xterm-256color/);
    // open a second shell and force-close it cleanly
    const sh2 = await l.openShell({ command: "sleep 30", onData: () => {} });
    await sh2.close();
    // a new shell replaces a running one: the old one hears of its end
    const sh3 = await l.openShell({ command: "sleep 30", onData: () => {} });
    const sh4 = await l.openShell({ command: "sleep 30", onData: () => {} });
    assert.equal(await sh3.exited, 129, "ended by SIGHUP");
    await sh4.close();
    await l.close();
  });

  test("a shell that does not read its input: an error answer, the interface and the close not held up", async () => {
    const r = makeRoot();
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    // raw: no line to cut, so the PTY's buffer fills (canonical mode drops what does not fit)
    const sh = await l.openShell({ command: "stty raw -echo; sleep 30", onData: () => {} });
    await sleep(300);
    const t0 = Date.now();
    await assert.rejects(sh.write(new Uint8Array(1024 * 1024).fill(0x61)), /the shell does not read its input/);
    assert.ok(Date.now() - t0 < 5000, `after ${Date.now() - t0} ms`);
    await l.status();
    const t1 = Date.now();
    await sh.close();
    await l.status();
    assert.ok(Date.now() - t1 < 2000, `the close took ${Date.now() - t1} ms`);
    await l.close();
  });

  test("a command's output and a PTY's stay apart, with request 1 and session 1 at once", async () => {
    const r = makeRoot();
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const exec = l.shellExec("sleep 0.5; echo from-exec");          // request 1
    let pty = "";
    const dec = new TextDecoder();
    const sh = await l.openShell({ command: "echo from-pty; sleep 1", onData: (b) => { pty += dec.decode(b, { stream: true }); } });
    assert.equal(sh.session, 1);
    assert.equal((await exec).out, "from-exec\n");
    assert.equal(await sh.exited, 0);
    assert.match(pty, /from-pty/);
    assert.doesNotMatch(pty, /from-exec/);
    await l.close();
  });

  test("a long command holds up nothing: status answers while it runs, out of order", async () => {
    const r = makeRoot();
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const t0 = Date.now();
    const exec = l.shellExec("sleep 2; echo done");
    await l.status();
    await l.readFile("/proc/self/stat");
    assert.ok(Date.now() - t0 < 1500, `status took ${Date.now() - t0} ms behind the command`);
    assert.equal((await exec).out, "done\n");
    await l.close();
  });

  /** A process that runs (not gone, not a zombie). */
  const alive = (pid: number) => {
    try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
  };
  const pidIn = (f: string) => Number(readFileSync(f, "utf8").trim());

  test("the client's deadline kills a command with its whole process group and answers TIMEOUT", async () => {
    const r = makeRoot();
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const pidFile = join(r.dir, "bg.pid");
    const t0 = Date.now();
    await assert.rejects(l.shellExec(`sleep 30 & echo $! > ${pidFile}; wait`, 1000),
      (e: LinkError) => e.code === Code.TIMEOUT && /longer than its 1000 ms and was killed/.test(e.message));
    assert.ok(Date.now() - t0 < 3000, `answered after ${Date.now() - t0} ms`);
    await until(() => !alive(pidIn(pidFile)), 2000, "the background child to die");
    assert.equal((await l.shellExec("echo still", 0)).out, "still\n", "the link goes on; 0 is no deadline");
    await l.close();
  });

  test("the deadline holds while the host reads none of the command's output", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r, 0);
    await l.hello(Role.CLI, "tg test", 4000);
    const pidFile = join(r.dir, "yes.pid");
    l.shellExec(`echo $$ > ${pidFile}; exec yes`, 1000).catch(() => {});
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), 3000, "the command to start");
    l.fifo.pause();                                  // its output fills ep2; the writer blocks
    const pid = pidIn(pidFile);
    await sleep(300);
    assert.ok(alive(pid));
    await until(() => !alive(pid), 3000, "the deadline's kill");
    await l.fifo.close();
  });

  test("at most limits.link_shell_execs_max commands at once (BUSY beyond); the client leaving kills them", async () => {
    const r = makeRoot();
    const { p, link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const max = device.limits.link_shell_execs_max;
    const files = Array.from({ length: max }, (_, i) => join(r.dir, `exec${i}.pid`));
    const running = files.map((f) => l.shellExec(`echo $$ > ${f}; exec sleep 30`));
    for (const x of running) x.catch(() => {});
    await until(() => files.every((f) => existsSync(f) && readFileSync(f, "utf8").endsWith("\n")), 3000, "the commands to start");
    await assert.rejects(l.shellExec("true"), (e: LinkError) => e.code === Code.BUSY);
    await l.status();
    const pids = files.map(pidIn);
    assert.ok(pids.every(alive));
    await l.close();
    await exited(p);
    await until(() => !pids.some(alive), 3000, "the commands to be killed");
  });

  test("an install as 0.3.0 left it: its settings' events before any request", async () => {
    const r = oldRoot("0.3.0");
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const seen: LinkEvent[] = [];
    l.onEvent((e) => seen.push(e));
    await l.subscribe([Topic.CONFIG]);
    await sleep(700);
    writeFileSync(join(r.dir, "data/vendor/tinkerglass/config/background.conf"), "image=sea\n");
    await until(() => seen.some((e) => e.$case === "config" && e.value.mod === "background"), 3000, "the config event");
    await l.close();
  });
});


/** A mod that offers streams: listens on run/<mod>/stream.sock as tg_stream.h does; `next` is the
 *  next connection core.link made for a StreamOpen. */
async function fakeMod(r: Root, mod = "demo") {
  const conns: Socket[] = [], waiting: ((s: Socket) => void)[] = [];
  const server = createServer((c) => {
    c.on("error", () => {});                     // a dropped stream: EPIPE on the next write
    const w = waiting.shift();
    if (w) w(c); else conns.push(c);
  });
  await new Promise<void>((ok) => server.listen(join(r.run, mod, device.files.stream_socket), ok));
  return {
    next: () => conns.length ? Promise.resolve(conns.shift()!) : new Promise<Socket>((ok) => waiting.push(ok)),
    pending: () => conns.length,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

/** Exactly `n` bytes from the mod's side of a stream. */
function readN(c: Socket, n: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const got: Buffer[] = [];
    let have = 0;
    const on = (b: Buffer) => {
      got.push(b);
      have += b.length;
      if (have >= n) { c.off("data", on); ok(Buffer.concat(got).subarray(0, n)); }
    };
    c.on("data", on);
    c.once("error", fail);
  });
}

/** Exactly `n` bytes from the host's side of a stream. */
async function recvN(s: { recv(): Promise<Uint8Array> }, n: number): Promise<Buffer> {
  const got: Uint8Array[] = [];
  let have = 0;
  while (have < n) { const b = await s.recv(); got.push(b); have += b.length; }
  return Buffer.concat(got).subarray(0, n);
}

/** The test mod of mod_stream.c in its own process (tg_stream.h), listening once this resolves. */
async function modStream(r: Root, mode: "timeout" | "signal" | "echo" | "flood" | "full", mod = "demo") {
  const p = spawn(MOD_STREAM, [mod, mode], { env: { ...r.env, TG_RUN_ROOT: r.run }, stdio: ["ignore", "pipe", "inherit"] });
  procs.push(p);
  let out = "";
  p.stdout!.on("data", (b: Buffer) => { out += b.toString(); });
  await until(() => out.includes("listening\n"), 5000, "the mod to listen");
  return { p, out: () => out };
}

const ended = (c: Socket) => new Promise<void>((ok) => { if (c.readableEnded) ok(); else { c.once("end", ok); c.resume(); } });

describe("core.link streams", { timeout: 120_000 }, () => {
  test("bytes both ways on each stream's own channel; either side ends it", async () => {
    const r = makeRoot();
    startLink(r);
    const mod = await fakeMod(r);
    const l = await connect(r, 0);
    await l.hello(Role.WEB_APP, "test", 4000);
    const a = await l.openStream("demo"), ma = await mod.next();
    const b = await l.openStream("demo"), mb = await mod.next();
    assert.ok(a.channel >= 1 && b.channel >= 1 && a.channel !== b.channel, `channels ${a.channel}, ${b.channel}`);
    // more than a frame's worth each way, on both at once: nothing mixes
    const up = [randomBytes(3 * device.limits.link_stream_chunk + 17), randomBytes(100_000)];
    const down = [randomBytes(200_000), randomBytes(5)];
    const got = [readN(ma, up[0].length), readN(mb, up[1].length)];
    await Promise.all([a.send(up[0]), b.send(up[1])]);
    ma.write(down[0]); mb.write(down[1]);
    assert.ok((await got[0]).equals(up[0]) && (await got[1]).equals(up[1]), "host to mod");
    assert.ok((await recvN(a, down[0].length)).equals(down[0]) && (await recvN(b, down[1].length)).equals(down[1]), "mod to host");
    // a frame of a channel no stream has is dropped; the connection goes on
    l.fifo.raw(frame(Uint8Array.of(1, 2, 3), 200));
    await l.status();
    // the host closes: the mod sees EOF at once
    const t0 = Date.now();
    await a.close();
    await ended(ma);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(await a.ended, "closed");
    // the mod closes: the host hears why, and its reads end
    mb.end();
    assert.equal(await b.ended, "the mod closed the stream");
    await assert.rejects(b.recv(), /the stream ended: the mod closed the stream/);
    await assert.rejects(b.send(Uint8Array.of(1)), /the stream ended/);
    await l.close();
    await mod.close();
  });

  test("StreamOpen: a service without a socket, a bad name, and the limit per connection", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r, 0);
    await l.hello(Role.WEB_APP, "test", 4000);
    const code = async (p: Promise<unknown>) => { try { await p; return -1; } catch (e) { return (e as LinkError).code; } };
    assert.equal(await code(l.openStream("quick")), Code.NOT_FOUND);
    assert.equal(await code(l.openStream("../demo")), Code.INVALID);
    const mod = await fakeMod(r);
    const max = device.limits.link_streams_max;
    const open = await Promise.all(Array.from({ length: max }, () => l.openStream("demo")));
    assert.equal(await code(l.openStream("demo")), Code.BUSY);
    await open[0].close();
    const again = await l.openStream("demo");
    assert.ok(!open.some((s) => s.channel === again.channel), "a channel is not handed out again right away");
    // an ended stream keeps its slot until its pump retired; a StreamOpen right after waits for it
    let last = again;
    for (let i = 0; i < 20; i++) { await last.close(); last = await l.openStream("demo"); }
    await l.close();
    await mod.close();
  });

  test("StreamOpen with a pid: only that process's listener answers", async () => {
    const r = makeRoot();
    const link = startLink(r);
    const mod = await fakeMod(r);                   // listens in this process
    const l = await connect(r, 0);
    await l.hello(Role.WEB_APP, "test", 4000);
    const gone = spawnSync("true").pid!;            // a pid that has exited
    await assert.rejects(l.openStream("demo", gone),
      (e: LinkError) => e.code === Code.NOT_FOUND && /the demo instance the client started \(pid \d+\) has exited/.test(e.message));
    await sleep(100);
    assert.equal(mod.pending(), 0, "an exited instance's StreamOpen takes no connection from the listener");
    await assert.rejects(l.openStream("demo", link.pid!),
      (e: LinkError) => e.code === Code.NOT_FOUND && /another demo instance answered \(pid \d+, not \d+\)/.test(e.message));
    (await mod.next()).destroy();                   // the refused one's connection
    const s = await l.openStream("demo", process.pid);
    const c = await mod.next();
    const back = readN(c, 3);
    await s.send(new Uint8Array([1, 2, 3]));
    assert.deepEqual([...await back], [1, 2, 3]);
    await l.close();
    await mod.close();
  });

  test("a mod that stops reading loses its stream, not the connection", async () => {
    const r = makeRoot();
    startLink(r);
    const mod = await fakeMod(r);
    const l = await connect(r, 0);
    await l.hello(Role.WEB_APP, "test", 4000);
    const s = await l.openStream("demo");
    const c = await mod.next();
    c.pause();                                     // reads nothing more
    const chunk = randomBytes(device.limits.link_stream_chunk);
    const sending = (async () => { for (let i = 0; i < 256; i++) await s.send(chunk); })();
    sending.catch(() => {});
    assert.equal(await Promise.race([s.ended, sleep(20_000).then(() => "still open")]), "the mod stopped reading");
    await assert.rejects(sending, /the stream ended/);
    await ended(c);
    assert.equal((await l.status()).version, "test", "the connection still answers");
    await l.close();
    await mod.close();
  });

  test("streams end with their connection: a new Hello, the client leaving", async () => {
    const r = makeRoot();
    startLink(r);
    const mod = await fakeMod(r);
    const l = await connect(r, 1);
    await l.hello(Role.PC_APP, "test", 4000);
    const first = await l.openStream("demo");
    const c = await mod.next();
    let got = 0;
    c.on("data", (b: Buffer) => { got += b.length; });
    // a new Hello is a barrier: a frame of an old channel right after it reaches no mod
    l.fifo.raw(Buffer.concat([hello(PROTOCOL, "the next client"), frame(new Uint8Array(1000), first.channel)]));
    await ended(c);
    await sleep(100);
    assert.equal(got, 0);
    await l.close();
    // over --socket: the client's end
    const { p, link: s } = await serverLink(r);
    await s.hello(Role.CLI, "tg test", 4000);
    const st = await s.openStream("demo");
    const c2 = await mod.next();
    c2.write(Buffer.from("over adb"));
    assert.equal(Buffer.from(await st.recv()).toString(), "over adb");
    await s.close();
    await ended(c2);
    await exited(p);
    await mod.close();
  });

  test("a StreamOpen still connecting when a new Hello comes publishes no stream", async () => {
    const r = makeRoot();
    startLink(r);
    const mod = await modStream(r, "full");
    const l = await connect(r, 0);
    await l.hello(Role.WEB_APP, "test", 4000);
    const open = frame(ClientMessage.encode({ body: { $case: "request", value: { id: 77, body: { $case: "streamOpen", value: { service: "demo", pid: 0 } } } } }).finish());
    l.fifo.raw(Buffer.concat([open, hello(PROTOCOL, "the next client")]));
    await sleep(300);                                // the connect waits on the full queue; the Hello is read
    mod.p.kill("SIGUSR1");
    await exited(mod.p);
    assert.equal(mod.out(), "listening\nclosed\n");
    await until(() => linkLines(r).some((x) => /hello from "the next client"/.test(x)), 2000, "the Hello");
    assert.ok(!linkLines(r).some((x) => /stream \d+ to demo/.test(x)), "the replaced client's stream is not published");
    await l.close();
  });

  test("control requests are answered while a stream runs at full rate both ways", async () => {
    const r = makeRoot();
    startLink(r);
    await modStream(r, "flood");
    const l = await connect(r, 0);
    await l.hello(Role.WEB_APP, "test", 4000);
    const s = await l.openStream("demo");
    let running = true, down = 0, up = 0;
    const block = randomBytes(device.limits.link_stream_chunk);
    const reader = (async () => { while (running) down += (await s.recv()).length; })();
    reader.catch(() => {});
    const sender = (async () => { while (running) { await s.send(block); up += block.length; } })();
    sender.catch(() => {});
    await until(() => down > 16 * block.length && up > 16 * block.length, 10_000, "the stream to run")
      .catch((e) => { running = false; throw new Error(`${e.message}: down ${down}, up ${up}`); });
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      assert.equal((await l.status()).version, "test");
      times.push(performance.now() - t0);
    }
    const flowing = down;
    await until(() => down > flowing + 16 * block.length, 10_000, "the stream to go on");
    running = false;
    assert.ok(Math.max(...times) < 2000, `status took ${times.map((t) => t.toFixed(0)).join(", ")} ms`);
    await s.close();
    await l.close();
  });

  test("stopping does not wait for a stream whose host stopped reading", async () => {
    const r = makeRoot();
    const p = startLink(r);
    await modStream(r, "flood");
    const l = await connect(r, 0);
    await l.hello(Role.WEB_APP, "test", 4000);
    await l.openStream("demo");
    l.fifo.pause();                                  // the host stops draining ep2
    await sleep(300);                                // the writer blocks on the full endpoint
    const t0 = Date.now();
    p.kill("SIGTERM");
    await exited(p);
    assert.ok(Date.now() - t0 < 1500, `stopping took ${Date.now() - t0} ms`);
    await l.fifo.close();
  });

  test("tg_stream.h: a mod's socket, its stream echoed, EOF when the host closes, accept's timeout", async () => {
    const r = makeRoot();
    startLink(r);
    const waiting = await modStream(r, "timeout");
    await exited(waiting.p);
    assert.equal(waiting.out(), "listening\ntimeout\n");
    const signalled = await modStream(r, "signal");
    const t0 = Date.now();
    // again until it ends: one sent before it enters the wait would be lost
    const again = setInterval(() => signalled.p.kill("SIGUSR2"), 100);
    signalled.p.kill("SIGUSR2");
    await exited(signalled.p).finally(() => clearInterval(again));
    assert.equal(signalled.out(), "listening\neintr\n");
    assert.ok(Date.now() - t0 < 2000, "a signal ends the wait");
    const echo = await modStream(r, "echo");
    const l = await connect(r, 0);
    await l.hello(Role.WEB_APP, "test", 4000);
    const s = await l.openStream("demo");
    const data = randomBytes(300_000);
    const back = recvN(s, data.length);
    await s.send(data);
    assert.ok((await back).equals(data));
    await s.close();
    await exited(echo.p);
    assert.equal(echo.out(), "listening\neof\n");
    await l.close();
  });
});
