// A recorded liveview stream (an Annex-B H.264 file, e.g. from `tg screencast --out`) played as
// the bridge would play it: INFO for the HELO's nonce, FRAM records at a steady rate, a STAT a
// second, PONG for each PING. For the web app's demo page and the host tests; no goggles.
import type { Pipe } from "#core/link.ts";
import { splitAnnexB } from "./h264.ts";
import { PIXFMT, VERSION } from "./wire.ts";

const START = Uint8Array.of(0, 0, 0, 1);
/** Playback further behind than this jumps ahead. */
const MAX_BEHIND_MS = 500;

/** The access units of an Annex-B stream: each ends at its slice, with the SPS/PPS before it. */
export function accessUnits(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let parts: Uint8Array[] = [];
  const join = (ps: Uint8Array[]) => {
    const a = new Uint8Array(ps.reduce((n, p) => n + 4 + p.length, 0));
    let at = 0;
    for (const p of ps) { a.set(START, at); a.set(p, at + 4); at += 4 + p.length; }
    return a;
  };
  for (const n of splitAnnexB(data)) {
    parts.push(data.subarray(n.start, n.end));
    if (n.type === 1 || n.type === 5) { out.push(join(parts)); parts = []; }
  }
  return out;
}

function record(tag: string, ...body: Uint8Array[]): Uint8Array {
  const n = body.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(8 + n);
  new DataView(out.buffer).setUint32(0, 4 + n);
  for (let i = 0; i < 4; i++) out[4 + i] = tag.charCodeAt(i);
  let at = 8;
  for (const b of body) { out.set(b, at); at += b.length; }
  return out;
}

const be32 = (...v: number[]) => { const b = new Uint8Array(4 * v.length); v.forEach((x, i) => new DataView(b.buffer).setUint32(4 * i, x)); return b; };
const be64 = (v: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(Math.round(v))); return b; };

/**
 * `units` loop at `fps`. `deviceOffsetUs` is the fake bridge's clock minus the caller's
 * (performance.now() * 1000). With `refuse`, the bridge answers the HELO with INFO and DONE(refuse); `pixfmt` is what INFO announces.
 * A HELO for the drone's NV12 picture is refused: a recording of the liveview has none.
 */
export function replayStream(units: Uint8Array[], opts: { fps?: number; deviceOffsetUs?: number; refuse?: string; pixfmt?: number } = {}): Pipe {
  // an empty recording (or an error page that held no access unit) fails here, not in the timer
  if (!units.length && opts.refuse === undefined) throw new Error("the recording holds no H.264 access unit");
  const fps = opts.fps ?? 30, off = opts.deviceOffsetUs ?? 5_000_000;
  const dev = () => performance.now() * 1000 + off;
  const queue: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const push = (r: Uint8Array) => { queue.push(r); wake?.(); wake = null; };

  function begin(nonce: number, pixfmt: number) {
    push(record("INFO", be32(VERSION, nonce, 1920, 1080, fps, opts.pixfmt ?? PIXFMT.H264)));
    const refuse = opts.refuse ?? (pixfmt === PIXFMT.NV12 ? "this recording is the liveview: the drone source needs goggles" : undefined);
    if (refuse !== undefined) { push(record("DONE", new TextEncoder().encode(refuse))); return; }
    let seq = 0, at = 0, bytes = 0, sent = 0, min = Infinity, max = 0, keys = 0, last = performance.now();
    const isKey = (au: Uint8Array) => au[4] === 0x67;   // SPS first
    timer = setInterval(() => {
      const now = performance.now();
      // a timer that was held up (a background tab) skips the missed time and resumes at a key frame,
      // as the bridge does when the PC falls behind, instead of queuing every missed frame
      if (now - last > MAX_BEHIND_MS) {
        last = now - 1000 / fps;
        for (let i = 0; i < units.length && !isKey(units[at % units.length]); i++) at++;
      }
      while (now - last >= 1000 / fps) {
        last += 1000 / fps;
        const au = units[at++ % units.length];
        push(record("FRAM", be64(dev()), be32(seq), au));
        seq++; sent++; bytes += au.length; min = Math.min(min, au.length); max = Math.max(max, au.length);
        if (isKey(au)) keys++;
        if (sent >= fps) {
          push(record("STAT", be64(dev()), be32(1000, sent, sent, 0, 0, bytes, min, max, keys, 400, 800)));
          sent = bytes = max = keys = 0; min = Infinity;
        }
      }
    }, 5);
  }

  return {
    async send(data: Uint8Array) {
      const tag = String.fromCharCode(...data.subarray(4, 8));
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (tag === "HELO") begin(dv.getUint32(12), dv.getUint32(16));
      else if (tag === "PING") push(record("PONG", data.subarray(8, 16), be64(dev())));
    },
    async recv() {
      while (!queue.length) {
        if (closed) throw new Error("closed");
        await new Promise<void>((ok) => { wake = ok; });
      }
      return queue.shift()!;
    },
    async close() { closed = true; clearInterval(timer); wake?.(); },
  };
}
