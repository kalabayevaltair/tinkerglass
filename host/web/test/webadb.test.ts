import assert from "node:assert/strict";
import { test } from "node:test";
import { AdbDaemonTransport } from "@yume-chan/adb";
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import { HANDSHAKE_MS, WebAdbDevice } from "../src/lib/webadb.ts";
import { pushFile } from "#core/device.ts";

test("an in-place WebADB reconnect cannot swap the goggles behind revealed settings", async (t) => {
  const opened: string[] = [];
  const usb = (serial: string) => ({ serial, raw: { vendorId: 1, serialNumber: serial }, async connect() { opened.push(serial); } });
  const a = usb("goggles-a"), b = usb("goggles-b"), aBack = usb("goggles-a");
  let granted = [a, b];
  const manager = { async getDevices() { return granted; } };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: manager });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(AdbDaemonTransport, "authenticate", async ({ serial }: { serial: string }) =>
    ({ serial, clientFeatures: [], async close() {} }));
  t.mock.method(WebAdbDevice.prototype, "sh", async function (this: WebAdbDevice, cmd: string) {
    const out = cmd.startsWith("getenforce") ? "Permissive" : cmd.includes("config get ")
      ? JSON.stringify({ ok: true, config: { ap_psk: `fixture-${this.adb.serial}` } }) : "";
    return { code: 0, out };
  });

  const dev = await WebAdbDevice.connect(false);
  const psk = async () => JSON.parse((await dev.sh("tgd config get network")).out).config.ap_psk;
  assert.equal(await psk(), "fixture-goggles-a");
  granted = [b, aBack];
  await dev.reconnect();
  assert.equal(await psk(), "fixture-goggles-a");
  assert.deepEqual(opened, [a.serial, aBack.serial]);
  assert.equal(dev.usb, aBack.raw);
  assert.equal(dev.adb.serial, a.serial);
});

test("an ADB claim refused by a USB state change is retried, not taken for another program", async (t) => {
  let connects = 0;
  const connection = { inEndpoint: { endpointNumber: 1 }, outEndpoint: { endpointNumber: 2 } };
  const device = {
    serial: "goggles-a", raw: { vendorId: 1, serialNumber: "goggles-a", async close() {} },
    async connect() {
      connects++;
      // the page's own link side closed this USBDevice a moment ago
      if (connects < 3) throw Object.assign(new Error("Failed to execute 'transferIn' on 'USBDevice': An operation that changes the device state is in progress."), { name: "InvalidStateError" });
      return connection;
    },
  };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return [device]; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => ({ code: 0, out: cmd.startsWith("getenforce") ? "Permissive" : "" }));
  t.mock.method(AdbDaemonTransport, "authenticate", async () => ({ serial: "goggles-a", clientFeatures: [], async close() {} }));

  const dev = await WebAdbDevice.connect(false);
  assert.equal(connects, 3);
  assert.equal(dev.adb.serial, "goggles-a");
});

test("an ADB handshake that gets no answer is tried once more on a reset connection, then fails", async (t) => {
  const calls: string[] = [];
  const raw = {
    vendorId: 1, serialNumber: "goggles-a",
    async close() { calls.push("close"); },
    async clearHalt(dir: string) { calls.push(`clearHalt ${dir}`); },
  };
  const connection = { inEndpoint: { endpointNumber: 1 }, outEndpoint: { endpointNumber: 2 } };
  const device = { serial: "goggles-a", raw, async connect() { calls.push("connect"); return connection; } };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return [device]; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => ({ code: 0, out: cmd.startsWith("getenforce") ? "Permissive" : "" }));
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let answers = [false, true];
  let asked = 0;
  t.mock.method(AdbDaemonTransport, "authenticate", () => {
    calls.push("CNXN");
    asked++;
    return answers.shift() ? Promise.resolve({ serial: "goggles-a", clientFeatures: [], async close() {} }) : new Promise(() => {});
  });
  const unanswered = async (n: number) => {
    while (asked < n) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(HANDSHAKE_MS);
  };

  const first = WebAdbDevice.connect(false);
  await unanswered(1);
  await first;
  assert.deepEqual(calls, ["connect", "CNXN", "close", "connect", "clearHalt in", "clearHalt out", "CNXN"]);

  answers = [false, false];
  asked = 0;
  calls.length = 0;
  const second = WebAdbDevice.connect(false);
  await unanswered(1);
  await unanswered(2);
  await assert.rejects(second, /did not answer/);
  assert.equal(calls.at(-1), "close");
});

test("a connection that breaks while the goggles settle is made again; one in use elsewhere is not", async (t) => {
  let closed = 0, asked = 0, error: Error | null = new Error("The transfer was cancelled.");
  const goggles = () => ({ serial: "goggles-a", raw: { vendorId: 1, serialNumber: "goggles-a", async close() { closed++; } },
    async connect() { if (error instanceof AdbDaemonWebUsbDevice.DeviceBusyError) { asked++; throw error; } return {}; } });
  let granted = [goggles()];
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return granted; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => ({ code: 0, out: cmd.startsWith("getenforce") ? "Permissive" : "" }));
  t.mock.method(AdbDaemonTransport, "authenticate", async () => {
    asked++;
    if (error) { const e = error; error = null; granted = [goggles()]; throw e; }
    return { serial: "goggles-a", clientFeatures: [], async close() {} };
  });
  const dev = await WebAdbDevice.connect(false);
  assert.deepEqual([asked, closed], [2, 1]);
  assert.equal(dev.usb, granted[0].raw, "the device they came back as");
  asked = 0;
  error = new AdbDaemonWebUsbDevice.DeviceBusyError(new Error("busy"));
  await assert.rejects(WebAdbDevice.connect(false), /in use by another program/);
  assert.equal(asked, 1);
});

test("goggles that leave during the first connection are not swapped for others that are granted", async (t) => {
  const goggles = (serial: string) => ({ serial, raw: { vendorId: 1, serialNumber: serial, async close() {} }, async connect() { return {}; } });
  const a = goggles("goggles-a"), b = goggles("goggles-b");
  let granted = [a, b];
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return granted; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  const asked: string[] = [];
  t.mock.method(AdbDaemonTransport, "authenticate", async ({ serial }: { serial: string }) => {
    asked.push(serial);
    granted = [b];
    throw new Error("The transfer was cancelled.");
  });
  await assert.rejects(WebAdbDevice.connect(false), /left USB while connecting/);
  assert.deepEqual(asked, ["goggles-a"]);
});

test("pushFile gives the pushed file its mode: this firmware's adbd forces 0644 on /data paths", async (t) => {
  const raw = { vendorId: 1, serialNumber: "goggles-a", async close() {} };
  const connection = { inEndpoint: { endpointNumber: 1 }, outEndpoint: { endpointNumber: 2 } };
  const device = { serial: "goggles-a", raw, async connect() { return connection; } };
  const saved = Object.getOwnPropertyDescriptor(AdbDaemonWebUsbDeviceManager, "BROWSER")!;
  Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", { value: { async getDevices() { return [device]; } } });
  t.after(() => Object.defineProperty(AdbDaemonWebUsbDeviceManager, "BROWSER", saved));
  t.mock.method(AdbDaemonTransport, "authenticate", async () => ({ serial: "goggles-a", clientFeatures: [], async close() {} }));
  const cmds: string[] = [];
  t.mock.method(WebAdbDevice.prototype, "sh", async (cmd: string) => {
    cmds.push(cmd);
    return { code: 0, out: cmd.startsWith("getenforce") ? "Permissive" : "" };
  });

  const dev = await WebAdbDevice.connect(false);
  const writes: { filename: string }[] = [];
  dev.adb.sync = async () => ({
    write: async (o: { filename: string }) => { writes.push(o); },
    dispose: async () => {},
  }) as never;
  await pushFile(dev, "/data/tinkerglass/tmp/x", new Uint8Array([1]), 0o755);

  assert.deepEqual(writes.map((w) => w.filename), ["/data/tinkerglass/tmp/x"]);
  assert.deepEqual(cmds.filter((c) => c.startsWith("chmod")), ["chmod 755 '/data/tinkerglass/tmp/x'"]);
});
