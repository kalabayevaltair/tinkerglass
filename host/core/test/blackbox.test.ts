// The dji_services command channel of the Goggles N3: frames, replies and retries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import { blackboxServiceFrame, frame } from "../src/duml.ts";
import { blackboxReplyPayload, makeBlackboxServiceRunner, makeUsbBlackboxLink, parseDumlFrames } from "../src/blackbox.ts";

test("parseDumlFrames and blackboxReplyPayload match the service reply", () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").blackbox!;
  const req = blackboxServiceFrame("echo hi", 0x1234, n3);
  const reqFrames = parseDumlFrames(req);
  assert.equal(reqFrames.length, 1);
  assert.equal(reqFrames[0].seq, 0x1234);
  assert.equal(reqFrames[0].cmdSet, n3.cmd_set);
  assert.equal(reqFrames[0].cmdId, n3.cmd_id);
  // reply: sender=n3.target, receiver=n3.sender, same seq/set/id, payload [0x00]
  const reply = frame([n3.target, n3.sender, 0x34, 0x12, 0xc0, n3.cmd_set, n3.cmd_id, 0x00]);
  const noise = new Uint8Array([1, 2, 3]);
  const blob = new Uint8Array(noise.length + reply.length);
  blob.set(noise); blob.set(reply, noise.length);
  const payload = blackboxReplyPayload(blob, 0x1234, n3);
  assert.deepEqual(Array.from(payload!), [0x00]);
  assert.equal(blackboxReplyPayload(reply, 0x1235, n3), null);
});

test("makeBlackboxServiceRunner matches seq, retries busy and rejects no-handler", async () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").blackbox!;
  const sent: number[] = [];
  let replyStatus = 0xd7;
  const link = {
    async exchange(f: Uint8Array): Promise<Uint8Array | null> {
      const p = parseDumlFrames(f)[0];
      sent.push(p.seq);
      if (replyStatus === 0xff) return null;
      if (replyStatus === 0xfe) return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0xd7]);
      if (replyStatus < 0) return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0xe8]);
      return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, replyStatus]);
    },
  };
  const sleeps: number[] = [];
  const run = makeBlackboxServiceRunner(n3, link, { retries: 2, busyDelayMs: 7, sleep: async (ms) => { sleeps.push(ms); } });
  // busy -> busy -> ok
  replyStatus = 0xd7;
  let calls = 0;
  const link2 = { async exchange(f: Uint8Array) { const p = parseDumlFrames(f)[0]; calls++; const st = calls < 3 ? 0xd7 : 0x00; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, st]); } };
  await makeBlackboxServiceRunner(n3, link2, { retries: 3, busyDelayMs: 7, sleep: async (ms) => { sleeps.push(ms); } })("cp a b");
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [7, 7, 1100], "busy delays, then the pause after an accepted command");
  // e8 accepted (command ran)
  await makeBlackboxServiceRunner(n3, { async exchange(f) { const p = parseDumlFrames(f)[0]; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0xe8]); } }, { sleep: async () => {} })("cp a b");
  // e0 throws immediately
  await assert.rejects(() => makeBlackboxServiceRunner(n3, { async exchange(f) { const p = parseDumlFrames(f)[0]; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0xe0]); } }, { sleep: async () => {} })("cp a b"), /no handler/);
  // busy always: retries then throws
  replyStatus = 0xd7;
  await assert.rejects(() => run("cp a b"), /status 0xd7/);
  assert.equal(sent.length, 3);
  // timeout -> null: retries then throws
  replyStatus = 0xff;
  await assert.rejects(() => run("cp a b"), /no reply/);
});

test("makeUsbBlackboxLink sends the frame and returns reply bytes", async () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").blackbox!;
  const sent: Uint8Array[] = [];
  let seqSeen = 0;
  const usb = {
    async transferOut(ep: number, data: Uint8Array) {
      assert.equal(ep, 4);
      sent.push(new Uint8Array(data));
      seqSeen = parseDumlFrames(data)[0].seq;
      return {};
    },
    async transferIn(ep: number) {
      assert.equal(ep, 5);
      const f = frame([n3.target, n3.sender, seqSeen & 0xff, seqSeen >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0x00]);
      return { data: { buffer: f.buffer as ArrayBuffer, byteOffset: 0, byteLength: f.byteLength } };
    },
  };
  const link = makeUsbBlackboxLink(usb, 4, 5, 5);
  const run = makeBlackboxServiceRunner(n3, link, { sleep: async () => {} });
  await run("echo hi");
  assert.equal(sent.length, 1);
  assert.equal(parseDumlFrames(sent[0])[0].cmdSet, n3.cmd_set);
});

test("makeUsbBlackboxLink gives up on a write the goggles never take", async () => {
  const link = makeUsbBlackboxLink({ transferOut: () => new Promise(() => {}), transferIn: async () => null }, 4, 5, 5);
  await assert.rejects(link.exchange(new Uint8Array(12), 30), /do not take data over USB/);
});

test("makeUsbBlackboxLink keeps a slow reply (later than readMs) and does not lose it", async () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").blackbox!;
  let seqSeen = 0;
  const usb = {
    async transferOut(_ep: number, data: Uint8Array) { seqSeen = parseDumlFrames(data)[0].seq; return {}; },
    async transferIn(_ep: number) {
      await new Promise((r) => setTimeout(r, 60));    // slower than readMs (5): the old race dropped it
      const f = frame([n3.target, n3.sender, seqSeen & 0xff, seqSeen >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0x00]);
      return { data: { buffer: f.buffer as ArrayBuffer, byteOffset: 0, byteLength: f.byteLength } };
    },
  };
  const link = makeUsbBlackboxLink(usb, 4, 5, 5);
  const run = makeBlackboxServiceRunner(n3, link, { sleep: async () => {} , timeoutMs: 1000 });
  await run("cp a b");
});
