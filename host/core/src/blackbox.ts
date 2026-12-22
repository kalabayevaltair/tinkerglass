// dji_services command transport for the N3 two-domain /vendor push (docs/architecture.md, "Two layouts, two backends").
// Pure frame matching and a retrying ServiceRunner over an abstract raw link; the CLI/WebUSB
// transports supply the USB read/write side.
import type { BlackboxConfig } from "./contract.ts";
import { blackboxServiceFrame, frame } from "./duml.ts";
import type { ServiceRunner } from "./vendorpush.ts";

export interface DumlFrame {
  sender: number;
  receiver: number;
  seq: number;
  cmdType: number;
  cmdSet: number;
  cmdId: number;
  payload: Uint8Array;
}

/** Split a raw DUML byte stream into complete frames (0x55, len, flags, crc8, route, payload, crc16). */
export function parseDumlFrames(blob: Uint8Array): DumlFrame[] {
  const out: DumlFrame[] = [];
  let i = 0;
  while (i + 4 <= blob.length) {
    if (blob[i] !== 0x55) { i++; continue; }
    const len = blob[i + 1] | ((blob[i + 2] & 0x03) << 8);
    if (len < 13 || i + len > blob.length) { i++; continue; }
    out.push({
      sender: blob[i + 4], receiver: blob[i + 5],
      seq: blob[i + 6] | (blob[i + 7] << 8), cmdType: blob[i + 8],
      cmdSet: blob[i + 9], cmdId: blob[i + 10],
      payload: blob.slice(i + 11, i + len - 2),
    });
    i += len;
  }
  return out;
}

/** Reply payload for a blackbox service request: sender=cfg.target, receiver=cfg.sender, same seq/set/id,
 *  and a reply's cmd type (a request's type | 0x80: 0x40 → 0xc0) — the plain ACK that answers the
 *  request's arrival has the same routing but no payload and must never pass as the reply. */
export function blackboxReplyPayload(blob: Uint8Array, seq: number, cfg: BlackboxConfig): Uint8Array | null {
  for (const f of parseDumlFrames(blob)) {
    if (f.sender === cfg.target && f.receiver === cfg.sender && f.seq === (seq & 0xffff) &&
        f.cmdSet === cfg.cmd_set && f.cmdId === cfg.cmd_id && f.cmdType === (cfg.cmd_type | 0x80) && f.payload.length)
      return f.payload;
  }
  return null;
}

/** Raw USB side: send one frame and return whatever reply bytes arrived within the timeout (or null). */
export interface BlackboxLink {
  exchange(frame: Uint8Array, timeoutMs: number): Promise<Uint8Array | null>;
}

export interface BlackboxRunnerOpts {
  timeoutMs?: number;
  retries?: number;
  busyDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** attempts (busy/no-reply) after which a cancel control frame tries to unwedge the exporter */
  cancelAfter?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** dji_blackbox reply status bytes: 00 system() returned 0 (command succeeded), e8 shell ran / grep miss,
 *  d7 exporter busy (retry), e0 no handler at this cmd_set/cmd_id. */
export function blackboxStatus(payload: Uint8Array | null): number | null {
  return payload && payload.length ? payload[0] : null;
}

/** The dji_blackbox control frame that clears a wedged exporter state: byte0 0x08 =
 *  log_export_cancel (0x02 = stop), per analog-cfg's exp_blackbox_rce.py. The reply (when
 *  one comes at all) is not matched to the request; the next command tells whether it
 *  worked. Pure. */
export function blackboxControlFrame(byte0: number, seq: number, cfg: BlackboxConfig): Uint8Array {
  const body = [cfg.sender, cfg.target, seq & 0xff, (seq >> 8) & 0xff, cfg.cmd_type, cfg.cmd_set, cfg.cmd_id,
    byte0, 0x02, 0x00, 0x03, ...new TextEncoder().encode("foo"), 0x00];
  return frame(body);
}

/** A command answered (0x00/e8) this many milliseconds ago is still holding the exporter:
 *  hammering the next one in sooner wedges it until a cancel frame. Measured on N3
 *  hardware (fw 01.00.0900): ~1 s spacing never wedged, back-to-back rm chains did. */
const CMD_PACE_MS = 1100;

/** One monotonically increasing DUML sequence per session: a repeated seq makes a late
 *  reply to an earlier exchange match the new one (measured on real hardware: the
 *  reply to a `test -f` probe was taken for the ADB switch command's answer). Wraps
 *  at 64k frames, far beyond any session. */
let seqCounter = 0;
export function freshSeq(cfg: BlackboxConfig): number {
  return (cfg.seq + (++seqCounter)) & 0xffff;
}

/** ServiceRunner over a BlackboxLink: sends blackboxServiceFrame with a fresh seq, waits for the matching
 *  reply, retries on busy/timeout, accepts 0x00 and 0xe8 (callers verify files themselves), paces
 *  commands apart and fires a cancel frame when the exporter wedges. */
export function makeBlackboxServiceRunner(cfg: BlackboxConfig, link: BlackboxLink, opts: BlackboxRunnerOpts = {}): ServiceRunner {
  const timeoutMs = opts.timeoutMs ?? 10000;
  const retries = opts.retries ?? 5;
  const busyDelayMs = opts.busyDelayMs ?? 300;
  const cancelAfter = opts.cancelAfter ?? 3;
  const sleep = opts.sleep ?? defaultSleep;
  return async (cmd: string) => {
    let last = "no reply";
    for (let attempt = 0; attempt <= retries; attempt++) {
      const s = freshSeq(cfg);
      const frame = blackboxServiceFrame(cmd, s, cfg);
      const blob = await link.exchange(frame, timeoutMs);
      const payload = blob ? blackboxReplyPayload(blob, s, cfg) : null;
      const st = blackboxStatus(payload);
      if (st === 0x00 || st === 0xe8) {
        await sleep(CMD_PACE_MS);   // let the exporter finish before the next command
        return;
      }
      if (st === 0xe0) throw new Error("dji_blackbox service command: no handler at this cmd_set/cmd_id");
      last = st === null ? "no reply" : `status 0x${st.toString(16)}`;
      if (attempt + 1 >= cancelAfter && attempt < retries) {
        // a lost reply can wedge the exporter for good: nudge it with a cancel (and a stop),
        // then let the remaining attempts answer
        await link.exchange(blackboxControlFrame(0x08, freshSeq(cfg), cfg), 3000).catch(() => null);
        await link.exchange(blackboxControlFrame(0x02, freshSeq(cfg), cfg), 3000).catch(() => null);
      }
      if (attempt < retries) await sleep(busyDelayMs);
    }
    throw new Error(`dji_blackbox service command failed (${last})`);
  };
}

/** One raw exchange: the reply status byte (0x00 = exit 0, 0xe8 = ran non-zero, 0xd7 = still
 *  busy after the last retry), or null when nothing answered. A ServiceRunner accepts the
 *  first two alike and cannot answer questions; this can. Retries on busy like the runner. */
export async function blackboxStatusExchange(
  cfg: BlackboxConfig, link: BlackboxLink, cmd: string, opts: BlackboxRunnerOpts = {},
): Promise<number | null> {
  const timeoutMs = opts.timeoutMs ?? 10000;
  const retries = opts.retries ?? 5;
  const busyDelayMs = opts.busyDelayMs ?? 300;
  const sleep = opts.sleep ?? defaultSleep;
  let last: number | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const s = freshSeq(cfg);
    const frame = blackboxServiceFrame(cmd, s, cfg);
    const blob = await link.exchange(frame, timeoutMs);
    const payload = blob ? blackboxReplyPayload(blob, s, cfg) : null;
    const st = blackboxStatus(payload);
    if (st !== null && st !== 0xd7) {
      await sleep(CMD_PACE_MS);   // the exporter needs the same reap time as for the runner
      return st;
    }
    last = st;
    if (attempt < retries) await sleep(busyDelayMs);
  }
  return last;
}

/** Minimal WebUSB-like device (browser navigator.usb and the Node `usb` package). */
export interface UsbLike {
  transferOut(endpointNumber: number, data: Uint8Array): Promise<unknown>;
  transferIn(endpointNumber: number, length: number): Promise<{ data?: { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } | null } | null>;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** BlackboxLink over USB bulk endpoints of an already-claimed DUML interface: send the frame and
 *  collect reply bytes until the reply that matches this request's routing (sender/receiver/seq)
 *  is seen, or the timeout passes. Stale frames from an earlier exchange's abandoned read are
 *  skipped, not mistaken for the answer. One read is pending on the endpoint at a time. A failed
 *  read ends the exchange: on a disconnected device every further one fails at once. */
export function makeUsbBlackboxLink(dev: UsbLike, epOut: number, epIn: number, readMs = 150): BlackboxLink {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const TIMER = Symbol("timer"), FAILED = Symbol("failed");
  // link-scoped: exactly one read pending, kept across exchanges (WebUSB cannot cancel it)
  let pending: Promise<{ data?: { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } | null } | null | typeof FAILED> | null = null;
  const matched = (frame: Uint8Array, blob: Uint8Array): boolean => {
    // request body: [sender, target, seqLo, seqHi, cmdType, cmdSet, cmdId, ...] at offsets 4..
    // a reply repeats the routing with the request's cmd type | 0x80 and carries a payload;
    // the arrival ACK matches the routing too but has none and must be skipped
    const sender = frame[4], target = frame[5], seq = frame[6] | (frame[7] << 8);
    const replyType = frame[8] | 0x80, set = frame[9], id = frame[10];
    for (const f of parseDumlFrames(blob))
      if (f.sender === target && f.receiver === sender && f.seq === seq && f.cmdSet === set &&
          f.cmdId === id && f.cmdType === replyType && f.payload.length) return true;
    return false;
  };
  return {
    async exchange(frame: Uint8Array, timeoutMs: number): Promise<Uint8Array | null> {
      const deadline = Date.now() + timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the goggles do not take data over USB; turn them off and on, then try again")), timeoutMs);
      });
      try { await Promise.race([dev.transferOut(epOut, frame), late]); } finally { clearTimeout(timer); }
      const chunks: Uint8Array[] = [];
      while (Date.now() < deadline) {
        if (!pending) pending = dev.transferIn(epIn, 1024).catch(() => FAILED);
        const wait = Math.min(readMs, Math.max(1, deadline - Date.now()));
        const r = await Promise.race([pending, sleep(wait).then(() => TIMER)]);
        if (r === TIMER) continue;
        pending = null;
        if (typeof r === "symbol") break;
        if (r?.data?.byteLength) {
          chunks.push(new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength)));
          if (matched(frame, concatBytes(chunks))) return concatBytes(chunks);
        }
      }
      return chunks.length ? concatBytes(chunks) : null;
    },
  };
}
