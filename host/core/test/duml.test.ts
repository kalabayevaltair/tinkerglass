import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blackboxCommandFrame,
  blackboxCommandPayload,
  crc16,
  crc8,
  enablePlan,
  frame,
  makePkt,
  parseHandshake,
  reassemble,
} from "../src/duml.ts";
import { firmware } from "../src/contract.ts";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

test("ADB-enable packet matches the vector verified on fw 01.00.1600", () => {
  assert.equal(hex(makePkt(0x1b, 0x07, 0x64, [0x01], 0x40, 0x2711)), "550e04662a1b112740076401349d");
});

test("CRC tables match the original toolya tables", () => {
  // first entries of toolya core T8/T16
  assert.equal(crc8(new Uint8Array([])), 0x77);
  const t8 = [0x00, 0x5e, 0xbc, 0xe2, 0x61, 0x3f, 0xdd, 0x83];
  for (let i = 0; i < t8.length; i++) {
    // crc8 with seed s over [b] = T8[s ^ b]; choose b so that s ^ b = i
    assert.equal(crc8(new Uint8Array([0x77 ^ i])), t8[i]);
  }
  assert.equal(crc16(new Uint8Array([0x92 ^ 1])) ^ (0x3692 >> 8), 0x1189);
});

test("enable plan: handshake of 28 frames, known cmd_id first, no candidates unless scanning", () => {
  const p = enablePlan(100, []);
  assert.equal(p.handshake.length, 28);
  assert.equal(p.enable[10], 100);
  assert.equal(p.candidates.length, 0);
  const s = enablePlan(100, [100, 101, 102]);
  assert.deepEqual(s.candidates.map((c) => c[10]), [101, 102]);
});

test("parses the firmware version from a fragmented handshake answer", () => {
  const xml = '<dji><device id="wm170" formal="01.00.1600"/></dji>';
  const bytes = new TextEncoder().encode(xml);
  const hdr = [0x1b, 0x2a, 0x10, 0x27, 0x80, 0x00, 0x01];   // routing bytes of a reply
  const a = frame([...hdr, ...bytes.subarray(0, 20)]);
  const b = frame([...hdr, ...bytes.subarray(20)]);
  const blob = new Uint8Array([...a, ...b]);
  assert.match(reassemble(blob), /formal="01\.00\.1600"/);
  const r = parseHandshake(blob);
  assert.equal(r.firmware, "01.00.1600");
  assert.equal(r.device, "wm170");
});

test("N3 blackbox ADB-enable frame matches golden bytes from analog-n3 Python encoder", () => {
  // Generated with `python3 -I` against /home/tnv/personal/analog-n3/tools/duml:
  //   exp_blackbox_rce.build_payload("foo;sh /data/dji/boot-adb.sh")
  //   duml.frame.encode(Frame(0x0a, 0x5d, seq, 0x40, 0x19, 0x31, payload))
  const expectedPayload = "0102001c666f6f3b7368202f646174612f646a692f626f6f742d6164622e736800";
  const expectedSeqE000 = "552e04a70a5d00e04019310102001c666f6f3b7368202f646174612f646a692f626f6f742d6164622e736800eb3a";
  const expectedSeq2711 = "552e04a70a5d11274019310102001c666f6f3b7368202f646174612f646a692f626f6f742d6164622e736800976c";

  const cmd = "sh /data/dji/boot-adb.sh", n3 = { ...firmware.platforms.zv300.blackbox, allowed_commands: [cmd] };
  assert.equal(hex(blackboxCommandPayload(cmd, n3)), expectedPayload);
  assert.equal(hex(blackboxCommandFrame(cmd, 0xe000, n3)), expectedSeqE000);
  assert.equal(hex(blackboxCommandFrame(cmd, 0x2711, n3)), expectedSeq2711);
});

test("N3 blackbox payload encoder rejects NUL, length > 254 UTF-8 bytes, and non-allowlisted commands", () => {
  const cfg = firmware.platforms.zv300.blackbox;
  assert.throws(() => blackboxCommandPayload("sh /data/dji/tg-adb.sh\0", cfg), /NUL/);
  assert.throws(() => blackboxCommandPayload("a\0b", cfg), /NUL/);
  // "foo;" is 4 bytes, so 251 ASCII bytes -> 255 > 254; 250 ASCII bytes -> 254 (passes length, fails allowlist)
  assert.throws(() => blackboxCommandPayload("a".repeat(251), cfg), /254 bytes/);
  assert.throws(() => blackboxCommandPayload("a".repeat(249) + "\u00e9", cfg), /254 bytes/);
  assert.throws(() => blackboxCommandPayload("a".repeat(250), cfg), /not allowed/);
  assert.throws(() => blackboxCommandPayload("", cfg), /not allowed/);
  assert.throws(() => blackboxCommandPayload("id", cfg), /not allowed/);
  assert.throws(() => blackboxCommandPayload("sh /data/dji/boot-adb.sh", cfg), /not allowed/);
  assert.throws(() => blackboxCommandPayload("foo;sh /data/dji/tg-adb.sh", cfg), /not allowed/);
});

test("the handshake names the goggles and their firmware", () => {
  const xml = '<?xml version="1.0"?><dji><device id="zv300"><firmware formal="01.00.0900"/></device></dji>';
  const reply = frame([0xbc, 0x2a, 0x14, 0x27, 0xc0, 0x00, 0x4f, ...new TextEncoder().encode(xml)]);
  const hs = parseHandshake(reply);
  assert.equal(hs.ok, true);
  assert.equal(hs.device, "zv300");
  assert.equal(hs.firmware, "01.00.0900");
});
