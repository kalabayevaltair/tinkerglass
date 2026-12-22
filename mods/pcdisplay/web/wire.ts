// The bridge protocol of eyepiece-pc (../eyepiece-rpc.proto, version 4) for the web app's panel:
// a protobuf `Envelope` behind a 4-byte big-endian length (on the link stream).
// Only the messages the panel uses are coded here, by hand (a protobuf runtime would be the
// largest part of the panel); wire.test.ts checks them against the bridge's nanopb code.

export const EP_VERSION = 4;
export const MAX_RECORD = 4 << 20;

/** Envelope field numbers (eyepiece-rpc.proto; permanent). */
export const TAG = {
  id: 1, log: 32, pose: 33, video: 50, ping: 51, control: 52, gui_alpha: 56, pong: 57, frame: 58,
  info: 59, gui_alpha_ack: 62, pane_alpha: 63, pane_alpha_ack: 64, configure: 65, configure_ack: 66,
} as const;
export const CODEC = { H264: 0, HEVC: 1 } as const;
export const LAYOUT = { MONO: 0, SBS: 1 } as const;
export const CONTROL = { RECENTER: 1, QUIT: 2, HEADTRACK: 3 } as const;
export const CAP = {
  STEREO: 1, PANE_BGRA: 4, PANE_OPAQUE_BGRA: 8, RECONFIG: 32, GUI_ALPHA: 64, PANE_ALPHA: 256,
} as const;
/** Configure acknowledgement status. */
export const CONFIGURE = { READY: 0, INVALID: 1, FAILED: 2, UNSUPPORTED: 3 } as const;

// ---- protobuf wire format ---------------------------------------------------------------

class Writer {
  private b: number[] = [];
  private chunks: Uint8Array[] = [];
  varint(v: number) {                      // non-negative integers up to 2^53
    while (v >= 0x80) { this.b.push((v % 0x80) | 0x80); v = Math.floor(v / 0x80); }
    this.b.push(v);
    return this;
  }
  private flush() { if (this.b.length) { this.chunks.push(Uint8Array.from(this.b)); this.b = []; } }
  tag(field: number, wire: number) { return this.varint(field * 8 + wire); }
  uint(field: number, v: number) { return v ? this.tag(field, 0).varint(v) : this; }   // proto3: zero is absent
  bool(field: number, v: boolean) { return v ? this.tag(field, 0).varint(1) : this; }
  bytes(field: number, v: Uint8Array) {
    this.tag(field, 2).varint(v.length); this.flush(); this.chunks.push(v); return this;
  }
  string(field: number, v: string) { return this.bytes(field, new TextEncoder().encode(v)); }
  message(field: number, w: Writer) { return this.bytes(field, w.finish()); }
  finish(): Uint8Array {
    this.flush();
    const n = this.chunks.reduce((a, c) => a + c.length, 0), out = new Uint8Array(n);
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.length; }
    return out;
  }
}

type Value = number | Uint8Array;
/** Fields of one message: field number to the last value (numbers for varints and floats). */
function fields(b: Uint8Array, floats: number[] = []): Map<number, Value> {
  const m = new Map<number, Value>();
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let i = 0;
  const varint = () => {
    let v = 0, mul = 1, byte;
    do {
      if (i >= b.length) throw new Error("truncated protobuf");
      byte = b[i++];
      v += (byte & 0x7f) * mul;
      mul *= 0x80;
    } while (byte & 0x80);
    return v;
  };
  while (i < b.length) {
    const key = varint(), field = Math.floor(key / 8), wire = key % 8;
    if (wire === 0) m.set(field, varint());
    else if (wire === 2) {
      const n = varint();
      if (i + n > b.length) throw new Error("truncated protobuf");
      m.set(field, b.subarray(i, i + n)); i += n;
    } else if (wire === 5) {
      if (i + 4 > b.length) throw new Error("truncated protobuf");
      m.set(field, floats.includes(field) ? dv.getFloat32(i, true) : dv.getUint32(i, true)); i += 4;
    } else if (wire === 1) {
      if (i + 8 > b.length) throw new Error("truncated protobuf");
      m.set(field, Number(dv.getBigUint64(i, true))); i += 8;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
  return m;
}
const num = (m: Map<number, Value>, f: number) => { const v = m.get(f); return typeof v === "number" ? v : 0; };

// ---- messages -----------------------------------------------------------------------------

export interface Pose { yaw: number; pitch: number; roll: number; deviceUs: number; active: boolean; source: number }
export interface Info { version: number; width: number; height: number; decoder: number; headtrack: number; flags: number }
export interface Frame { ptsUs: number; receivedUs: number; shownUs: number; decodeUs: number; convertUs: number; queueDepth: number; dropped: number }
export type Incoming =
  | { type: "info"; info: Info }
  | { type: "pose"; pose: Pose }
  | { type: "pong"; pcUs: number; deviceUs: number }
  | { type: "frame"; frame: Frame }
  | { type: "log"; line: string }
  | { type: "configure_ack"; id: string; status: number }
  | { type: "ack"; id: string; status: number }      // gui_alpha_ack, pane_alpha_ack
  | { type: "unknown"; tag: number };

const envelope = (tag: number, body: Writer, id?: string) => {
  const e = new Writer();
  if (id !== undefined) e.string(TAG.id, id);
  return e.message(tag, body);
};

/** A record: the 4-byte big-endian length, then the Envelope. */
export function record(env: Writer): Uint8Array {
  const body = env.finish(), out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}

export const encode = {
  /** The one message that describes the stream; the bridge answers with `configure_ack` (same id). */
  configure: (id: string, codec: number, layout = LAYOUT.MONO) =>
    record(envelope(TAG.configure, new Writer().uint(1, codec).uint(2, layout), id)),
  video: (ptsUs: number, codec: number, key: boolean, accessUnit: Uint8Array) =>
    record(envelope(TAG.video, new Writer().uint(1, ptsUs).uint(2, codec).bool(3, key).bytes(4, accessUnit))),
  ping: (pcUs: number) => record(envelope(TAG.ping, new Writer().uint(1, pcUs))),
  control: (operation: number, enabled = false) =>
    record(envelope(TAG.control, new Writer().uint(1, operation).bool(2, enabled))),
};

export function decode(b: Uint8Array): Incoming {
  const e = fields(b);
  const idv = e.get(TAG.id);
  const id = idv instanceof Uint8Array ? new TextDecoder().decode(idv) : "";
  for (const [tag, v] of e) {
    if (tag === TAG.id || !(v instanceof Uint8Array)) continue;
    switch (tag) {
      case TAG.info: {
        const m = fields(v);
        return { type: "info", info: { version: num(m, 1), width: num(m, 2), height: num(m, 3), decoder: num(m, 4), headtrack: num(m, 5), flags: num(m, 6) } };
      }
      case TAG.pose: {
        const m = fields(v, [1, 2, 3]);
        return { type: "pose", pose: { yaw: num(m, 1), pitch: num(m, 2), roll: num(m, 3), deviceUs: num(m, 4), active: !!num(m, 5), source: num(m, 6) } };
      }
      case TAG.pong: { const m = fields(v); return { type: "pong", pcUs: num(m, 1), deviceUs: num(m, 2) }; }
      case TAG.frame: {
        const m = fields(v);
        return { type: "frame", frame: { ptsUs: num(m, 1), receivedUs: num(m, 2), shownUs: num(m, 3), decodeUs: num(m, 4), convertUs: num(m, 5), queueDepth: num(m, 6), dropped: num(m, 7) } };
      }
      case TAG.log: { const l = fields(v).get(1); return { type: "log", line: l instanceof Uint8Array ? new TextDecoder().decode(l) : "" }; }
      case TAG.configure_ack: return { type: "configure_ack", id, status: num(fields(v), 2) };
      case TAG.gui_alpha_ack: case TAG.pane_alpha_ack: return { type: "ack", id, status: num(fields(v), 2) };
      default: return { type: "unknown", tag };
    }
  }
  return { type: "unknown", tag: 0 };
}

/** Cuts a byte stream into records. */
export class RecordReader {
  private buf = new Uint8Array(0);
  /** Add received bytes; returns the Envelopes (without length prefix) completed by them. */
  push(chunk: Uint8Array): Uint8Array[] {
    const nb = new Uint8Array(this.buf.length + chunk.length);
    nb.set(this.buf); nb.set(chunk, this.buf.length);
    this.buf = nb;
    const out: Uint8Array[] = [];
    for (;;) {
      if (this.buf.length < 4) break;
      const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(0);
      if (!len || len > MAX_RECORD) throw new Error(`bad record length ${len}`);
      if (this.buf.length < 4 + len) break;
      out.push(this.buf.slice(4, 4 + len));
      this.buf = this.buf.subarray(4 + len);
    }
    return out;
  }
}
