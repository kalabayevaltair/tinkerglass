/// <reference types="w3c-web-usb" />
// The DUML pipe follows interface 4's own endpoints in every USB mode.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blackboxCommandFrame, DUML_PORTS, frame, makePkt } from "../src/duml.ts";
import { device, firmware } from "../src/contract.ts";
import { enableAdb, resolvePipes } from "../src/usb.ts";

type If = { n: number; cls: [number, number, number]; eps: [number, "in" | "out"][] };
function fakeDevice(ifs: If[]): USBDevice {
  const interfaces = ifs.map((i) => ({
    interfaceNumber: i.n,
    alternates: [{
      interfaceClass: i.cls[0], interfaceSubclass: i.cls[1], interfaceProtocol: i.cls[2],
      endpoints: i.eps.map(([endpointNumber, direction]) => ({ endpointNumber, direction, type: "bulk" })),
    }],
  }));
  return { configuration: { interfaces } } as unknown as USBDevice;
}
const bulkIf = (n: number, out: number, inp: number, cls: [number, number, number] = [0xff, 0x43, 1]): If =>
  ({ n, cls, eps: [[out, "out"], [inp, "in"]] });
const ports = DUML_PORTS;

test("stock mode: interface 4 with endpoints 4 OUT / 5 IN", () => {
  // rndis 0-1, mass storage 2, DJI bulk 3-7 (as read from the goggles)
  const d = fakeDevice([
    { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
    bulkIf(3, 3, 4), bulkIf(4, 4, 5), bulkIf(5, 5, 6), bulkIf(6, 6, 7), bulkIf(7, 7, 8),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 4, epIn: 5 });
});

test("tinkerglass mode: interface 4 with endpoints 4 OUT / 5 IN, as in stock", () => {
  // rndis 0-1, mass storage 2, DJI bulk 3, DUML 4, placeholders 5-7 without endpoints, ADB 8,
  // the link interfaces at 9 and 10
  const none = (n: number): If => ({ n, cls: [0xff, 0x43, 1], eps: [] });
  const d = fakeDevice([
    { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
    bulkIf(3, 3, 4), bulkIf(4, 4, 5), none(5), none(6), none(7),
    bulkIf(8, 5, 6, [0xff, 0x42, 1]), bulkIf(9, 6, 7, [0xff, 0x54, 1]), bulkIf(10, 7, 8, [0xff, 0x54, 1]),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 4, epIn: 5 });
});

test("an older tinkerglass layout: interface 4 keeps DUML but its endpoints move to 5 / 5", () => {
  // control 0, control 1, mass storage, DJI bulk 3-7, ADB 8, video 9 (as enumerated on Windows)
  const d = fakeDevice([
    bulkIf(0, 1, 1, [0xff, 0x54, 1]), bulkIf(1, 2, 2, [0xff, 0x54, 2]),
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [3, "out"]] },
    bulkIf(3, 4, 4), bulkIf(4, 5, 5), bulkIf(5, 6, 6), bulkIf(6, 7, 7), bulkIf(7, 8, 8),
    bulkIf(8, 9, 9, [0xff, 0x42, 1]), bulkIf(9, 10, 10, [0xff, 0x54, 3]),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 5, epIn: 5 });
});

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/** What the goggles do with an N3 service command: a reply status, no answer, or leaving USB. */
type N3Answer = number | null | "gone";
const n3Command = (pkt: Uint8Array) => new TextDecoder().decode(pkt.subarray(15, pkt.length - 3)).replace(/^foo;/, "");

function fakeUsbSession(handshakeXml: string, n3: (cmd: string) => N3Answer = (cmd) => cmd.startsWith("test -f") ? 0x00 : "gone") {
  const sent: Uint8Array[] = [];
  const listeners = new Set<(e: USBConnectionEvent) => void>();
  const replies = [frame([0xbc, 0x2a, 0x14, 0x27, 0xc0, 0x00, 0x4f, ...new TextEncoder().encode(handshakeXml)])];
  let waiting: (() => void) | undefined;
  let gone = false;
  const state = { closed: 0 };
  const disconnect = () => {
    gone = true;
    waiting?.();
    for (const fn of listeners) fn({ device: dev } as unknown as USBConnectionEvent);
  };
  const dev = {
    productName: "DJI Goggles",
    configuration: fakeDevice([
      { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
      { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
      bulkIf(3, 3, 4), bulkIf(4, 4, 5),
    ]).configuration,
    async open() {},
    async close() { state.closed++; },
    async selectConfiguration() {},
    async claimInterface() {},
    async releaseInterface() {},
    async transferIn() {
      while (!replies.length && !gone) await new Promise<void>((r) => { waiting = r; });
      if (!replies.length) throw new Error("disconnected");
      const reply = replies.shift()!;
      return { status: "ok", data: new DataView(reply.buffer, reply.byteOffset, reply.byteLength) };
    },
    async transferOut(_ep: number, data: BufferSource) {
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      const copy = new Uint8Array(view);
      sent.push(copy);
      if (copy[9] === 0x07) disconnect();     // the G3's WMS command
      if (copy[9] === 0x19) {                 // the N3's blackbox service
        const st = n3(n3Command(copy));
        if (st === "gone") disconnect();
        else if (st !== null) {
          replies.push(frame([copy[5], copy[4], copy[6], copy[7], 0xc0, copy[9], copy[10], st]));
          waiting?.();
        }
      }
      return { status: "ok", bytesWritten: copy.length };
    },
  } as unknown as USBDevice;
  const usb = {
    async getDevices() { return gone ? [] : [dev]; },
    addEventListener(type: string, fn: (e: USBConnectionEvent) => void) { if (type === "disconnect") listeners.add(fn); },
    removeEventListener(type: string, fn: (e: USBConnectionEvent) => void) { if (type === "disconnect") listeners.delete(fn); },
  } as unknown as USB;
  return { usb, dev, sent, state };
}
const N3_XML = '<dji><device id="zv300"><firmware formal="01.00.0900"/></device></dji>';
const ADB_COMMAND = firmware.platforms.zv300.blackbox.adb_command;
const n3Commands = (sent: Uint8Array[]) => sent.filter((p) => p[9] === 0x19).map(n3Command);

test("enableAdb dispatches N3 blackbox 19/31 frame when handshake reports zv300", async () => {
  const { usb, dev, sent } = fakeUsbSession(N3_XML);
  const r = await enableAdb(usb, {
    log: () => {},
    pick: async () => dev,
    confirmFirmware: async () => true,
    allowScan: true,
  });
  assert.equal(r.alreadyEnabled, false);
  assert.equal(r.firmware.version, "01.00.0900");
  assert.equal(r.cmdId, firmware.platforms.zv300.blackbox.cmd_id);
  const enablePkts = sent.filter((p) => p[9] !== 0x00);
  assert.deepEqual(n3Commands(enablePkts), ["test -f /data/dji/tg-adb.sh", ADB_COMMAND], "the script is there: the probe, then the command once");
  const seq = enablePkts[1][6] | (enablePkts[1][7] << 8);
  assert.equal(hex(enablePkts[1]), hex(blackboxCommandFrame(ADB_COMMAND, seq, firmware.platforms.zv300.blackbox)));
});

test("enableAdb stops before any traffic when confirmEnable declines", async () => {
  const { usb, dev, sent } = fakeUsbSession('<dji><device id="wm170" formal="01.00.1600"/></dji>');
  await assert.rejects(enableAdb(usb, { log: () => {}, pick: async () => dev, confirmEnable: async () => false, confirmFirmware: async () => true }), /stopped before enabling ADB/);
  assert.equal(sent.length, 0);
});

test("enableAdb keeps the G3 WMS 07/64 path unchanged for non-N3 handshakes", async () => {
  const { usb, dev, sent } = fakeUsbSession('<dji><device id="wm170" formal="01.00.1600"/></dji>');
  const r = await enableAdb(usb, {
    log: () => {},
    pick: async () => dev,
    confirmFirmware: async () => true,
  });
  assert.equal(r.alreadyEnabled, false);
  assert.equal(r.firmware.version, "01.00.1600");
  assert.equal(r.cmdId, firmware.platforms.zv902.adb_cmd_id);
  const enablePkts = sent.filter((p) => p[9] !== 0x00);
  assert.equal(enablePkts.length, 1);
  assert.equal(hex(enablePkts[0]), hex(makePkt(0x1b, 0x07, firmware.platforms.zv902.adb_cmd_id, [0x01], 0x40, 0x2711)));
});

test("enableAdb on the N3 reports a command that did not run, and closes the device", async () => {
  const enable = (answer: N3Answer) => {
    const s = fakeUsbSession(N3_XML, (cmd) => cmd.startsWith("test -f") ? 0x00 : answer);
    const logs: string[] = [];
    return { ...s, logs, result: enableAdb(s.usb, { log: (l) => logs.push(l), pick: async () => s.dev, confirmFirmware: async () => true }) };
  };
  await Promise.all(([[0xd7, /busy/], [0xe0, /no handler/]] as const).map(async ([st, message]) => {
    const r = enable(st);
    await assert.rejects(r.result, message);
    assert.equal(r.state.closed, 1);
    assert.ok(!r.logs.some((l) => l.startsWith("ADB enabled")), r.logs.join("\n"));
    assert.equal(n3Commands(r.sent).filter((c) => c === ADB_COMMAND).length, 1, "never resent");
  }));
});

test("enableAdb on the N3: a script that reports success counts only once the goggles switch", async () => {
  const session = () => {
    let ran = false;
    const s = fakeUsbSession(N3_XML, (cmd) => { if (cmd === ADB_COMMAND) ran = true; return 0x00; });
    const logs: string[] = [];
    return { ran: () => ran, ...s, logs, opts: { log: (l: string) => { logs.push(l); }, pick: async () => s.dev, confirmFirmware: async () => true } };
  };
  const stuck = session();
  await assert.rejects(enableAdb(stuck.usb, { ...stuck.opts, switchMs: 200 }), /stayed in their normal USB mode/);
  assert.equal(stuck.state.closed, 1);
  assert.ok(!stuck.logs.some((l) => l.startsWith("ADB enabled")), stuck.logs.join("\n"));
  const ok = session();
  const adb = { vendorId: device.usb.vid, configurations: [{ interfaces: [{ alternates: [{ interfaceClass: 0xff, interfaceSubclass: 0x42, interfaceProtocol: 1 }] }] }] };
  Object.assign(ok.usb, { getDevices: async () => ok.ran() ? [ok.dev, adb] : [ok.dev] });
  assert.equal((await enableAdb(ok.usb, ok.opts)).cmdId, firmware.platforms.zv300.blackbox.cmd_id);
  const other = session();
  Object.assign(other.usb, { getDevices: async () => [other.dev, adb] });
  await assert.rejects(enableAdb(other.usb, { ...other.opts, switchMs: 200 }), /stayed in their normal USB mode/, "other goggles were in ADB mode before");
});

test("enableAdb on the N3: no reply and no disconnect is not a switch", async () => {
  const { usb, dev, state } = fakeUsbSession(N3_XML, (cmd) => cmd.startsWith("test -f") ? 0x00 : null);
  await assert.rejects(enableAdb(usb, { log: () => {}, pick: async () => dev, confirmFirmware: async () => true, switchMs: 200 }), /did not switch to ADB/);
  assert.equal(state.closed, 1);
});

test("enableAdb on the N3: goggles gone from the list have switched, also without a disconnect event", async () => {
  let ran = false;
  const { usb, dev } = fakeUsbSession(N3_XML, (cmd) => { if (cmd === ADB_COMMAND) ran = true; return 0x00; });
  Object.assign(usb, { getDevices: async () => ran ? [] : [dev] });
  const opts = { log: () => {}, pick: async () => dev, confirmFirmware: async () => true, switchMs: 300 };
  assert.equal((await enableAdb(usb, opts)).cmdId, firmware.platforms.zv300.blackbox.cmd_id);
  // a list that fails, or never had them, says nothing
  for (const getDevices of [async () => { if (ran) throw new Error("busy"); return [dev]; }, async () => []]) {
    ran = false;
    const s = fakeUsbSession(N3_XML, (cmd) => { if (cmd === ADB_COMMAND) ran = true; return 0x00; });
    Object.assign(s.usb, { getDevices: async () => (await getDevices()).map(() => s.dev) });
    await assert.rejects(enableAdb(s.usb, { ...opts, pick: async () => s.dev }), /stayed in their normal USB mode/);
  }
});

test("enableAdb on the N3: a late switch counts, also when only the new device is seen", async () => {
  const { usb, dev, sent } = fakeUsbSession(N3_XML, (cmd) => cmd.startsWith("test -f") ? 0x00 : null);
  const adb = { vendorId: device.usb.vid, configurations: [{ interfaces: [{ alternates: [{ interfaceClass: 0xff, interfaceSubclass: 0x42, interfaceProtocol: 1 }] }] }] };
  const late = Date.now() + 14_500;       // 2.5 s after the 12 s the command may take
  Object.assign(usb, { getDevices: async () => Date.now() < late ? [dev] : [dev, adb] });
  const r = await enableAdb(usb, { log: () => {}, pick: async () => dev, confirmFirmware: async () => true });
  assert.equal(r.cmdId, firmware.platforms.zv300.blackbox.cmd_id);
  assert.equal(n3Commands(sent).filter((c) => c === ADB_COMMAND).length, 1, "never resent");
});
