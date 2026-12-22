// One Screen Cast session, shared by the panel and `tg screencast`: start the bridge through the
// link and read its link stream, or talk to a bridge over a network pipe.
import { device, devPath } from "#core/contract.ts";
import type { ControlLink, Pipe } from "#core/link.ts";
import { accessUnit, type AccessUnit } from "./h264.ts";
import type { Health } from "./health.ts";
import { hello, newNonce, PIXFMT, ping, quit, Reader, type Info, type Want } from "./wire.ts";

export interface CastOptions {
  /** over the link: the connection the bridge is launched on */
  link?: ControlLink | null;
  /** over the network: a connection to a running bridge */
  pipe?: Pipe;
  want: Want;
  health: Health;
  onFrame: (data: Uint8Array, info: Info, ptsUs: number, au: AccessUnit | null) => void;
  onLog?: (line: string) => void;
  /** gives up the start: no stream is opened after it */
  signal?: AbortSignal;
}

export interface Cast {
  info: Info;
  /** resolves with why the session ended */
  ended: Promise<string>;
  /** the session ended on a transport or parsing error or a bridge gone silent, not because either side ended it */
  failed: () => boolean;
  stop: (why?: string) => Promise<void>;
}

/** The bridge answers HELO with INFO within this long; NV12 longer: its INFO waits for the first frame, from
 *  either of two channels it tries in turn. */
const INFO_MS = 5000;
const NV12_INFO_MS = 2 * device.liveview_clean.first_frame_ms + 6000;
/** A liveview source that gives no frame within this long is taken as unavailable. */
const FIRST_FRAME_MS = 4000;
/** Stopping waits this long for QUIT to go out, and again for the stream to close. */
const STOP_WAIT_MS = 1000;
const PING_MS = 1000;
/** A started cast that hears nothing this long has lost its bridge (STAT comes every second): one
 *  that was killed may send no DONE. */
const SILENT_MS = 4000;
/** The most the link waits: a running network bridge may take most of it to release its link. */
const LAUNCH_READY_MS = device.limits.link_ready_max_ms;
/** The bridge's link stream (tg_stream.h): the mod's id. */
export const SERVICE = "screencast";

/** Replaces the link stream: the demo page and the host tests play a recorded stream. With `link`,
 *  only for that connection, so real goggles connected later in the same page are not replaced. */
export const seam: { stream?: () => Promise<Pipe>; link?: ControlLink | null } = {};

const LOG = devPath("run", `screencast/${device.files.bridge_log}`);

/** Start the bridge for the link (a launch request always is; a tap in the menu may serve the network); a refusal
 *  carries the last line of its log (it says why). */
async function launch(control: ControlLink): Promise<number> {
  try {
    return (await control.launch({ entry: "screencast", replace: true, readyTimeoutMs: LAUNCH_READY_MS })).pid;
  } catch (e) {
    const log = await control.readWhole(LOG).catch(() => null);
    const last = log ? new TextDecoder().decode(log).trim().split("\n").pop()?.replace(/^\d+ /, "") : undefined;
    throw new Error(last ? `${(e as Error).message}: ${last}` : (e as Error).message);
  }
}

const CANCELLED = "the start was cancelled";

/** Resolves with CANCELLED once `signal` aborts; never without one. */
function cancelledBy(signal?: AbortSignal): Promise<string> {
  return new Promise<string>((ok) => {
    if (signal?.aborted) ok(CANCELLED);
    else signal?.addEventListener("abort", () => ok(CANCELLED), { once: true });
  });
}

/** The stream over the link: the bridge is launched, then its stream opened. A cancel does not wait
 *  for a launch already sent (that bridge, never opened, exits after FIRST_CLIENT_S) or for a
 *  stream being opened (it is closed when it arrives). */
async function linkStream(link: ControlLink, o: CastOptions, cancelled: Promise<string>): Promise<Pipe> {
  if (o.signal?.aborted) throw new Error(CANCELLED);
  const pid = await Promise.race([launch(link), cancelled]);
  if (typeof pid === "string" || o.signal?.aborted) throw new Error(CANCELLED);
  o.onLog?.(`bridge started (pid ${pid})`);
  const fake = seam.stream && (!seam.link || seam.link === link) ? seam.stream : null;
  const opening = (fake ?? (() => link.openStream(SERVICE, pid)))();
  const stream = await Promise.race([opening, cancelled]);
  if (typeof stream === "string") {
    void opening.then((s) => s.close().catch(() => {}), () => {});
    throw new Error(CANCELLED);
  }
  if (o.signal?.aborted) {
    void stream.close().catch(() => {});     // not awaited: its StreamClose may wait the link's reply timeout
    throw new Error(CANCELLED);
  }
  return stream;
}

interface Deadline { expired: Promise<string>; cancel: () => void }

/** Resolves with `why` after `ms`, unless cancelled. */
function deadline(ms: number, why: string): Deadline {
  let t: ReturnType<typeof setTimeout>;
  const expired = new Promise<string>((ok) => { t = setTimeout(() => ok(why), ms); });
  return { expired, cancel: () => clearTimeout(t) };
}

/** A promise and the function that resolves it. */
function signal<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((ok) => { resolve = ok; });
  return { promise, resolve };
}

export async function startCast(o: CastOptions): Promise<Cast> {
  if (!o.link && !o.pipe) throw new Error("startCast needs a link or a pipe");
  const where = o.pipe ? "network connection" : "link stream";
  const cancelled = cancelledBy(o.signal);
  // a start that fails before the session ends the health it was given: the panel shows why, not "connecting"
  const startFailed = (e: unknown) => { o.health.end(e instanceof Error ? e.message : String(e)); return e; };
  const video = o.pipe ?? await linkStream(o.link!, o, cancelled).catch((e) => { throw startFailed(e); });
  if (o.signal?.aborted) {
    void video.close().catch(() => {});      // closed, but not waited for (as in linkStream)
    throw startFailed(new Error(CANCELLED));
  }
  const h = o.health;
  const nonce = newNonce();
  const reader = new Reader(nonce);
  let info: Info | null = null;
  let running = true, failed = false;
  const ended = signal<string>();
  const gotInfo = signal<Info>();
  const gotFrame = signal<void>();

  // sends go out in order
  let tail: Promise<void> = Promise.resolve();
  let heard = performance.now();
  const transport = o.pipe ? "network" : "link";
  // a transport failure or a silent bridge after the start ends the cast as failed and releases the transport
  const lost = (why: string) => { if (running) { failed = true; void stop(why); } };
  const send = (b: Uint8Array) => (tail = tail.then(() => video.send(b)).catch((e) => lost(`${transport}: ${(e as Error).message}`)));
  const pinger = setInterval(() => {
    if (info && performance.now() - heard > SILENT_MS) lost(`the Screen Cast bridge sent nothing for ${SILENT_MS / 1000} s`);
    else send(ping(performance.now() * 1000));
  }, PING_MS);

  // every caller waits for the one shutdown: a retry must not start while it can still end the shared health
  let stopping: Promise<void> | undefined;
  const stop = (why = "stopped") => stopping ??= (async () => {
    running = false;
    clearInterval(pinger);
    // only once answered: a bridge that has not answered has nothing to quit
    if (info) send(quit());
    // the bridge may be gone or not reading: QUIT and the close are best-effort, bounded
    await Promise.race([tail, deadline(STOP_WAIT_MS, "").expired]);
    await Promise.race([video.close().catch(() => {}), deadline(STOP_WAIT_MS, "").expired]);
    h.end(why);
    ended.resolve(why);
  })();

  (async () => {
    try {
      while (running) {
        const chunk = await video.recv();
        if (!running) break;              // stop() ran while the read was pending: nothing more reaches the caller
        heard = performance.now();
        h.rx(chunk.length);
        for (const m of reader.push(chunk)) {
          if (!running) break;
          if (m.type === "info") { info = m.info; h.start(m.info); gotInfo.resolve(m.info); }
          else if (m.type === "frame" && info) {
            const au = info.pixfmt === PIXFMT.H264 ? accessUnit(m.data) : null;
            h.frame(m.data.length, au ? au.key : true, m.ptsUs);
            o.onFrame(m.data, info, m.ptsUs, au);
            gotFrame.resolve();
          }
          else if (m.type === "stat") h.stat(m.stat);
          else if (m.type === "pong") h.clock.sample(m.pcUs, m.deviceUs, performance.now() * 1000);
          else if (m.type === "done") { await stop(`the goggles ended the cast: ${m.reason}`); return; }
        }
      }
    } catch (e) {
      lost(`${transport}: ${(e as Error).message}`);
    }
  })();

  /** The session up to `step`, or why it failed (the session is stopped then). */
  const until = async <T>(step: Promise<T>, d: Deadline): Promise<T> => {
    const r = await Promise.race([step, ended.promise, d.expired, cancelled]);
    d.cancel();
    if (typeof r !== "string") return r;
    await stop(r);
    throw new Error(r);
  };

  send(ping(performance.now() * 1000));
  send(hello(nonce, o.want));
  const first = await until(gotInfo.promise, deadline(o.want.format === "nv12" ? NV12_INFO_MS : INFO_MS, `the Screen Cast bridge did not answer on the ${where}`));
  // INFO then DONE is a refusal for any format: a frame, or the end, decides
  await until(gotFrame.promise, deadline(FIRST_FRAME_MS, `no frame within ${FIRST_FRAME_MS / 1000} s`));
  if (reader.skipped) o.onLog?.(`skipped ${reader.skipped} bytes of an earlier session`);
  return { info: first, failed: () => failed, ended: ended.promise, stop };
}
