// Two-domain /vendor push executor tests with a fake device and fake dji_services runner.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { flatVendorPath, pushVendorFiles, removeVendorFiles, serviceCommandBytes, serviceCommandFits, serviceInstallCommand, uniqueStagePaths, vendorIsRo, vendorIsRw } from "../src/vendorpush.ts";
import { blackboxCommandPayload, blackboxServiceFrame, blackboxServicePayload } from "../src/duml.ts";
import { firmware as firmwareContract } from "../src/contract.ts";

interface Entry { data: Uint8Array; mode: string }

function fakeDevice(corrupt?: string) {
  const files = new Map<string, Entry>();
  let rw = false;
  const commands: string[] = [];
  const dev: Device & { files: Map<string, Entry>; commands: string[]; isRw: () => boolean } = {
    label: "fake-n3",
    files,
    commands,
    isRw: () => rw,
    async sh(cmd: string): Promise<ShellResult> {
      commands.push(cmd);
      if (cmd === "mount -o remount,rw /vendor") { rw = true; return { out: "", code: 0 }; }
      if (cmd === "mount -o remount,ro /vendor") { rw = false; return { out: "", code: 0 }; }
      if (cmd === "mount") return { out: `/dev/block/by-name/vendor /vendor ext4 ${rw ? "rw" : "ro"},seclabel 0 0\n`, code: 0 };
      const rm = /^rm -f '([^']+)'$/.exec(cmd);
      if (rm) { files.delete(rm[1]); return { out: "", code: 0 }; }
      return { out: "", code: 0 };
    },
    async push(path: string, data: Uint8Array, mode = 0o644) {
      files.set(path, { data: new Uint8Array(data), mode: mode.toString(8) });
    },
    async pull(path: string) {
      const e = files.get(path);
      if (!e) throw new Error(`no file ${path}`);
      if (corrupt && path === corrupt) return new Uint8Array([0, 1, 2]);
      return new Uint8Array(e.data);
    },
  };
  return dev;
}

function serviceRunner(dev: { files: Map<string, Entry> }) {
  const cmds: string[] = [];
  const run = async (cmd: string) => {
    cmds.push(cmd);
    const m = /^cp '([^']+)' '([^']+)' && sync && mv '([^']+)' '([^']+)' && chmod (\d+) '([^']+)' && sync && rm -f '([^']+)'$/.exec(cmd);
    if (!m) throw new Error(`unexpected service command: ${cmd}`);
    const [, stage, tmp, tmp2, dest, mode, dest2, rm] = m;
    const src = dev.files.get(stage);
    if (!src) throw new Error(`service cannot read stage ${stage}`);
    dev.files.set(tmp, { data: src.data, mode: "0644" });
    const moved = dev.files.get(tmp)!;
    dev.files.delete(tmp);
    dev.files.set(dest, { data: moved.data, mode });
    dev.files.delete(rm);
    if (tmp2 !== tmp || dest2 !== dest) throw new Error("temp/final path mismatch");
  };
  return { run, cmds };
}

test("flat /vendor path rules and mount checks", () => {
  assert.equal(flatVendorPath("/vendor/tg_loader.so"), "tg_loader.so");
  assert.throws(() => flatVendorPath("/vendor/sub/x.so"), /flat files directly/);
  assert.throws(() => flatVendorPath("/vendor/.hidden"), /flat files directly/);
  assert.throws(() => flatVendorPath("/system/x.so"), /not a \/vendor file/);
  const { stage, tmp } = uniqueStagePaths("/data/dji", "/vendor/tg_loader.so");
  assert.match(`${stage} ${tmp}`, /^\/data\/dji\/(\.tg_[0-9a-f]{8}) \/vendor\/\1$/);
  assert.equal(serviceInstallCommand("/data/dji/.tg_p", "/vendor/tg_a.so", "0755", "/vendor/.tg_tmp"),
    "cp '/data/dji/.tg_p' '/vendor/.tg_tmp' && sync && mv '/vendor/.tg_tmp' '/vendor/tg_a.so' && chmod 0755 '/vendor/tg_a.so' && sync && rm -f '/data/dji/.tg_p'");
  assert.equal(vendorIsRw("/dev/x /vendor ext4 rw,seclabel 0 0\n"), true);
  assert.equal(vendorIsRw("/dev/x /vendor ext4 ro,seclabel 0 0\n"), false);
  assert.equal(vendorIsRo("/dev/x /vendor ext4 ro,seclabel 0 0\n"), true);
  assert.equal(vendorIsRo("/dev/x /vendor ext4 rw,seclabel 0 0\n"), false);
});

test("pushVendorFiles pushes, verifies and remounts ro", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const dev = fakeDevice();
  const svc = serviceRunner(dev);
  const logs: string[] = [];
  const a = new TextEncoder().encode("loader-bytes");
  const b = new TextEncoder().encode("mod-bytes");
  await pushVendorFiles(dev, fw, [
    { dest: "/vendor/tg_loader.so", data: a, mode: "0755" },
    { dest: "/vendor/tg_analog.so", data: b },
  ], svc.run, (s) => logs.push(s));
  assert.equal(dev.isRw(), false);
  assert.deepEqual(dev.files.get("/vendor/tg_loader.so"), { data: a, mode: "0755" });
  assert.deepEqual(dev.files.get("/vendor/tg_analog.so"), { data: b, mode: "0644" });
  assert.equal([...dev.files.keys()].filter((k) => k.endsWith(".tg_p") || k.includes(".tg_tmp")).length, 0);
  assert.equal(svc.cmds.length, 2);
  const rwIdx = dev.commands.indexOf("mount -o remount,rw /vendor");
  const roIdx = dev.commands.lastIndexOf("mount -o remount,ro /vendor");
  assert.ok(rwIdx >= 0 && roIdx > rwIdx);
  assert.ok(logs.some((l) => l.includes("verified")));
});

test("pushVendorFiles rejects a corrupted file and still remounts ro", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const dev = fakeDevice("/vendor/tg_bad.so");
  const svc = serviceRunner(dev);
  await assert.rejects(() => pushVendorFiles(dev, fw, [
    { dest: "/vendor/tg_bad.so", data: new TextEncoder().encode("good-bytes") },
  ], svc.run), /verification failed for \/vendor\/tg_bad.so/);
  assert.equal(dev.isRw(), false);
  assert.ok(dev.commands.includes("mount -o remount,ro /vendor"));
});

test("pushVendorFiles refuses non-flat destinations before touching the device", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const dev = fakeDevice();
  const svc = serviceRunner(dev);
  await assert.rejects(() => pushVendorFiles(dev, fw, [
    { dest: "/vendor/sub/tg_x.so", data: new Uint8Array([1]) },
  ], svc.run), /flat files directly/);
  assert.equal(dev.commands.length, 0);
  assert.equal(dev.isRw(), false);
});

test("dji_services blackbox service frames accept arbitrary short commands; ADB command keeps its allowlist", () => {
  const n3 = firmwareContract.platforms.zv300.blackbox;
  const cmd = "cp '/data/dji/.tg_push_tg_a.so' '/vendor/.tg_a.so.tg_tmp' && sync";
  const payload = blackboxServicePayload(cmd, n3);
  const client = new TextDecoder().decode(payload.subarray(4, payload.length - 1));
  assert.equal(client, `foo;${cmd}`);
  assert.equal(payload[3], client.length);
  const frame = blackboxServiceFrame(cmd, n3.seq, n3);
  assert.equal(frame[0], 0x55);
  assert.equal(frame[4], n3.sender);
  assert.equal(frame[5], n3.target);
  assert.throws(() => blackboxCommandPayload("cp a b", n3), /blackbox command not allowed/);
  assert.doesNotThrow(() => blackboxCommandPayload("sh /data/dji/tg-adb.sh", n3));
  assert.throws(() => blackboxServicePayload("x".repeat(251), n3), /exceeds 254 bytes/);
  assert.equal(serviceCommandFits("echo hi", n3), true);
  assert.equal(serviceCommandFits("x".repeat(251), n3), false);
  assert.equal(serviceCommandBytes("abc", n3), 7);
});

for (const operation of ["install", "remove"]) {
  test(operation + " restores read-only mode when the initial mount check fails", async () => {
    const dev = fakeDevice();
    const fw = firmwareInfo("01.00.0900", "zv300");
    const { run, cmds } = serviceRunner(dev);
    const shell = dev.sh;
    dev.sh = async cmd => cmd === "mount" && dev.isRw()
      ? { code: 1, out: "mount state unavailable" }
      : shell(cmd);
    const dest = "/vendor/tg_loader.so";
    await assert.rejects(operation === "install"
      ? pushVendorFiles(dev, fw, [{ dest, data: new Uint8Array([1]) }], run)
      : removeVendorFiles(dev, fw, [dest], run), /mount state unavailable/);
    assert.equal(dev.isRw(), false);
    assert.equal(dev.files.size, 0);
    assert.deepEqual(cmds, []);
    assert.deepEqual(dev.commands.slice(-2), ["mount -o remount,ro /vendor", "mount"]);
  });
}

test("missing mount information cannot confirm read-only mode", () => {
  assert.equal(vendorIsRo(""), false);
  assert.equal(vendorIsRo("/dev/x /data ext4 ro 0 0"), false);
});

test("a bad mode anywhere in the batch fails before remount or staging", async () => {
  const dev = fakeDevice();
  const fw = firmwareInfo("01.00.0900", "zv300");
  for (const mode of ["0777", "755", "0644 "]) {
    assert.throws(() => serviceInstallCommand("stage", "/vendor/tg_a", mode, "tmp"), /invalid file mode/);
    await assert.rejects(pushVendorFiles(dev, fw, [
      { dest: "/vendor/tg_a", data: new Uint8Array() },
      { dest: "/vendor/tg_b", data: new Uint8Array(), mode },
    ], async () => {}), /invalid file mode/);
  }
  assert.deepEqual(dev.commands, []);
  assert.equal(dev.files.size, 0);
});
