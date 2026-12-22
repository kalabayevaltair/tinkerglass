// Host tests for tgd: sessions started by hand. Fixtures in tgd.fixture.ts.
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-start.test.ts)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TGD, makeRoot, stage, tgd, healthyNow, read, ctl, sleep, until, session, killUi, exited, installArmed, describe, test } from "./tgd.fixture.ts";

describe("start", () => {
  test("kill switch blocks manual starts", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    tgd(r, "safe", "on");
    const res = tgd(r, "start");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /kill switch/);
    assert.equal(read(r, "ui.log"), "");
  });

  test("a UI is never stopped in its first seconds", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    r.env.TG_TEST_SETTLE_MS = "1500";
    r.env.TG_TEST_STOCK_AGE_MS = "300";        // the stock UI was just (re)started
    const c = session(r, "start");
    await until(() => read(r, "ui.log").includes("start"));
    const log = () => read(r, "data/tinkerglass/log/tinkerglass.log");
    assert.match(log(), /the stock UI started 300 ms ago; waiting 1200 ms before stopping it/);
    const t0 = Date.now();
    assert.equal(tgd(r, "stop").ok, true);       // right after the start
    await exited(c);
    assert.match(log(), /the modded UI started \d+ ms ago; waiting \d+ ms before stopping it/);
    assert.ok(Date.now() - t0 >= 500, "the stop waited for the UI to settle");
  });

  test("a stop while the stock UI settles leaves it alone: no modded UI in between", async () => {
    const r = makeRoot();
    installArmed(r);
    r.env.TG_TEST_SETTLE_MS = "20000";          // longer than a stop used to wait
    r.env.TG_TEST_STOCK_AGE_MS = "300";
    const logPath = join(r.dir, "data/tinkerglass/log/tinkerglass.log");
    const log = () => read(r, "data/tinkerglass/log/tinkerglass.log");
    for (const mode of ["start", "boot"] as const) {
      const before = read(r, "data/tinkerglass/state/attempts").trim();
      writeFileSync(logPath, "");
      const c = session(r, mode);
      await until(() => /the stock UI started 300 ms ago/.test(log()));
      const t0 = Date.now();
      assert.equal(tgd(r, "stop").ok, true);
      assert.equal(await exited(c), 0);
      assert.ok(Date.now() - t0 < 5000, "answered without waiting for the settle time");
      assert.match(log(), new RegExp(`${mode}: stop requested before the stock UI was stopped; it stays`));
      assert.equal(read(r, "ui.log"), "", "no modded UI started");
      assert.doesNotMatch(ctl(r), /ctl\.stop dji_glasses/, "the stock UI was never stopped");
      assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), before, "not counted as an attempt");
      assert.equal((tgd(r, "status") as unknown as { session: { running: boolean } }).session.running, false);
    }
  });

  test("status ends with a JSON line that tells hosts of v0.4.0 and earlier to update (temporary)", () => {
    const res = tgd(makeRoot(), "status");
    assert.equal(res.ok, true);
    const j = JSON.parse(res.line) as { ok: boolean; error: string };
    assert.equal(j.ok, false);
    assert.match(j.error, /^tinkerglass \S+ on the goggles needs a newer tinkerglass web app: first uninstall it with the web app you installed it with/);
  });

  test("the battery comes from the MCU's report in dji_sys' log, the last line wins", () => {
    const r = makeRoot();
    const res = tgd(r, "status");
    assert.equal(res.battery, null, "no log, no battery");
    mkdirSync(join(r.dir, "blackbox/system"), { recursive: true });
    const line = (soc: number, charging: number, temp: number) =>
      `I DUSS7F  : 1,10,real_soc:${soc},bat_on_charge:${charging},full_capacity:2,current:0,temperature:${temp},len:43\n`;
    // a tail long enough to need the seek, and an older report before the newest one
    writeFileSync(join(r.dir, "blackbox/system/system.log"), "x".repeat(70000) + line(61, 0, 240) + line(97, 1, 251));
    assert.equal(tgd(r, "status").battery, "97% charging, 25.1 C");
  });

  for (const [what, line] of [["reboot", /rebooting the goggles/], ["off", /powering the goggles off/]] as const) {
    test(`power ${what} asks the running session, which stops its part and asks`, async () => {
      const r = makeRoot();
      tgd(r, "commit", stage(r));
      const no = tgd(r, "power", what);
      assert.equal(no.ok, false);
      assert.match(String(no.error), /no session runs/);
      const c = session(r, "start");
      await until(() => read(r, "ui.log").includes("start"));
      assert.equal(tgd(r, "power", what).ok, true);
      assert.equal(await exited(c), 0);
      assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), line);
      assert.doesNotMatch(ctl(r), /ctl\.start dji_glasses\s*$/, "the UI stays for the shutdown");
      killUi(r, "the UI outlives its tgd (init's shutdown would end it)");
      assert.ok(!existsSync(join(r.dir, "data/tinkerglass/run/power.req")), "the request is consumed");
    });
  }

  test("an invalid power request is ignored", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const c = session(r, "start");
    await until(() => read(r, "ui.log").includes("start"));
    const req = join(r.dir, "data/tinkerglass/run/power.req");
    writeFileSync(req, "off-anyway\n");
    await until(() => read(r, "data/tinkerglass/log/tinkerglass.log").includes("ignoring invalid power request"));
    assert.equal((tgd(r, "status") as unknown as { session: { running: boolean } }).session.running, true);
    assert.ok(!existsSync(req), "the invalid request is removed");
    assert.doesNotMatch(read(r, "data/tinkerglass/log/tinkerglass.log"), /powering the goggles off|rebooting the goggles/);
    assert.equal(tgd(r, "stop").ok, true);
    await exited(c);
  });

  test("a stop request written before the session took its lock is stale", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    writeFileSync(join(r.dir, "data/tinkerglass/run/stop.req"), "stop\n");
    const c = session(r, "start");
    try {
      await until(() => read(r, "ui.log").includes("start"));
      assert.equal((tgd(r, "status") as unknown as { session: { running: boolean } }).session.running, true);
    } finally {
      assert.equal(tgd(r, "stop").ok, true);
      await exited(c);
    }
  });

  test("apps started from the menu stop before the UI does", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    // A menu app runs detached, in its own session, from the install area.
    const bin = join(r.dir, "vendor/tinkerglass/vX/mods/app/bin/fake_app");
    mkdirSync(dirname(bin), { recursive: true });
    // a binary of its own: a copy of `sleep` is no good where coreutils is one multi-call
    // binary that picks the tool from argv[0] (Ubuntu 26.04)
    const cc = spawnSync("cc", ["-x", "c", "-o", bin, "-"], { input: "#include <unistd.h>\nint main(void) { for (;;) pause(); }\n" });
    assert.equal(cc.status, 0, String(cc.stderr));
    const app = spawn(bin, [], { detached: true, stdio: "ignore" });
    const appExit = exited(app);
    const c = session(r, "start");
    await until(() => read(r, "ui.log").includes("start"));
    assert.equal(tgd(r, "stop").ok, true);
    await exited(c);
    assert.equal(await Promise.race([appExit.then(() => "gone"), sleep(1000).then(() => "running")]), "gone");
    const log = read(r, "data/tinkerglass/log/tinkerglass.log");
    assert.match(log, /stopping fake_app \(pid \d+\), started from the menu/);
    assert.doesNotMatch(log, /ignored SIGTERM/);
    assert.ok(log.indexOf("stopping fake_app") < log.indexOf("starting the stock UI"), "the app stops before the stock UI is back");
  });

  test("only one session at a time", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const c = session(r, "start");
    await until(() => read(r, "ui.log").includes("start"));
    const res = tgd(r, "start");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /already running/);
    tgd(r, "stop");
    await exited(c);
  });

  test("--detach returns at once and the session keeps running", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const res = tgd(r, "start", "--detach");
    assert.equal(res.detached, true);
    await until(() => healthyNow(r));
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("reload.req restarts the UI without counting a crash", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => read(r, "ui.log").includes("start"));
    writeFileSync(join(r.dir, "data/tinkerglass/run/reload.req"), "settings\n");
    await until(() => read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length === 2);
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass/run/reload.req")), "request consumed");
    assert.equal(read(r, "data/tinkerglass/state/last_crash"), "", "not a crash");
    await until(() => healthyNow(r));
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("apps handed on with a reload go to the next UI's menu once it runs, beside other requests", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const run = join(r.dir, "data/tinkerglass/run");
    mkdirSync(join(run, "menu"), { recursive: true });
    const stale = Array.from({ length: 20 }, (_, i) => `launch.after-settings-1-${i}`);   // more than one batch
    for (const f of stale) writeFileSync(join(run, f), "stale.0\n");   // from a session without its reload
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => read(r, "ui.log").includes("start"));
    assert.deepEqual(stale.filter((f) => existsSync(join(run, f))), [], "dropped at the start, all of them");
    const requests = () => readdirSync(join(run, "menu")).filter((f) => f.startsWith("launch-")).sort();
    writeFileSync(join(r.dir, "ui.mode"), "held");
    writeFileSync(join(run, "launch.after-settings-2-1"), "pcdisplay.0\nstream.0\n../x\n");
    writeFileSync(join(run, "menu/launch-host-1-1"), "host.0\n");   // another writer's, not taken yet
    writeFileSync(join(run, "reload.req"), "settings\n");
    await until(() => read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length === 2);
    assert.ok(!existsSync(join(run, "launch.after-settings-2-1")), "taken with the reload");
    assert.deepEqual(requests(), ["launch-host-1-1"], "nothing while the new UI has drawn nothing");
    writeFileSync(join(r.dir, "ui.draw"), "");
    await until(() => requests().length === 3);
    assert.deepEqual(requests().map((f) => readFileSync(join(run, "menu", f), "utf8")).sort(),
      ["host.0\n", "pcdisplay.0\n", "stream.0\n"], "each its own request; the other writer's untouched");
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /ignoring an invalid app to start/);
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("a switch drops what the old version left for its next UI: apps by its entry ids, its reload", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const run = join(r.dir, "data/tinkerglass/run");
    mkdirSync(join(run, "menu"), { recursive: true });
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => read(r, "ui.log").includes("start"));
    assert.equal(tgd(r, "commit", stage(r, { version: "0.2.0", binaries: { "bin/tgd": readFileSync(TGD) } })).ok, true);
    // what a console the switch stops publishes on its way out, before tgd's cleanup
    writeFileSync(join(r.dir, "ui.onstop"), `printf 'pcdisplay.0\\n' > "$RUN/launch.after-settings-3-1"; echo settings > "$RUN/reload.req"\n`);
    writeFileSync(join(run, "switch.req"), "");
    await until(() => read(r, "data/tinkerglass/log/tinkerglass.log").includes("switching to"));
    await until(() => read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length === 2);
    assert.ok(!existsSync(join(r.dir, "ui.onstop")), "the old UI published on its way out");
    assert.deepEqual([existsSync(join(run, "launch.after-settings-3-1")), existsSync(join(run, "reload.req"))], [false, false]);
    await sleep(1500);
    assert.equal(read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length, 2, "no reload after the switch");
    assert.deepEqual(readdirSync(join(run, "menu")).filter((f) => f.startsWith("launch-")), [], "no app for the new UI");
    assert.equal(tgd(r, "stop").ok, true);
  });

  test("a switch to a version with another tgd hands the session over to it: same pid, the new binary", async () => {
    const r = makeRoot();
    const own = readFileSync(TGD);
    tgd(r, "commit", stage(r, { binaries: { "bin/tgd": own } }));
    const vendor = join(r.dir, "vendor/tinkerglass");
    const v1 = String(tgd(r, "status").dir);
    const worker = spawn(join(vendor, v1, "bin/tgd"), ["start"], { env: r.env, stdio: "ignore" });
    try {
      await until(() => healthyNow(r));
      const pid = Number(/ tgd=(\d+) /.exec(read(r, "data/tinkerglass/run/session"))?.[1]);
      assert.equal(pid, worker.pid);
      // a tgd that differs (an ELF runs with bytes after its end): the session hands over
      const v2 = String(tgd(r, "commit", stage(r, { version: "0.2.0", binaries: { "bin/tgd": Buffer.concat([own, Buffer.from("\0handover")]) } })).dir);
      writeFileSync(join(r.dir, "data/tinkerglass/run/switch.req"), "");
      await until(() => read(r, "data/tinkerglass/log/tinkerglass.log").includes("handing the session over"));
      await until(() => healthyNow(r) && read(r, "data/tinkerglass/run/session").includes(`dir=${v2} `));
      assert.equal(readlinkSync(`/proc/${worker.pid}/exe`), join(vendor, v2, "bin/tgd"), "the new tgd runs in the same process");
      assert.equal(worker.exitCode, null);
      // the same tgd again: switched in place, no handover
      const v3 = String(tgd(r, "commit", stage(r, { version: "0.3.0", binaries: { "bin/tgd": Buffer.concat([own, Buffer.from("\0handover")]) } })).dir);
      writeFileSync(join(r.dir, "data/tinkerglass/run/switch.req"), "");
      await until(() => healthyNow(r) && read(r, "data/tinkerglass/run/session").includes(`dir=${v3} `));
      assert.equal(read(r, "data/tinkerglass/log/tinkerglass.log").match(/handing the session over/g)?.length, 1);
      assert.equal(readlinkSync(`/proc/${worker.pid}/exe`), join(vendor, v2, "bin/tgd") , "still the tgd it handed over to");
    } finally { tgd(r, "stop"); await exited(worker); }
  });

  test("a stop or the kill switch during a handover brings the stock UI back, no new UI", async () => {
    for (const killSwitch of [false, true]) {
      const r = makeRoot();
      const own = readFileSync(TGD);
      tgd(r, "commit", stage(r, { binaries: { "bin/tgd": own } }));
      const v1 = String(tgd(r, "status").dir);
      r.env.TG_TEST_SETTLE_MS = "1500";          // the switch waits for the young UI to settle
      const worker = spawn(join(r.dir, "vendor/tinkerglass", v1, "bin/tgd"), ["start"], { env: r.env, stdio: "ignore" });
      try {
        await until(() => read(r, "ui.log").includes("start"));
        tgd(r, "commit", stage(r, { version: "0.2.0", binaries: { "bin/tgd": Buffer.concat([own, Buffer.from("\0handover")]) } }));
        writeFileSync(join(r.dir, "data/tinkerglass/run/switch.req"), "");
        await until(() => read(r, "data/tinkerglass/log/tinkerglass.log").includes("switching to"));
        // what the settings app writes for Stop and for "Turn off permanently"
        if (killSwitch) writeFileSync(join(r.dir, "data/tinkerglass/state/disabled"), "disabled\n");
        writeFileSync(join(r.dir, "data/tinkerglass/run/stop.req"), "");
        await Promise.race([exited(worker), sleep(10000)]);
        const log = read(r, "data/tinkerglass/log/tinkerglass.log");
        assert.match(log, /handing the session over/);
        assert.match(log, /starting the stock UI \(the handed-over session did not start\)/);
        assert.equal(read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length, 1, "no new UI");
      } finally { if (worker.exitCode === null) { tgd(r, "stop"); await exited(worker); } }
    }
  });

  test("a start that takes the session lock during a handover keeps the screen: no stock UI over it", async () => {
    const r = makeRoot();
    const own = readFileSync(TGD);
    tgd(r, "commit", stage(r, { binaries: { "bin/tgd": own } }));
    const v1 = String(tgd(r, "status").dir);
    const worker = spawn(join(r.dir, "vendor/tinkerglass", v1, "bin/tgd"), ["start"], { env: r.env, stdio: "ignore" });
    let other: ReturnType<typeof spawn> | undefined;
    try {
      await until(() => healthyNow(r));
      // waits for the lock as a concurrent start would; it gets it when the old tgd execs the new one
      other = spawn("flock", ["-x", join(r.dir, "data/tinkerglass/run/session.lock"), "sleep", "3"], { stdio: "ignore" });
      tgd(r, "commit", stage(r, { version: "0.2.0", binaries: { "bin/tgd": Buffer.concat([own, Buffer.from("\0handover")]) } }));
      writeFileSync(join(r.dir, "data/tinkerglass/run/switch.req"), "");
      await Promise.race([exited(worker), sleep(10000)]);
      const log = read(r, "data/tinkerglass/log/tinkerglass.log");
      assert.match(log, /handing the session over/);
      assert.doesNotMatch(log, /starting the stock UI \(the handed-over session did not start\)/);
    } finally {
      other?.kill();
      if (worker.exitCode === null) { tgd(r, "stop"); await exited(worker); }
    }
  });

  test("a healthy session forgets an earlier crash", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const crash = join(r.dir, "data/tinkerglass/state/last_crash");
    writeFileSync(crash, "2026-01-01T00:00:00Z killed by signal 11; suspect=demo\n");
    const c = session(r, "start");
    await until(() => healthyNow(r));
    assert.equal(existsSync(crash), false, "last_crash removed once healthy");
    assert.equal((tgd(r, "status") as unknown as { last_crash: string | null }).last_crash, null);
    assert.equal(tgd(r, "stop").ok, true);
    await exited(c);
  });

  test("log prints the log as text, journal lines in it", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    tgd(r, "journal", "installed", "by", "test");
    const log = tgd(r, "log", "-n", "5");
    assert.equal(log.ok, true);
    assert.match(String(log.log), /I journal\[\d+\] installed by test/);
  });

  test("log: NUL bytes from a power cut don't hide the lines after them", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const f = join(r.dir, "data/tinkerglass/log/tinkerglass.log");
    writeFileSync(f, "a before\n\0\0\0\0b after\n", { flag: "a" });
    const log = String(tgd(r, "log", "-n", "1000").log);
    assert.match(log, /a before\nb after\n$/);
    assert.ok(!log.includes("\0"));
  });

  test("commit creates run/ui and session start clears a stale palette file", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const pal = join(r.dir, "data/tinkerglass/run/ui/palette");
    assert.equal(existsSync(dirname(pal)), true, "commit creates run/ui");
    writeFileSync(pal, "stale-palette");
    const c = session(r, "start");
    await until(() => read(r, "ui.log").includes("start"));
    assert.equal(existsSync(pal), false, "clear_run unlinks stale palette on session start");
    assert.equal(tgd(r, "stop").ok, true);
    await exited(c);
  });
});
