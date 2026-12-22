// Claiming a link interface: the lowest free one wins, one this page holds is skipped, and both
// held is the busy message; the web app takes the first one or none. A claim can also be refused for a moment with no other program
// involved: Chrome refuses every interface state change while another one is in flight (this
// page's own release after a lost link, or the close of one of its ADB devices). That must not be
// reported as "in use by another program", and a link whose Hello fails must give its interface
// back.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FIRST_LINK_BUSY, InterfaceBusy, LINKS_BUSY, Role, USB_CLASS, USB_LINK_PROTOCOL, USB_SUBCLASS,
  connectLink, openLink,
} from "../src/link.ts";

const stateChange = () => Object.assign(
  new Error("Failed to execute 'claimInterface' on 'USBDevice': An operation that changes interface state is in progress."),
  { name: "InvalidStateError" });
const heldElsewhere = () => Object.assign(new Error("Unable to claim interface."), { name: "NetworkError" });

const iface = (n: number, subclass = USB_SUBCLASS) => ({
  interfaceNumber: n,
  claimed: false,
  alternates: [{
    interfaceClass: USB_CLASS, interfaceSubclass: subclass, interfaceProtocol: USB_LINK_PROTOCOL,
    endpoints: [
      { direction: "in", type: "bulk", endpointNumber: n * 2 + 1, packetSize: 512 },
      { direction: "out", type: "bulk", endpointNumber: n * 2 + 2, packetSize: 512 },
    ],
  }],
});

/** `claim(n)`: what claimInterface(n) does; the fake marks the interface claimed as Chrome does. */
function fakeDevice(claim: (n: number) => Promise<void>, releaseHangs = false) {
  const state = { closed: false, released: [] as number[], claims: [] as number[] };
  // listed out of order, as a configuration may be; a DUML-like interface of another class in between
  const ifaces = [iface(10), iface(4, 0x43), iface(9)];
  const dev = {
    opened: true,
    configuration: { interfaces: ifaces },
    configurations: [{ interfaces: ifaces }],
    claimInterface: async (n: number) => {
      state.claims.push(n);
      await claim(n);
      ifaces.find((i) => i.interfaceNumber === n)!.claimed = true;
    },
    releaseInterface: async (n: number) => {
      state.released.push(n);
      ifaces.find((i) => i.interfaceNumber === n)!.claimed = false;
      if (releaseHangs) await new Promise(() => {});
    },
    transferOut: async () => ({ status: "ok" }),
    transferIn: () => new Promise(() => {}),      // a goggles side that does not answer
    close: async () => { state.closed = true; },
  } as unknown as USBDevice;
  return { dev, state };
}

test("the lowest free link interface wins; one this page holds is skipped; both held is busy", async () => {
  const { dev, state } = fakeDevice(async () => {});
  const first = await openLink(dev);
  assert.equal(first.interfaceNumber, 9);
  const second = await openLink(dev);
  assert.equal(second.interfaceNumber, 10);
  assert.deepEqual(state.claims, [9, 10], "no claim of an interface this page holds");
  await assert.rejects(openLink(dev), (e: unknown) => e instanceof InterfaceBusy && e.message === LINKS_BUSY);
  await first.close();
  assert.equal((await openLink(dev)).interfaceNumber, 9, "a released interface is free again");
});

test("an interface another program holds is passed over for the next one", async () => {
  const { dev } = fakeDevice(async (n) => { if (n === 9) throw heldElsewhere(); });
  assert.equal((await openLink(dev)).interfaceNumber, 10);
  await assert.rejects(openLink(dev), /Both link interfaces of the goggles are in use[\s\S]*another tab[\s\S]*eyepiece-pc/);
});

test("first only (the web app): interface 0 held anywhere is busy, the next one is never taken", async () => {
  const other = fakeDevice(async (n) => { if (n === 9) throw heldElsewhere(); });
  await assert.rejects(openLink(other.dev, "first-only"), (e: unknown) => e instanceof InterfaceBusy && e.message === FIRST_LINK_BUSY);
  assert.deepEqual(other.state.claims, [9], "no claim of interface 10");
  const { dev, state } = fakeDevice(async () => {});
  const pipe = await openLink(dev, "first-only");
  assert.equal(pipe.interfaceNumber, 9);
  await assert.rejects(openLink(dev, "first-only"), (e: unknown) => e instanceof InterfaceBusy && e.message === FIRST_LINK_BUSY, "held by this page");
  assert.deepEqual(state.claims, [9]);
  assert.match(FIRST_LINK_BUSY, /another tab, browser window or program[\s\S]*uses ADB[\s\S]*Reconnect/);
});

test("last first (tg screencast): the highest free interface, else the lower one", async () => {
  const { dev, state } = fakeDevice(async () => {});
  assert.equal((await openLink(dev, "last-first")).interfaceNumber, 10);
  assert.equal((await openLink(dev, "last-first")).interfaceNumber, 9, "the last one held: the first");
  await assert.rejects(openLink(dev, "last-first"), (e: unknown) => e instanceof InterfaceBusy && e.message === LINKS_BUSY);
  assert.deepEqual(state.claims, [10, 9]);
});

test("a claim refused while a state change is in flight is retried, not called busy", async () => {
  let calls = 0;
  const { dev } = fakeDevice(async () => { if (calls++ < 2) throw stateChange(); });
  const pipe = await openLink(dev);
  assert.equal(calls, 3);
  await pipe.close();
});

test("a claim that never gets past the state change says so, and is not InterfaceBusy", async () => {
  const { dev } = fakeDevice(async () => { throw stateChange(); });
  await assert.rejects(openLink(dev),
    (e: unknown) => e instanceof Error && !(e instanceof InterfaceBusy) && /could not be claimed/.test(e.message));
});

test("a device without link interfaces is not in the tinkerglass USB mode", async () => {
  const { dev } = fakeDevice(async () => {});
  (dev.configuration as unknown as { interfaces: unknown[] }).interfaces = [iface(4, 0x43)];
  await assert.rejects(openLink(dev), /not in the tinkerglass USB mode/);
});

test("a dead link closes the device, so its interface is free for the next attempt", async () => {
  const { dev, state } = fakeDevice(async () => {}, true);
  await assert.rejects(connectLink(dev, Role.WEB_APP, "test", { helloMs: 30, closeMs: 30 }),
    /the goggles did not answer|took the hello/);
  assert.equal(state.closed, true);
});
