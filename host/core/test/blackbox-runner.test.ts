// The blackbox service runner's wedge handling: pacing between accepted commands,
// and a cancel/stop control frame after repeated busy/no-reply, on a fake link.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeBlackboxServiceRunner, blackboxControlFrame, blackboxStatusExchange, makeUsbBlackboxLink, parseDumlFrames, type BlackboxLink } from "../src/blackbox.ts";
import { blackboxServiceFrame } from "../src/duml.ts";
import { blackboxConfig } from "../src/contract.ts";

const n3 = blackboxConfig("zv300")!;

/** A raw reply frame the parser accepts: request header with sender/receiver swapped,
 *  the reply's cmd type (request type | 0x80) and payload[0] = status. An arrival ACK has
 *  the same routing with no payload and must never pass as the reply. parseDumlFrames
 *  checks only header/length, not CRCs. */
function reply(req: Uint8Array, status: number): Uint8Array {
  const out = new Uint8Array(req.length);
  out.set(req.subarray(0, req.length - 2));
  out[4] = n3.target; out[5] = n3.sender;
  out[8] = n3.cmd_type | 0x80;
  out[11] = status;
  return out;
}
/** The arrival ACK: same routing, no payload. */
function ack(req: Uint8Array): Uint8Array {
  const out = reply(req, 0x00);
  return out.subarray(0, out.length - 1);
}
const seqOf = (f: Uint8Array) => f[6] | (f[7] << 8);
const isControl = (f: Uint8Array) => f[11] === 0x08 || f[11] === 0x02;

test("runner paces accepted commands apart", async () => {
  const slept: number[] = [];
  let calls = 0;
  const link: BlackboxLink = { exchange: async (frame) => { calls++; return reply(frame, 0x00); } };
  const run = makeBlackboxServiceRunner(n3, link, { sleep: async (ms) => { slept.push(ms); } });
  await run("true");
  await run("true");
  assert.equal(calls, 2);
  assert.ok(slept.some((ms) => ms >= 1000), `expected a pacing sleep, got ${slept}`);
});

test("runner fires cancel and stop after persistent no-reply, then succeeds", async () => {
  const sent: Uint8Array[] = [];
  let failures = 0;
  const link: BlackboxLink = { exchange: async (frame) => {
    sent.push(frame);
    if (isControl(frame)) return null;
    if (failures++ < 3) return null;
    return reply(frame, 0x00);
  } };
  const run = makeBlackboxServiceRunner(n3, link, { sleep: async () => {}, retries: 5, busyDelayMs: 1, cancelAfter: 3 });
  await run("true");
  const controls = sent.filter(isControl);
  assert.equal(controls.length, 2, `expected one cancel and one stop, saw ${controls.length}`);
  assert.ok(controls.some((f) => f[11] === 0x08) && controls.some((f) => f[11] === 0x02));
});

test("runner retries ordinary busy without a cancel and gives up with the status", async () => {
  const sent: Uint8Array[] = [];
  const link: BlackboxLink = { exchange: async (frame) => { sent.push(frame); return reply(frame, 0xd7); } };
  const run = makeBlackboxServiceRunner(n3, link, { sleep: async () => {}, retries: 2, busyDelayMs: 1 });
  await assert.rejects(() => run("true"), /status 0xd7/);
  assert.equal(sent.filter(isControl).length, 0, "two retries are too few to bring the cancel hammer out");
});

test("blackboxControlFrame carries the control byte and the foo marker", () => {
  const f = blackboxControlFrame(0x08, 0x1234, n3);
  assert.equal(f[0], 0x55);
  assert.equal(seqOf(f), 0x1234);
  assert.equal(f[11], 0x08);
  assert.equal(f[12], 0x02);
  assert.equal(String.fromCharCode(...f.subarray(15, 18)), "foo");
  assert.equal(f[18], 0x00);
});

test("blackboxStatusExchange reports the raw status", async () => {
  const link: BlackboxLink = { exchange: async (frame) => reply(frame, 0xe8) };
  assert.equal(await blackboxStatusExchange(n3, link, "false", { sleep: async () => {} }), 0xe8);
});

test("an arrival ACK (no payload) is not mistaken for the reply", async () => {
  const link: BlackboxLink = { exchange: async (frame) => ack(frame) };
  assert.equal(await blackboxStatusExchange(n3, link, "true", { sleep: async () => {}, retries: 1, busyDelayMs: 1 }), null);
});

test("sanity: parseDumlFrames accepts the reply builder", () => {
  const frames = parseDumlFrames(reply(blackboxServiceFrame("true", 0x1234, n3), 0x00));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].sender, n3.target);
  assert.equal(frames[0].seq, 0x1234);
  assert.equal(frames[0].payload[0], 0x00);
});

test("blackboxStatusExchange tells a busy exporter from no answer", async () => {
  const link: BlackboxLink = { exchange: async (frame) => reply(frame, 0xd7) };
  assert.equal(await blackboxStatusExchange(n3, link, "true", { sleep: async () => {}, retries: 0 }), 0xd7);
  assert.equal(await blackboxStatusExchange(n3, link, "true", { sleep: async () => {}, retries: 2 }), 0xd7);
});

test("a disconnected device ends the exchange at once instead of spinning until the timeout", async () => {
  let reads = 0;
  const link = makeUsbBlackboxLink({
    transferOut: async () => ({}),
    transferIn: async () => { reads++; throw new Error("the device was disconnected"); },
  }, 4, 5);
  const t = Date.now();
  assert.equal(await link.exchange(blackboxServiceFrame("true", 1, n3), 5000), null);
  assert.equal(reads, 1);
  assert.ok(Date.now() - t < 1000);
});
