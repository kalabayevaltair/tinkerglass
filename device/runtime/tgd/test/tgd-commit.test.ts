// Host tests for tgd: the install transaction: commit, its checks and its recovery. Fixtures in tgd.fixture.ts.
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-commit.test.ts)
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, closeSync, openSync, rmSync, symlinkSync, constants, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { device } from "../../../../host/core/src/contract.ts";
import { BIN_DIR, REPO, TGD, makeRoot, withEnv, vendorEntries, published, leaseBase, leasePrerequisite, stage, tgd, read, installId, vendorRo, sleep, until, session, exited, finishUninstall, withHealthy, installArmed, CACHE, triggerFiles, triggerPresent, remounts, describe, test } from "./tgd.fixture.ts";

// ---- install transaction -------------------------------------------------------

describe("commit", () => {
  test("low space deletes a non-target once it is idle, after the running install settled", async () => {
    const r = makeRoot(), pad = { binaries: { menu: Buffer.alloc(200_000) } };
    const small = withEnv(r, { TG_TEST_VENDOR_BYTES: String(4 * 1024 * 1024 + 500_000) });
    const a = tgd(small, "commit", stage(r, pad)), fd = openSync(join(r.dir, "vendor/tinkerglass", String(a.dir), "index"), "r");
    try {
      const b = tgd(small, "commit", stage(r, { version: "0.2.0", ...pad }));
      await withHealthy(r, () => assert.equal(tgd(r, "settle", String(b.dir), String(b.install_id), "disarm").ok, true));
      assert.match(String(tgd(small, "commit", stage(r, { version: "0.3.0", ...pad })).error), /not enough space/);
      assert.ok(published(r, a.dir), "busy: kept");
    } finally { closeSync(fd); }
    assert.equal(tgd(small, "commit", stage(r, { version: "0.3.0", ...pad })).ok, true);
    assert.ok(!published(r, a.dir));
  });

  test("a boot rc that differs only past its first 4 KiB is published", () => {
    const r = makeRoot();
    const head = `# ${"x".repeat(5000)}\nservice tinkerglass_boot /x\n`;
    tgd(r, "commit", stage(r, { version: "0.1.0", rcData: `${head}# a\n` }));
    assert.equal(tgd(r, "commit", stage(r, { version: "0.2.0", rcData: `${head}# b\n` })).ok, true);
    assert.equal(read(r, "vendor/tinkerglass/boot.rc"), `${head}# b\n`);
  });

  for (const fault of ["receipt", "swap"]) test(`a failed ${fault} does not remove the current armed boot rc`, () => {
    const r = makeRoot();
    installArmed(r);
    const rc = read(r, "vendor/tinkerglass/boot.rc"), cur = tgd(r, "status").dir;
    const block = join(r.dir, fault === "receipt" ? "data/tinkerglass/state/install_id" : "vendor/tinkerglass/.current.new");
    rmSync(block, { force: true }); mkdirSync(block);
    const res = tgd(r, "commit", stage(r, { version: "0.2.0", rc: false }));
    assert.equal(res.ok, false);
    assert.equal(tgd(r, "status").dir, cur);
    assert.equal(read(r, "vendor/tinkerglass/boot.rc"), rc);
    assert.equal(triggerPresent(r), true);
  });

  test("commit uses the install id the link names, and refuses a malformed one", () => {
    const r = makeRoot(), id = "a".repeat(32);
    const res = tgd(r, "commit", stage(r), "--id", id);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.install_id, id);
    const bad = tgd(r, "commit", stage(r, { version: "0.2.0" }), "--id", "xyz");
    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /install id/);
    const none = tgd(r, "commit", stage(r, { version: "0.3.0" }), "--id");
    assert.equal(none.code, 2, "--id without its operand is a usage error, not a random id");
    assert.equal(installId(r), id, "the good commit's receipt is untouched");
  });

  test("an identical retry reports its published receipt when the directory sync fails", () => {
    const r = makeRoot(), a = tgd(r, "commit", stage(r));
    const first = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    const retry = tgd(withEnv(r, { TG_TEST_FSYNC_FAIL: "1" }), "commit", stage(r, { version: "0.2.0" }));
    assert.equal(retry.ok, false);
    assert.equal(retry.install_id, installId(r));
    assert.notEqual(retry.install_id, first.install_id);
    assert.equal(retry.previous, a.dir);
    assert.match(String(retry.error), /published.*not synced/);
    assert.equal(tgd(r, "revert", String(first.dir), String(retry.install_id), String(a.dir)).current, a.dir);
  });

  test("revert refuses a missing or mismatched target index before stopping the healthy session", async () => {
    const r = makeRoot(), a = tgd(r, "commit", stage(r));
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    const target = join(r.dir, "vendor/tinkerglass", String(a.dir), "index");
    await withHealthy(r, () => {
      const before = read(r, "data/tinkerglass/run/session");
      for (const corrupt of [() => unlinkSync(target), () => writeFileSync(target, read(r, `vendor/tinkerglass/${b.dir}/index`))]) {
        corrupt();
        assert.equal(tgd(r, "revert", String(b.dir), String(b.install_id), String(a.dir)).ok, false);
        assert.equal(tgd(r, "status").dir, b.dir);
        assert.equal(read(r, "data/tinkerglass/run/session"), before);
      }
    });
  });

  test("a selected switch target stays published through subsequent commits", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r)).ok, true);
    const worker = session(withEnv(r, { TG_TEST_SETTLE_MS: "2500" }), "start");
    try {
      await until(() => !!read(r, "ui.log"));
      // the same TGD binary, so the switch stays in this supervisor (a staged fake cannot exec)
      const b = tgd(r, "commit", stage(r, { version: "0.2.0", binaries: { "bin/tgd": readFileSync(TGD) } }));
      writeFileSync(join(r.dir, "data/tinkerglass/run/switch.req"), "switch\n");
      await until(() => read(r, "data/tinkerglass/log/tinkerglass.log").includes(`switching to ${b.dir}`));
      for (const version of ["0.3.0", "0.4.0"]) assert.equal(tgd(r, "commit", stage(r, { version })).ok, true);
      assert.ok(existsSync(join(r.dir, "vendor/tinkerglass", String(b.dir))), "preload paths remain published");
      await until(() => read(r, "data/tinkerglass/run/session").includes(`healthy=1 dir=${b.dir}`));
    } finally { worker.kill(); await exited(worker); }
  });

  test("overlay tmp and noexec shm have no executable lease-test base", () => {
    assert.equal(leaseBase("1 0 0:1 / / rw - overlay overlay rw\n2 1 0:2 / /dev/shm rw,noexec - tmpfs tmpfs rw"), null);
  });

  test("an uninstall whose FIFO rendezvous was missed is reaped", async () => {
    const r = makeRoot(), tag = join(r.dir, CACHE, "upgrade_info");
    assert.equal(tgd(r, "commit", stage(r)).ok, true);
    mkdirSync(dirname(tag), { recursive: true });
    assert.equal(spawnSync("mkfifo", [tag]).status, 0);
    const remove = spawn(TGD, ["uninstall"], { env: r.env, stdio: "ignore" });
    let timedOut = false;
    const guard = setTimeout(() => { timedOut = true; remove.kill("SIGKILL"); }, 1500);
    try { await finishUninstall(remove, false); } finally { clearTimeout(guard); }
    assert.equal(timedOut, false, "cleanup needed the test watchdog");
  });
  test("a failed guarded revert before the swap keeps the current rollback receipt", () => {
    const r = makeRoot(), a = tgd(r, "commit", stage(r)), b = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    const fail = tgd(withEnv(r, { TG_TEST_REMOUNT_FAIL: "1" }), "revert", String(b.dir), String(b.install_id), String(a.dir));
    assert.equal(fail.swapped, false);
    assert.equal(tgd(r, "status").dir, b.dir);
    assert.equal(installId(r), b.install_id);
    const retry = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    assert.equal(retry.previous, a.dir);
    assert.equal(tgd(r, "revert", String(b.dir), String(retry.install_id), String(a.dir)).current, a.dir);
  });

  test("a failed swap leaves current without a receipt, and no later commit deletes its rollback target", () => {
    const r = makeRoot(), a = tgd(r, "commit", stage(r)), b = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    const block = join(r.dir, "vendor/tinkerglass/.current.new");
    mkdirSync(block);
    assert.match(String(tgd(r, "commit", stage(r, { version: "0.3.0" })).error), /swap current/);
    rmSync(block, { recursive: true });
    assert.equal(tgd(r, "status").dir, b.dir);
    assert.equal(installId(r), "", "unknown: settle and revert need a fresh install");
    assert.equal(tgd(r, "commit", stage(r, { version: "0.4.0" })).previous, b.dir);
    assert.ok(published(r, a.dir));
  });

  test("a commit on top of an unsettled update keeps the last known-good version as its rollback target", () => {
    const r = makeRoot(), a = tgd(r, "commit", stage(r)).dir;
    tgd(r, "commit", stage(r, { version: "0.2.0" }));
    const c = tgd(r, "commit", stage(r, { version: "0.3.0" }));
    assert.equal(c.previous, a);
    assert.deepEqual(tgd(r, "status").other_versions, [a], "the unsettled one is deleted");
    assert.equal(tgd(r, "revert", String(c.dir), String(c.install_id), String(a)).current, a);
  });
  test("an identical pending update returns its idle rollback target to the second installer", async () => {
    const r = makeRoot();
    const a = tgd(r, "commit", stage(r)).dir;
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    const ram = tgd(r, "commit", stage(r, { version: "0.3.0" }), "--ram");
    assert.equal(ram.ok, false, "a RAM try cannot erase the pending real rollback receipt");
    const retry = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    assert.equal(retry.previous, a);
    assert.equal(tgd(r, "revert", String(b.dir), String(b.install_id), String(a)).ok, false);
    writeFileSync(join(r.dir, "ui.mode"), "silent");
    assert.notEqual(await exited(session(r, "start")), 0);
    assert.equal(tgd(r, "revert", String(retry.dir), String(retry.install_id), String(a)).current, a);
  });

  test("boot does not outwait the BACK window on a contended admission lock", async () => {
    const r = makeRoot(), ready = join(r.dir, "locked"), release = join(r.dir, "release");
    installArmed(r);
    for (const f of readdirSync(join(r.dir, CACHE))) unlinkSync(join(r.dir, CACHE, f));
    const holder = spawn("flock", [join(r.dir, "vendor"), "sh", "-c", ': > "$1"; while [ ! -e "$2" ]; do sleep 0.05; done', "sh", ready, release], { stdio: "ignore" });
    let boot: ChildProcess | undefined;
    try {
      await until(() => existsSync(ready));
      boot = session(r, "boot");
      await until(() => boot!.exitCode !== null, 1500);
      assert.equal(boot.exitCode, 0);
      assert.equal(read(r, "ui.log"), "");
      assert.equal(triggerPresent(r), false);
    } finally {
      if (boot?.exitCode === null) { boot.kill(); await exited(boot); }
      writeFileSync(release, ""); await exited(holder);
    }
  });

  test("settle refuses another version's healthy supervisor before cleanup or arming", async () => {
    const r = makeRoot(), a = tgd(r, "commit", stage(r));
    const worker = session(r, "start");
    try {
      await until(() => read(r, "data/tinkerglass/run/session").includes("healthy=1"));
      const b = tgd(r, "commit", stage(r, { version: "0.2.0" }));
      assert.equal(tgd(r, "settle", String(b.dir), String(b.install_id), "arm").ok, false);
      assert.equal(tgd(r, "status").armed, false);
      assert.deepEqual(tgd(r, "status").other_versions, [a.dir]);
    } finally { tgd(r, "stop"); await exited(worker); }
  });

  test("settle does not credit a dead supervisor's report during a session lock probe", async () => {
    const r = makeRoot(), b = tgd(r, "commit", stage(r)), run = join(r.dir, "data/tinkerglass/run");
    const dead = spawnSync("true").pid, ready = join(r.dir, "locked"), release = join(r.dir, "release");
    writeFileSync(join(run, "session"), `mode=start tgd=${dead} ui=${dead} started=1 healthy=1 dir=${b.dir}\n`);
    const probe = spawn("flock", [join(run, "session.lock"), "sh", "-c", ': > "$1"; while [ ! -e "$2" ]; do sleep 0.05; done', "sh", ready, release], { stdio: "ignore" });
    try {
      await until(() => existsSync(ready));
      assert.equal(tgd(r, "settle", String(b.dir), String(b.install_id), "arm").ok, false);
      assert.equal(tgd(r, "status").armed, false);
    } finally { writeFileSync(release, ""); await exited(probe); }
  });
  test("two same-content commits cannot settle or revert on each other's behalf", async () => {
    const r = makeRoot();
    const a = tgd(r, "commit", stage(r, { version: "0.1.0" }));
    const keep = openSync(join(r.dir, "vendor/tinkerglass", String(a.dir), "index"), "r");
    try {
      const first = tgd(r, "commit", stage(r, { version: "0.2.0" }));
      const latest = tgd(r, "commit", stage(r, { version: "0.2.0" }));
      assert.equal(latest.dir, first.dir);
      assert.notEqual(latest.install_id, first.install_id);
      const args = (c: typeof first) => [String(c.dir), String(c.install_id)];
      assert.equal(tgd(r, "revert", ...args(first), String(a.dir)).ok, false);
      await withHealthy(r, () => {
        assert.equal(tgd(r, "settle", ...args(latest), "disarm").ok, true);
        assert.equal(tgd(r, "settle", ...args(first), "arm").ok, false);
        assert.equal(tgd(r, "status").armed, false);
      });
      assert.equal(tgd(r, "commit", stage(r, { version: "0.2.0" })).previous, null);
    } finally { closeSync(keep); }
  });

  test("a start at admission while uninstall is removing the install leaves no supervisor", async () => {
    const r = makeRoot(), tag = join(r.dir, CACHE, "upgrade_info");
    assert.equal(tgd(r, "commit", stage(r)).ok, true);
    mkdirSync(dirname(tag), { recursive: true });
    assert.equal(spawnSync("mkfifo", [tag]).status, 0);
    const remove = spawn(TGD, ["uninstall"], { env: r.env, stdio: "ignore" });
    let writer: number | undefined, start: ChildProcess | undefined, met = false;
    try {
      await until(() => {
        try { writer = openSync(tag, constants.O_WRONLY | constants.O_NONBLOCK); return true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENXIO") throw e; return false; }
      });
      start = session(r, "start");
      met = true;
      const fds = `/proc/${start.pid}/fd`;
      await until(() => read(r, "ui.log").length > 0 || readdirSync(fds).some(fd => {
        try { return readlinkSync(join(fds, fd)) === join(r.dir, "vendor"); }
        catch { return false; }
      }));
      closeSync(writer!); writer = undefined;
      assert.equal(await exited(remove), 0);
      await until(() => start!.exitCode !== null || read(r, "ui.log").length > 0);
      assert.notEqual(start.exitCode, null, "no session survives removal of its lock");
      assert.equal(existsSync(join(r.dir, "data/tinkerglass/run/session.lock")), false);
    } finally {
      if (writer !== undefined) closeSync(writer);
      await finishUninstall(remove, met);
      if (start && start.exitCode === null) { start.kill(); await exited(start); }
    }
  });
  test("installs, swaps current, leaves /vendor read-only, creates data dirs", () => {
    const r = makeRoot();
    const res = tgd(r, "commit", stage(r));
    assert.equal(res.ok, true, JSON.stringify(res));
    const cur = readlinkSync(join(r.dir, "vendor/tinkerglass/current"));
    assert.match(cur, /^v0\.1\.0-[0-9a-f]{8}$/);
    assert.equal(read(r, `vendor/tinkerglass/${cur}/mods/demo/demo.so`), "demo 1");
    assert.ok(vendorRo(r));
    for (const d of ["config", "data/demo", "state", "log", "run/display", "run/demo"])
      assert.ok(existsSync(join(r.dir, "data/tinkerglass", d)), d);
    assert.match(read(r, "data/tinkerglass/state/build"), /10\.00\.67\.17\|test-build/);
    assert.ok(existsSync(join(r.dir, "vendor/tinkerglass/boot.rc")), "the boot rc is part of every version");
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass/stage")), "stage removed");
    const s = tgd(r, "status");
    assert.equal(s.installed, true);
    assert.equal(s.version, "0.1.0");
    assert.equal(s.vendor_ro, true);
  });

  test("skips an index line of spaces as it skips an empty one", () => {
    const r = makeRoot();
    const res = tgd(r, "commit", stage(r, { extra: ["   "] }));
    assert.equal(res.ok, true, String(res.error));
  });

  test("refuses an index built for a different SDK version", () => {
    const r = makeRoot();
    const other = `${device.sdk.split(".")[0]}.99.0`;
    const res = tgd(r, "commit", stage(r, { sdk: other }));
    assert.equal(res.ok, false);
    assert.ok(String(res.error).includes(`index SDK ${other}, runtime SDK ${device.sdk}`), String(res.error));
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
  });

  test("refuses a staged file with the wrong hash and changes nothing", () => {
    const r = makeRoot();
    const res = tgd(r, "commit", stage(r, { corrupt: "mods/demo/demo.so" }));
    assert.equal(res.ok, false);
    assert.match(String(res.error), /hash mismatch/);
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    assert.ok(vendorRo(r));
  });

  test("refuses path traversal and unknown records", () => {
    const r = makeRoot();
    let res = tgd(r, "commit", stage(r, { extra: ["file ../etc/x 0644 file " + "a".repeat(64) + " 1"] }));
    assert.equal(res.ok, false);
    assert.match(String(res.error), /bad path/);
    res = tgd(r, "commit", stage(r, { extra: ["exec rm -rf /"] }));
    assert.equal(res.ok, false);
    assert.match(String(res.error), /unknown record/);
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
  });

  test("fails cleanly when /vendor can't be remounted", () => {
    const r = makeRoot();
    const res = tgd(r, "commit", stage(r));
    assert.equal(res.ok, true);
    const before = readlinkSync(join(r.dir, "vendor/tinkerglass/current"));
    const p = spawnSync(TGD, ["commit", stage(r, { version: "0.2.0" })], {
      env: { ...r.env, TG_TEST_REMOUNT_FAIL: "1" }, encoding: "utf8",
    });
    assert.equal(p.status, 1);
    assert.match(p.stdout, /cannot remount/);
    assert.equal(readlinkSync(join(r.dir, "vendor/tinkerglass/current")), before);
  });

  test("keeps the previous version until finalize; rollback swaps back", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r, { version: "0.1.0" }));
    const v1 = readlinkSync(join(r.dir, "vendor/tinkerglass/current"));
    const res = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    assert.equal(res.previous, v1);
    const v2 = readlinkSync(join(r.dir, "vendor/tinkerglass/current"));
    assert.deepEqual(tgd(r, "status").other_versions, [v1]);
    const rb = tgd(r, "rollback");
    assert.equal(rb.ok, true);
    assert.equal(readlinkSync(join(r.dir, "vendor/tinkerglass/current")), v1);
    assert.ok(!published(r, v2), "the idle replaced version is deleted");
    tgd(r, "commit", stage(r, { version: "0.3.0" }));
    assert.equal(tgd(r, "finalize").ok, true);
    assert.deepEqual(vendorEntries(r), ["boot.rc", "current", String(readlinkSync(join(r.dir, "vendor/tinkerglass/current")))]);
    assert.ok(vendorRo(r));
  });

  test("rollback to a version of another SDK: it runs its own runtime", () => {
    const r = makeRoot();
    const v1 = tgd(r, "commit", stage(r, { version: "0.1.0" })).dir;
    tgd(r, "commit", stage(r, { version: "0.2.0" }));
    const index = join(r.dir, "vendor/tinkerglass", String(v1), "index");
    chmodSync(index, 0o644);
    writeFileSync(index, readFileSync(index, "utf8").replace(/^sdk .*$/m, "sdk 1"));
    const rb = tgd(r, "rollback");
    assert.equal(rb.ok, true, rb.error);
    assert.equal(rb.current, v1);
  });

  test("rollback succeeds after outgoing hub --usb-restore clears usb_host marker", () => {
    const r = makeRoot();
    const v1 = tgd(r, "commit", stage(r, { version: "0.1.0" })).dir;
    const hubScript = `#!/bin/sh\n[ "$1" = "--usb-restore" ] || exit 2\nrm -f "$TG_ROOT/data/tinkerglass/run/hub/usb_host"\nexit 0\n`;
    tgd(r, "commit", stage(r, { version: "0.2.0", hub: hubScript }));
    const marker = join(r.dir, "data/tinkerglass/run/hub/usb_host");
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "client=bf pid=1\n");
    const rb = tgd(r, "rollback");
    assert.equal(rb.ok, true, rb.error);
    assert.equal(rb.current, v1);
    assert.ok(!existsSync(marker), "usb_host marker cleared before swapping current");
    assert.ok(vendorRo(r));
  });

  test("rollback refuses to swap to an earlier SDK version while usb_host marker remains unresolved", () => {
    const r = makeRoot();
    const v1 = tgd(r, "commit", stage(r, { version: "0.1.0" })).dir;
    const failingHub = `#!/bin/sh\nexit 1\n`;
    const v2 = tgd(r, "commit", stage(r, { version: "0.2.0", hub: failingHub })).dir;
    const marker = join(r.dir, "data/tinkerglass/run/hub/usb_host");
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "client=bf pid=1\n");
    const rb = tgd(r, "rollback");
    assert.equal(rb.ok, false);
    assert.match(String(rb.error), /USB peripheral recovery incomplete/);
    assert.equal(readlinkSync(join(r.dir, "vendor/tinkerglass/current")), v2);
    assert.ok(existsSync(marker), "usb_host marker retained on failed recovery");
    assert.notEqual(readlinkSync(join(r.dir, "vendor/tinkerglass/current")), v1);
    assert.ok(vendorRo(r));
  });

  test("uninstall succeeds after outgoing hub --usb-restore clears usb_host marker", () => {
    const r = makeRoot();
    const hubScript = `#!/bin/sh\n[ "$1" = "--usb-restore" ] || exit 2\nrm -f "$TG_ROOT/data/tinkerglass/run/hub/usb_host"\nexit 0\n`;
    tgd(r, "commit", stage(r, { version: "0.1.0", hub: hubScript }));
    const marker = join(r.dir, "data/tinkerglass/run/hub/usb_host");
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "client=bf pid=1\n");
    const res = tgd(r, "uninstall");
    assert.equal(res.ok, true, res.error);
    assert.ok(!existsSync(marker), "usb_host marker cleared before uninstall");
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    assert.ok(vendorRo(r));
  });

  test("uninstall refuses to remove vendor tree or usb_host marker while recovery remains unresolved", () => {
    const r = makeRoot();
    const failingHub = `#!/bin/sh\nexit 1\n`;
    const v1 = tgd(r, "commit", stage(r, { version: "0.1.0", hub: failingHub })).dir;
    const marker = join(r.dir, "data/tinkerglass/run/hub/usb_host");
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "client=bf pid=1\n");
    const res = tgd(r, "uninstall");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /USB peripheral recovery incomplete/);
    assert.equal(readlinkSync(join(r.dir, "vendor/tinkerglass/current")), v1);
    assert.ok(existsSync(marker), "usb_host marker retained on failed uninstall gate");
    assert.ok(vendorRo(r));
  });

  test("a revert publishes the target's boot rc, or removes it and disarms when the target has none", () => {
    const r = makeRoot();
    const rc = join(r.dir, "vendor/tinkerglass/boot.rc");
    const a = tgd(r, "commit", stage(r, { version: "0.1.0", rcData: "on property:dji.tinkerglass.usb=1\n" })).dir;
    const b = tgd(r, "commit", stage(r, { version: "0.2.0", rcData: "on property:dji.tinkerglass.usb=2\n" })).dir;
    assert.equal(readFileSync(rc, "utf8"), "on property:dji.tinkerglass.usb=2\n");
    const rvr = tgd(r, "revert", String(b), installId(r), String(a));
    assert.deepEqual([rvr.ok, rvr.swapped, rvr.current], [true, true, a]);
    assert.equal(readFileSync(rc, "utf8"), "on property:dji.tinkerglass.usb=1\n");
    assert.ok(!existsSync(rc + ".new"));
    assert.ok(vendorRo(r));

    const n = makeRoot();
    const plain = tgd(n, "commit", stage(n, { version: "0.1.0", rc: false })).dir;
    const withRc = tgd(n, "commit", stage(n, { version: "0.2.0" })).dir;
    assert.equal(tgd(n, "arm").ok, true);
    assert.equal(triggerPresent(n), true);
    const rvn = tgd(n, "revert", String(withRc), installId(n), String(plain));
    assert.deepEqual([rvn.ok, rvn.swapped, rvn.current], [true, true, plain]);
    assert.ok(!existsSync(join(n.dir, "vendor/tinkerglass/boot.rc")));
    assert.equal(triggerPresent(n), false, "no trigger armed for the removed rc");
    assert.equal(tgd(n, "status").armed, false);
  });

  test("revert: refused unless `from` is current; when the swap is done, it says so even if /vendor stays writable", () => {
    const r = makeRoot();
    const a = tgd(r, "commit", stage(r, { version: "0.1.0" })).dir;
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" })).dir;
    const stale = tgd(r, "revert", String(a), installId(r), String(b));
    assert.equal(stale.ok, false);
    assert.match(String(stale.error), /a later install replaced it/);
    writeFileSync(join(r.dir, "mounts/ro-fail"), "");
    const res = tgd(r, "revert", String(b), installId(r), String(a));
    assert.deepEqual([res.ok, res.swapped, res.current], [false, true, a]);
    assert.match(String(res.error), /rolled back, but \/vendor is NOT read-only/);
  });

  test("finalize keeps the switched session's executable linked until it stops", async t => {
    const base = leaseBase();
    if (!base) return t.skip(leasePrerequisite);
    const r = makeRoot(base), run = "data/tinkerglass/run", binaries = { "bin/tgd": readFileSync(TGD) };
    const first = tgd(r, "commit", stage(r, { binaries }));
    const exe = join(r.dir, "vendor/tinkerglass", String(first.dir), "bin/tgd");
    const info = () => read(r, `${run}/session`);
    assert.equal(spawnSync(exe, ["start", "--detach"], { env: r.env }).status, 0);
    try {
      await until(() => info().includes("healthy=1"));
      const before = info(), procExe = `/proc/${/tgd=(\d+)/.exec(before)![1]}/exe`;
      const next = tgd(r, "commit", stage(r, { version: "0.2.0", binaries }));
      assert.equal(next.previous, first.dir);
      assert.equal(tgd(r, "revert", String(first.dir), String(first.install_id), String(next.dir)).ok, false);
      assert.equal(info(), before, "a refused revert leaves the session running");
      writeFileSync(join(r.dir, run, "switch.req"), "switch\n");
      await until(() => read(r, "ui.log").includes(`${next.dir}/lib/loader.so`) && info() !== before && info().includes("healthy=1"));
      assert.equal(tgd(r, "finalize").ok, true);
      assert.equal(readlinkSync(procExe), exe);   // not "(deleted)" nor renamed, even though current changed
      assert.deepEqual(tgd(r, "status").other_versions, [first.dir]);
      assert.ok(vendorRo(r));
    } finally { assert.equal(tgd(r, "stop").ok, true); }
    assert.equal(tgd(r, "finalize").ok, true);
    assert.ok(!published(r, first.dir));
    assert.ok(vendorRo(r));
  });

  test("a mapping alone pins a version without making the next install roll back to it", async t => {
    const base = leaseBase();
    if (!base) return t.skip(leasePrerequisite);
    const r = makeRoot(base), so = join(BIN_DIR, "pin.so");
    assert.equal(spawnSync("cc", ["-shared", "-fPIC", "-x", "c", "/dev/null", "-o", so]).status, 0);
    const a = tgd(r, "commit", stage(r, { binaries: { "lib/loader.so": readFileSync(so) } })).dir;
    const mapped = join(r.dir, "vendor/tinkerglass", String(a), "lib/loader.so");
    const holder = spawn("sleep", ["60"], { env: { ...process.env, LD_PRELOAD: mapped }, stdio: "ignore" });
    try {
      const maps = () => readFileSync(`/proc/${holder.pid}/maps`, "utf8");
      await until(() => maps().includes(mapped));
      const b = tgd(r, "commit", stage(r, { version: "0.2.0" })).dir;
      assert.equal(tgd(r, "finalize").ok, true);
      const c = tgd(r, "commit", stage(r, { version: "0.3.0" })).dir;
      const rv = tgd(r, "revert", String(c), installId(r), String(b));
      assert.deepEqual([rv.ok, rv.swapped, rv.current], [true, true, b]);
      assert.deepEqual(tgd(r, "status").other_versions, [a]);
      assert.ok(maps().includes(mapped + "\n"));
      assert.ok(vendorRo(r));
    } finally { holder.kill(); await exited(holder); }
    assert.equal(tgd(r, "finalize").ok, true);
    assert.ok(!published(r, a));
    assert.ok(vendorRo(r));
  });

  test("low space keeps a pending rollback target; a revert frees the space at once", () => {
    const r = makeRoot(), pad = { binaries: { menu: Buffer.alloc(200_000) } };
    const small = withEnv(r, { TG_TEST_VENDOR_BYTES: String(4 * 1024 * 1024 + 500_000) });
    const a = tgd(small, "commit", stage(r, { version: "0.1.0", ...pad })).dir;
    const b = tgd(small, "commit", stage(r, { version: "0.2.0", ...pad })).dir;
    // no finalize: the host lost the goggles during the health check
    const full = tgd(small, "commit", stage(r, { version: "0.3.0", ...pad }));
    assert.equal(full.ok, false);
    assert.match(String(full.error), /not enough space/);
    assert.ok(published(r, a));
    const rv = tgd(r, "revert", String(b), installId(r), String(a));
    assert.deepEqual([rv.ok, rv.swapped, rv.current], [true, true, a]);
    assert.ok(!published(r, b));
    const c = tgd(small, "commit", stage(r, { version: "0.3.0", ...pad }));
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.ok(vendorRo(r));
  });

  test("commands that change the install wait for each other", async () => {
    const r = makeRoot(), locked = join(r.dir, "locked"), release = join(r.dir, "release");
    tgd(r, "commit", stage(r));
    const holder = spawn("flock", [join(r.dir, "vendor"), "sh", "-c", ': > "$1"; while [ ! -e "$2" ]; do sleep 0.05; done', "sh", locked, release], { stdio: "ignore" });
    try {
      await until(() => existsSync(locked));
      const before = remounts(r);
      const fin = spawn(TGD, ["finalize"], { env: r.env, stdio: ["ignore", "pipe", "ignore"] });
      let outp = "";
      fin.stdout!.on("data", (b: Buffer) => { outp += b; });
      await sleep(500);
      assert.equal(fin.exitCode, null, "finalize waits for the lock");
      assert.equal(remounts(r), before, "and has not touched /vendor");
      writeFileSync(release, "");
      assert.equal(await exited(fin), 0);
      assert.match(outp, /^kept v/);
    } finally { writeFileSync(release, ""); await exited(holder); }
  });

  test("a vendor root that is a symlink: nothing behind it is touched", () => {
    const r = makeRoot(), outside = join(r.dir, "outside");
    mkdirSync(join(outside, "v9.9.9-dead"), { recursive: true });
    writeFileSync(join(outside, "boot.rc"), "x");
    symlinkSync(outside, join(r.dir, "vendor/tinkerglass"));
    assert.equal(tgd(r, "finalize").ok, false);
    assert.equal(tgd(r, "uninstall").ok, false);
    assert.equal(tgd(r, "commit", stage(r)).ok, false);
    assert.deepEqual(readdirSync(outside).sort(), ["boot.rc", "v9.9.9-dead"]);
    assert.ok(vendorRo(r));
  });

  test("an unreadable current fails closed: nothing is deleted", () => {
    const r = makeRoot();
    const a = tgd(r, "commit", stage(r, { version: "0.1.0" })).dir;
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" })).dir;
    const cur = join(r.dir, "vendor/tinkerglass/current");
    const id = installId(r);
    for (const bad of [() => writeFileSync(cur, "not a symlink"), () => symlinkSync(`${b}/`, cur)]) {
      unlinkSync(cur);
      bad();
      assert.equal(tgd(r, "finalize").ok, false);
      assert.equal(tgd(r, "commit", stage(r, { version: "0.3.0" })).ok, false);
      assert.equal(tgd(r, "revert", String(b), id, String(a)).ok, false);
      assert.ok(existsSync(join(r.dir, "vendor/tinkerglass", String(a))) && existsSync(join(r.dir, "vendor/tinkerglass", String(b))));
    }
  });

  test("rollback with operands of an older syntax is refused, not done unguarded", () => {
    const r = makeRoot();
    const a = tgd(r, "commit", stage(r, { version: "0.1.0" })).dir;
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" })).dir;
    const p = spawnSync(TGD, ["rollback", String(a), String(b)], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 2);
    assert.equal(readlinkSync(join(r.dir, "vendor/tinkerglass/current")), b);
  });

  test("settle: bound to the install that asks, boot start included; a cleanup failure is a warning", async (t) => {
    if (process.getuid?.() === 0) return t.skip("root ignores the directory permissions that make the cleanup fail");
    const r = makeRoot();
    const a = tgd(r, "commit", stage(r, { version: "0.1.0" })).dir;
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" })).dir;
    const stale = tgd(r, "settle", String(a), installId(r), "arm");
    assert.match(String(stale.error), /a later install replaced it/);
    assert.equal(stale.cleanup, null, "refused before any cleanup");
    assert.equal(tgd(r, "status").armed, false, "boot start untouched");
    const stuck = join(r.dir, "vendor/tinkerglass/.build-v9.9.9-x");
    mkdirSync(stuck); writeFileSync(join(stuck, "f"), "x"); chmodSync(stuck, 0o555);
    await withHealthy(r, () => {
      const res = tgd(r, "settle", String(b), installId(r), "arm");
      chmodSync(stuck, 0o755);
      assert.deepEqual([res.ok, res.cleanup, res.boot], [true, "failed (see the log)", "armed"]);
      assert.ok(vendorRo(r));
      writeFileSync(join(r.dir, "mounts/ro-fail"), "");
      const ro = tgd(r, "settle", String(b), installId(r), "disarm");
      assert.equal(ro.ok, false);
      assert.match(String(ro.error), /NOT read-only/);
      assert.equal(tgd(r, "status").armed, true, "no boot start change after a hard failure");
    });
  });

  test("revert reports the swap even when the directory could not be synced", () => {
    const r = makeRoot();
    const a = tgd(r, "commit", stage(r, { version: "0.1.0" })).dir;
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" })).dir;
    const res = tgd(withEnv(r, { TG_TEST_FSYNC_FAIL: "1" }), "revert", String(b), installId(r), String(a));
    assert.deepEqual([res.ok, res.swapped, res.current], [false, true, a]);
    assert.match(String(res.error), /not synced/);
    assert.equal(readlinkSync(join(r.dir, "vendor/tinkerglass/current")), a);
  });

  test("leftovers of earlier builds are deleted once idle; other names stay", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r, { version: "0.1.0" }));
    const vroot = join(r.dir, "vendor/tinkerglass");
    const names = [`.retired-${"e".repeat(32)}-0-v9.9.9-x`, ".retired-odd", ".tmp-v8.8.8-x", ".build-v7.7.7-x", ".build-busy", "notes"];
    for (const n of names) { mkdirSync(join(vroot, n)); writeFileSync(join(vroot, n, "f"), "x"); }
    const fd = openSync(join(vroot, ".build-busy/f"), "r");
    try { assert.equal(tgd(r, "finalize").ok, true); } finally { closeSync(fd); }
    assert.deepEqual(vendorEntries(r).filter((e) => names.includes(e)), [".build-busy", "notes"]);
    assert.equal(tgd(r, "finalize").ok, true);
    assert.deepEqual(vendorEntries(r).filter((e) => names.includes(e)), ["notes"]);
  });

  test("low space with nothing current: idle orphaned versions are deleted", () => {
    const r = makeRoot(), pad = { binaries: { menu: Buffer.alloc(200_000) } };
    const small = withEnv(r, { TG_TEST_VENDOR_BYTES: String(4 * 1024 * 1024 + 500_000) });
    tgd(small, "commit", stage(r, { version: "0.1.0", ...pad }));
    const b = tgd(small, "commit", stage(r, { version: "0.2.0", ...pad })).dir;
    unlinkSync(join(r.dir, "vendor/tinkerglass/current"));   // as an older uninstall left a busy version
    const c = tgd(small, "commit", stage(r, { version: "0.3.0", ...pad }));
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.ok(!published(r, b));
  });

  test("in a RAM try, an idle replaced version is deleted at once", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r, { version: "0.1.0" }), "--ram");
    const b = tgd(r, "commit", stage(r, { version: "0.2.0" }), "--ram").dir;
    tgd(r, "commit", stage(r, { version: "0.3.0" }), "--ram");
    assert.ok(!published(r, b), "unsettled and no rollback target");
    assert.equal(tgd(r, "leave-ram").ok, true);
    assert.deepEqual(vendorEntries(r), []);
  });

  test("a full RAM try refuses a new version but takes one it already holds", () => {
    const r = withEnv(makeRoot(), { TG_TEST_RAM_BYTES: "600000" }), pad = { binaries: { menu: Buffer.alloc(200_000) } };
    const a = tgd(r, "commit", stage(r, { version: "0.1.0", ...pad }), "--ram").dir;
    assert.equal(tgd(r, "commit", stage(r, { version: "0.2.0", ...pad }), "--ram").ok, true);
    const full = tgd(r, "commit", stage(r, { version: "0.3.0", ...pad }), "--ram");
    assert.match(String(full.error), /the RAM try is full/);
    const again = tgd(r, "commit", stage(r, { version: "0.1.0", ...pad }), "--ram");
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.dir, a);
  });

  test("uninstall --purge from the installed tgd works past a broken data dir", () => {
    const r = makeRoot();
    const v = tgd(r, "commit", stage(r, { binaries: { "bin/tgd": readFileSync(TGD) } })).dir;
    const cfg = join(r.dir, "data/tinkerglass/config");
    rmSync(cfg, { recursive: true });
    writeFileSync(cfg, "not a directory");
    const p = spawnSync(join(r.dir, "vendor/tinkerglass", String(v), "bin/tgd"), ["uninstall", "--purge"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stdout, /^removed with config and data/);
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass")), "the temp folder with it");
  });

  test("an installed tgd uninstalls from its copy in the temp folder, which goes too (config and data stay)", () => {
    const r = makeRoot();
    const v = tgd(r, "commit", stage(r, { binaries: { "bin/tgd": readFileSync(TGD) } })).dir;
    const p = spawnSync(join(r.dir, "vendor/tinkerglass", String(v), "bin/tgd"), ["uninstall"], { env: r.env, encoding: "utf8" });
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stdout, /^removed; config and data kept/);
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass/tmp")), "no copy left: the temp folder is not user data");
    assert.ok(existsSync(join(r.dir, "data/tinkerglass/config")));
  });

  test("the boot rc is installed at a fixed path; a reinstall keeps it byte-identical", () => {
    const r = makeRoot();
    installArmed(r);
    assert.equal(read(r, "vendor/tinkerglass/boot.rc"), "service tinkerglass_boot /x\n");
    assert.equal(tgd(r, "status").boot_start_installed, true);
    tgd(r, "commit", stage(r, { version: "0.2.0" }));
    assert.equal(read(r, "vendor/tinkerglass/boot.rc"), "service tinkerglass_boot /x\n");
    assert.equal(tgd(r, "status").armed, true, "a reinstall keeps the armed state");
  });

  test("a version without a boot_rc record removes it and disarms", () => {
    const r = makeRoot();
    installArmed(r);
    tgd(r, "commit", stage(r, { version: "0.2.0", rc: false }));
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass/boot.rc")));
    assert.equal(tgd(r, "status").armed, false);
    assert.equal(triggerPresent(r), false);
  });

  test("a no-rc commit cannot report success if the armed marker stays", () => {
    const r = makeRoot();
    installArmed(r);
    const marker = join(r.dir, "data/tinkerglass/state/armed");
    unlinkSync(marker); mkdirSync(marker);
    const res = tgd(r, "commit", stage(r, { version: "0.2.0", rc: false }));
    assert.equal(res.ok, false);
    assert.match(String(res.error), /armed marker/);
    assert.equal(res.install_id, installId(r));
    assert.equal(triggerPresent(r), false);
  });

  test("a stale boot rc after a swap cannot boot a version that declares none", async () => {
    const r = makeRoot();
    installArmed(r);
    const idx = join(r.dir, "vendor/tinkerglass/current/index");
    writeFileSync(idx, readFileSync(idx, "utf8").replace(/^boot_rc .*\n/m, ""));
    const worker = session(r, "boot");
    try {
      await until(() => worker.exitCode !== null || !!read(r, "ui.log"));
      assert.equal(read(r, "ui.log"), "");
      assert.equal(triggerPresent(r), false);
    } finally { if (worker.exitCode === null) worker.kill(); await exited(worker); }
  });

  test("tgd never touches /vendor/etc/init", () => {
    const r = makeRoot();
    mkdirSync(join(r.dir, "vendor/etc/init"), { recursive: true });
    installArmed(r);
    assert.equal(tgd(r, "uninstall").ok, true);
    assert.deepEqual(readdirSync(join(r.dir, "vendor/etc/init")), []);
  });

  test("usb switch: refused while the mode is off, a no-op when it is active", () => {
    const r = makeRoot();
    mkdirSync(join(r.dir, "data/tinkerglass/state"), { recursive: true });
    const disabled = tgd(r, "usb", "off");
    assert.deepEqual([disabled.enabled, disabled.active], [false, false], disabled.line);
    const off = tgd(r, "usb", "switch");
    assert.equal(off.ok, false);
    assert.match(String(off.error), /USB mode is off/);
    assert.equal(tgd(r, "usb", "on").enabled, true);
    mkdirSync(join(r.dir, "props"), { recursive: true });
    writeFileSync(join(r.dir, "props/sys.usb.state"), device.usb.config_mode);
    const udc = join(r.dir, "sys/kernel/config/usb_gadget/g1/UDC");
    mkdirSync(dirname(udc), { recursive: true });
    writeFileSync(udc, "musb-hdrc.0\n");
    const on = tgd(r, "usb", "switch");
    assert.deepEqual([on.ok, on.switching, on.active], [true, false, true]);
  });

  test("usb switch: refused before touching USB while an rc with another layout is loaded, status says restart", () => {
    const r = makeRoot();
    mkdirSync(join(r.dir, "data/tinkerglass/state"), { recursive: true });
    const ffs = join(r.dir, "dev/usb-ffs");
    mkdirSync(join(ffs, device.usb.functions.link0), { recursive: true });
    assert.equal(tgd(r, "usb").restart, true);
    assert.match(String(tgd(r, "status").usb), /older boot\.rc is loaded/);
    const old = tgd(r, "usb", "switch");
    assert.equal(old.ok, false);
    assert.match(String(old.error), /older boot\.rc is loaded; restart the goggles once/);
    for (const prop of ["ctl.loadrc", "ctl.log", "dji.tinkerglass.ping", "sys.usb.config"])
      assert.equal(existsSync(join(r.dir, "props", prop)), false, `${prop} untouched`);
    mkdirSync(join(r.dir, "props"), { recursive: true });
    writeFileSync(join(r.dir, "props/dji.tinkerglass.usb_layout"), "tinkerglass");
    assert.equal(tgd(r, "usb").restart, true, "the previous layout's rc");
    writeFileSync(join(r.dir, "props/dji.tinkerglass.usb_layout"), device.usb.config_mode);
    assert.equal(tgd(r, "usb").restart, true, "the old link layout names the same USB mode");
    writeFileSync(join(r.dir, "props/dji.tinkerglass.usb_layout"), device.usb.layout);
    assert.equal(tgd(r, "usb").restart, false);
    assert.doesNotMatch(String(tgd(r, "status").usb), /older boot\.rc/);
    const now = tgd(r, "usb", "switch");
    assert.deepEqual([now.ok, now.switching], [true, true]);
  });

  test("usb restart: against the installed boot.rc, not this build's layout (a host's newer server)", () => {
    const r = makeRoot();
    mkdirSync(join(r.dir, "data/tinkerglass/state"), { recursive: true });
    mkdirSync(join(r.dir, "dev/usb-ffs", device.usb.functions.link0), { recursive: true });
    mkdirSync(join(r.dir, "props"), { recursive: true });
    const rc = readFileSync(join(REPO, "device/runtime/boot/boot.rc"), "utf8");
    assert.match(rc, new RegExp(`\\n    setprop dji\\.tinkerglass\\.usb_layout ${device.usb.layout}\\n`));
    mkdirSync(join(r.dir, "vendor/tinkerglass"), { recursive: true });
    // an rc from before layouts (0.4.0): it records none, and it is what init loaded
    writeFileSync(join(r.dir, "vendor/tinkerglass/boot.rc"), rc.replace(/\n *setprop dji\.tinkerglass\.usb_layout .*/, ""));
    assert.equal(tgd(r, "usb").restart, false, "the installed rc is the loaded one");
    writeFileSync(join(r.dir, "props/dji.tinkerglass.usb_layout"), device.usb.layout);
    assert.equal(tgd(r, "usb").restart, true, "a newer rc is loaded than installed");
    writeFileSync(join(r.dir, "vendor/tinkerglass/boot.rc"), rc);
    assert.equal(tgd(r, "usb").restart, false);
    rmSync(join(r.dir, "props/dji.tinkerglass.usb_layout"));
    assert.equal(tgd(r, "usb").restart, true, "an update without a restart");
  });

  test("usb switch: refused when the loaded rc answers the ping with another layout and set up nothing", async () => {
    const r = makeRoot();
    mkdirSync(join(r.dir, "data/tinkerglass/state"), { recursive: true });
    mkdirSync(join(r.dir, "props"), { recursive: true });
    // a boot start parsed the previous rc but never set up the functions (BACK bypass, USB mode
    // off); playing init, answer its ping as that rc did
    const run = (pong: string) => new Promise<{ ok: boolean; error?: string }>((done) => {
      const c = spawn(TGD, ["usb", "switch"], { env: r.env, stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      c.stdout!.on("data", (b) => { out += b; });
      const t = setInterval(() => {
        if (read(r, "props/dji.tinkerglass.ping").trim() === "1" && read(r, "props/dji.tinkerglass.pong").trim() === "0")
          writeFileSync(join(r.dir, "props/dji.tinkerglass.pong"), pong);
      }, 20);
      c.on("exit", (code) => { clearInterval(t); done({ ok: code === 0, error: out.trim().split("\n").pop() }); });
    });
    const old = await run("1");
    assert.equal(old.ok, false);
    assert.match(String(old.error), /older boot\.rc is loaded; restart the goggles once/);
    for (const prop of ["ctl.loadrc", "sys.usb.config", "dji.tinkerglass.usb"])
      assert.equal(existsSync(join(r.dir, "props", prop)), false, `${prop} untouched`);
    rmSync(join(r.dir, "props/dji.tinkerglass.ping"));
    const now = await run(device.usb.layout);
    assert.equal(now.ok, true, "this version's rc answers with its own layout");
  });

  test("arm needs the boot rc installed", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r, { rc: false }));
    const res = tgd(r, "arm");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /not installed/);
  });

  test("arm plants both trigger files, disarm removes them and keeps other tags", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    mkdirSync(join(r.dir, CACHE), { recursive: true });
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), "upgrade_tag:someone_else\nvalue:1\n");
    assert.equal(tgd(r, "arm").ok, true);
    const t = triggerFiles(r);
    assert.match(t.tag, /^upgrade_tag:someone_else\nvalue:1\n/m, "the foreign tag is kept first");
    const len = Buffer.byteLength(t.block);
    assert.match(t.tag, new RegExp(`upgrade_tag:client_saved_cmd_size\\nvalue:0x${len.toString(16)}\\n`));
    assert.match(t.block, /setprop dji\.tinkerglass\.boot 1/);
    assert.match(t.block, /upgrade_test/);
    assert.ok(len < 4096);
    assert.equal(triggerPresent(r), true);
    assert.equal(tgd(r, "disarm").ok, true);
    assert.equal(triggerFiles(r).tag, "upgrade_tag:someone_else\nvalue:1\n");
    assert.equal(triggerFiles(r).block, "");
    assert.equal(tgd(r, "status").armed, false);
  });

  test("arming twice does not duplicate the tag", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    assert.equal(tgd(r, "arm").ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    assert.equal(triggerFiles(r).tag.match(/upgrade_tag:client_saved_cmd_size/g)?.length, 1);
  });

  test("arm refuses while the kill switch is on, and needs a real install", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    assert.equal(tgd(r, "safe", "on").ok, true);
    const res = tgd(r, "arm");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /kill switch/);
    assert.equal(tgd(r, "safe", "off").ok, true);
    tgd(r, "commit", stage(r, { version: "0.2.0" }), "--ram");
    const ram = tgd(r, "arm");
    assert.equal(ram.ok, false);
    assert.match(String(ram.error), /RAM/);
  });

  test("uninstall removes /vendor files and state, keeps config and data", () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, "data/tinkerglass/config/demo.conf"), "x=1\n");
    for (const d of ["stage", "uploads"]) mkdirSync(join(r.dir, "data/tinkerglass", d, "files"), { recursive: true });   // as 0.4.0 left them
    const res = tgd(r, "uninstall");
    assert.equal(res.ok, true);
    assert.equal(res.left, 0);
    for (const d of ["stage", "uploads"]) assert.ok(!existsSync(join(r.dir, "data/tinkerglass", d)), `0.4.0's ${d} removed`);
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
    assert.equal(triggerFiles(r).tag + triggerFiles(r).block, "", "no trigger left for the next boot");
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass/state")));
    assert.equal(read(r, "data/tinkerglass/config/demo.conf"), "x=1\n");
    assert.ok(vendorRo(r));
    assert.equal(tgd(r, "uninstall", "--purge").ok, true);
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass")));
  });

  test("commit moves a data tree left in /data/vendor (relabeled at boot on some units) and removes it", () => {
    const r = makeRoot();
    const old = join(r.dir, "data/vendor/tinkerglass");
    for (const d of ["config", "data/demo", "state", "log", "run/hub"]) mkdirSync(join(old, d), { recursive: true });
    writeFileSync(join(old, "config/demo.conf"), "x=1\n");
    writeFileSync(join(old, "data/demo/pic"), "p");
    writeFileSync(join(old, "log/tinkerglass.log"), "earlier\n");
    writeFileSync(join(old, "state/disabled"), "1\n");
    writeFileSync(join(old, "state/install_id.next"), `vendor ${"a".repeat(32)} v0.0.1-x -\n`);
    const res = tgd(r, "commit", stage(r));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(read(r, "data/tinkerglass/config/demo.conf"), "x=1\n");
    assert.equal(read(r, "data/tinkerglass/data/demo/pic"), "p");
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /^earlier\n[\s\S]*data tree moved/);
    assert.match(read(r, "data/tinkerglass/state/build"), /test-build/);
    assert.equal(read(r, "data/tinkerglass/state/disabled"), "1\n", "the kill switch moves too, next to the new install receipt");
    assert.ok(!existsSync(old), "old tree removed");
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass/state/install_id.next")), "the second receipt slot of earlier builds goes");
  });

  test("a commit removes the second receipt slot an earlier build left", () => {
    const r = makeRoot();
    installArmed(r);
    const next = join(r.dir, "data/tinkerglass/state/install_id.next");
    writeFileSync(next, `vendor ${"a".repeat(32)} ${tgd(r, "status").dir} -\n`);
    const res = tgd(r, "commit", stage(r, { version: "0.2.0" }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(!existsSync(next));
    assert.equal(installId(r), res.install_id);
  });

  test("uninstall --purge also removes a data tree left in /data/vendor", () => {
    const r = makeRoot();
    installArmed(r);
    mkdirSync(join(r.dir, "data/vendor/tinkerglass/config"), { recursive: true });
    tgd(r, "uninstall", "--purge");
    assert.ok(!existsSync(join(r.dir, "data/vendor/tinkerglass")));
  });

  test("uninstall keeps a busy version, inert, until a later uninstall finds it idle", () => {
    const r = makeRoot();
    installArmed(r);
    const v = tgd(r, "status").dir, fd = openSync(join(r.dir, "vendor/tinkerglass", String(v), "index"), "r");
    try {
      assert.equal(tgd(r, "uninstall").left, 1);
      assert.deepEqual(vendorEntries(r), [v], "no current, no boot rc");
    } finally { closeSync(fd); }
    assert.equal(tgd(r, "uninstall").left, 0);
    assert.ok(!existsSync(join(r.dir, "vendor/tinkerglass")));
  });
});
