import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { device } from "../../core/src/contract.ts";
import { LinkGoggles } from "../../core/src/goggles.ts";
import { USB_CLASS, USB_LINK_PROTOCOL, USB_SUBCLASS, type ControlLink } from "../../core/src/link.ts";
import { openCliGoggles } from "../src/usblink.ts";
import { matchesVidPid, openWinUsbInterface, parseGuid, type WinUsbBackend, type WinUsbHandle } from "../src/winusb-pipe.ts";

describe("winusb-pipe", () => {
  test("parseGuid encodes Windows GUID struct layout (LE Data1/2/3, BE Data4)", () => {
    const b = parseGuid("{FB3E79DB-1002-4C4B-8308-ED6AE1D27E4A}");
    assert.deepEqual([...b], [
      0xdb, 0x79, 0x3e, 0xfb,
      0x02, 0x10,
      0x4b, 0x4c,
      0x83, 0x08, 0xed, 0x6a, 0xe1, 0xd2, 0x7e, 0x4a,
    ]);
    assert.throws(() => parseGuid("not-a-guid"));
  });

  test("matchesVidPid matches case-insensitively", () => {
    assert.equal(matchesVidPid("\\\\?\\USB#VID_2CA3&PID_0020&MI_00#6&1234", device.usb.vid, device.usb.pid), true);
    assert.equal(matchesVidPid("\\\\?\\usb#vid_2ca3&pid_0020&mi_01#6&1234", device.usb.vid, device.usb.pid), true);
    assert.equal(matchesVidPid("\\\\?\\usb#vid_1234&pid_0020&mi_00#6&1234", device.usb.vid, device.usb.pid), false);
  });

  test("openWinUsbInterface takes the lowest link interface and sends ZLP on exact packet multiples", async () => {
    const closed: string[] = [];
    const writes: Uint8Array[] = [];
    const aborted: number[] = [];
    const mkHandle = (name: string, proto: number): WinUsbHandle => ({
      descriptor: () => ({ bInterfaceClass: USB_CLASS, bInterfaceSubClass: USB_SUBCLASS, bInterfaceProtocol: proto, bNumEndpoints: 2 }),
      pipes: () => [
        { type: 2, id: 0x81, maxPacketSize: 512 },
        { type: 2, id: 0x01, maxPacketSize: 512 },
      ],
      async write(_id, data) { writes.push(new Uint8Array(data)); return data.length; },
      async read() { return new Uint8Array([1, 2, 3]); },
      abort(id) { aborted.push(id); },
      close() { closed.push(name); },
    });

    const backend: WinUsbBackend = {
      enumerate: () => [
        "\\\\?\\usb#vid_0000&pid_0000&mi_00#other",
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_0a#link1",
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_04#duml",
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_09#link0",
      ],
      open(path) {
        if (path.includes("link1")) return mkHandle("link1", USB_LINK_PROTOCOL);
        if (path.includes("duml")) return mkHandle("duml", 0x01 + 0x10);
        if (path.includes("link0")) return mkHandle("link0", USB_LINK_PROTOCOL);
        return null;
      },
    };

    const pipe = openWinUsbInterface(backend, {
      guid: device.usb.mode_guid,
      vid: device.usb.vid,
      pid: device.usb.pid,
    });
    assert.ok(pipe);
    assert.deepEqual(closed, ["duml"], "the lowest link interface first, other interfaces let go");

    // non-multiple of 512: single write
    await pipe.send(new Uint8Array(10));
    assert.equal(writes.length, 1);
    // exact multiple of 512: followed by ZLP
    await pipe.send(new Uint8Array(512));
    assert.equal(writes.length, 3);
    assert.equal(writes[2].length, 0);

    assert.deepEqual([...await pipe.recv()], [1, 2, 3]);
    await pipe.close();
    assert.deepEqual(aborted, [0x81, 0x01]);
    assert.deepEqual(closed, ["duml", "link0"]);
  });

  test("openWinUsbInterface takes the next link interface when the first is busy, null when both are", () => {
    const opened: string[] = [];
    const backend = (busy: string[]): WinUsbBackend => ({
      enumerate: () => [
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_0a#link1",
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_09#link0",
      ],
      open(path) {
        const name = path.slice(path.indexOf("#link") + 1);
        if (busy.includes(name)) return null;     // held by another program
        opened.push(name);
        return {
          descriptor: () => ({ bInterfaceClass: USB_CLASS, bInterfaceSubClass: USB_SUBCLASS, bInterfaceProtocol: USB_LINK_PROTOCOL, bNumEndpoints: 2 }),
          pipes: () => [{ type: 2, id: 0x81, maxPacketSize: 512 }, { type: 2, id: 0x01, maxPacketSize: 512 }],
          write: async () => 0,
          read: async () => new Uint8Array(),
          abort: () => {},
          close: () => {},
        };
      },
    });
    const opts = { guid: device.usb.mode_guid, vid: device.usb.vid, pid: device.usb.pid };
    assert.ok(openWinUsbInterface(backend(["link0"]), opts));
    assert.deepEqual(opened, ["link1"]);
    assert.equal(openWinUsbInterface(backend(["link0", "link1"]), opts), null);
  });
});

describe("CLI USB-first fallback", () => {
  const fakeGoggles = (via: "usb" | "adb", boot = "boot-1") => new LinkGoggles({
    readWhole: async (path: string) => path === "/proc/sys/kernel/random/boot_id" ? new TextEncoder().encode(`${boot}\n`) : null,
    close: async () => {},
  } as unknown as ControlLink, via);

  test("uses a USB link interface when available without touching ADB", async () => {
    let adbCalls = 0;
    const { g } = await openCliGoggles({
      tryUsb: async () => fakeGoggles("usb"),
      connectAdb: async () => { adbCalls++; return fakeGoggles("adb"); },
      sleep: async () => {},
    });
    assert.equal(g.via, "usb");
    assert.equal(adbCalls, 0);
  });

  test("falls back to ADB when no USB link interface is available", async () => {
    const { g } = await openCliGoggles({
      tryUsb: async () => null,
      connectAdb: async () => fakeGoggles("adb"),
      sleep: async () => {},
    });
    assert.equal(g.via, "adb");
  });

  test("--adb forces ADB without probing USB", async () => {
    let usbCalls = 0;
    const { g } = await openCliGoggles({
      forceAdb: true,
      tryUsb: async () => { usbCalls++; return fakeGoggles("usb"); },
      connectAdb: async () => fakeGoggles("adb"),
      sleep: async () => {},
    });
    assert.equal(g.via, "adb");
    assert.equal(usbCalls, 0);
  });

  test("reconnect retries USB briefly when originally on USB, then falls back to ADB", async () => {
    let usbCalls = 0;
    const { g, reconnect } = await openCliGoggles({
      usbRetries: 2,
      tryUsb: async () => (++usbCalls === 1 ? fakeGoggles("usb") : null),
      connectAdb: async () => fakeGoggles("adb"),
      sleep: async () => {},
    });
    assert.equal(g.via, "usb");
    const next = await reconnect();
    assert.equal(next.via, "adb");
    assert.equal(usbCalls, 4); // 1 initial + 3 attempts (0, 1, 2)
  });

  test("reconnect after a stop this host made goes to ADB at once", async () => {
    let usbCalls = 0;
    const { g, reconnect } = await openCliGoggles({
      tryUsb: async () => (++usbCalls === 1 ? fakeGoggles("usb") : null),
      connectAdb: async () => fakeGoggles("adb"),
      sleep: async () => { throw new Error("no USB retry wait"); },
    });
    assert.equal(g.via, "usb");
    assert.equal((await reconnect({ ended: true })).via, "adb");
    assert.equal(usbCalls, 1);
  });

  test("a reconnect that lands on other goggles is refused", async () => {
    let calls = 0;
    const { g, reconnect } = await openCliGoggles({
      tryUsb: async () => fakeGoggles("usb", calls++ === 0 ? "boot-a" : "boot-b"),
      connectAdb: async () => { throw new Error("not used"); },
      usbRetries: 0,
      sleep: async () => {},
    });
    assert.equal(g.via, "usb");
    await assert.rejects(reconnect(), /not the ones connected at the start/);
  });
});

describe("winusb-pipe ordering and close", () => {
  const one = (h: Partial<WinUsbHandle>): WinUsbBackend => ({
    enumerate: () => ["\\\\?\\usb#vid_2ca3&pid_0020&mi_09#link0"],
    open: () => ({
      descriptor: () => ({ bInterfaceClass: USB_CLASS, bInterfaceSubClass: USB_SUBCLASS, bInterfaceProtocol: USB_LINK_PROTOCOL, bNumEndpoints: 2 }),
      pipes: () => [{ type: 2, id: 0x81, maxPacketSize: 512 }, { type: 2, id: 0x01, maxPacketSize: 512 }],
      async write(_id, data) { return data.length; },
      async read() { return new Uint8Array(0); },
      abort() {}, close() {},
      ...h,
    }),
  });
  const opts = { guid: device.usb.mode_guid, vid: device.usb.vid, pid: device.usb.pid };

  test("concurrent sends reach the pipe in order, each with its zero-length packet", async () => {
    const seen: number[] = [];
    const pipe = openWinUsbInterface(one({
      async write(_id, data) {
        await new Promise((r) => setTimeout(r, data.length ? 30 - data[0] * 10 : 0));   // the first one is slowest
        seen.push(data.length ? data[0] : -1);
        return data.length;
      },
    }), opts)!;
    await Promise.all([pipe.send(new Uint8Array(512).fill(0)), pipe.send(new Uint8Array([1])), pipe.send(new Uint8Array([2]))]);
    assert.deepEqual(seen, [0, -1, 1, 2]);
  });

  test("writes queued behind one in flight do not reach the handle after close", async () => {
    let release!: (n: number) => void;
    const writes: number[] = [];
    const pipe = openWinUsbInterface(one({
      write: (_id, data) => { writes.push(data.length); return writes.length === 1 ? new Promise((r) => { release = r; }) : Promise.resolve(data.length); },
    }), opts)!;
    const first = pipe.send(new Uint8Array(512));
    const second = pipe.send(new Uint8Array([1]));
    await new Promise((r) => setImmediate(r));
    const closing = pipe.close();
    release(512);
    await first.catch(() => {});
    await assert.rejects(second, /USB write: closed/);
    await closing;
    assert.deepEqual(writes, [512], "neither the zero-length packet nor the queued frame");
  });

  test("close frees the handle only after the native calls that use it returned", async () => {
    let release!: (b: Uint8Array) => void, freed = false;
    const pipe = openWinUsbInterface(one({
      read: () => new Promise((r) => { release = r; }),
      close() { freed = true; },
    }), opts)!;
    const pending = pipe.recv();
    await pipe.close();
    assert.equal(freed, false, "a read still runs: the handle stays");
    release(new Uint8Array(0));
    await pending;
    assert.equal(freed, true);
  });
});
