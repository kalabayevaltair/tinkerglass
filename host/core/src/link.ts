/// <reference types="w3c-web-usb" />
// The control link: tinkerglass' control protocol (contract/tinkerglass-control.proto), served on
// the goggles by core.link: on the two identical link interfaces of the tinkerglass USB mode, or
// by the host's own `tinkerglass_link --socket` over ADB (adblink.ts). One client for any byte
// pipe; `connectLink` claims the lowest free link interface over the WebUSB API (navigator.usb in
// the browser). A client holds one connection and opens all its streams on it (`openStream`); the
// second interface is for a second client.
//
// The messages, their types and the enums are ts-proto's code (./gen, `tg dev proto`), exported
// from here; the host tests run them against core.link's nanopb code (device/core/link/test).
import { device as contract } from "./contract.ts";
import {
  BootMode, ClientMessage, Code, PowerAction, Protocol, ServerMessage, UsbAction,
  type Committed, type Config, type ConfigSet, type Event, type FileData, type Launch, type Launched,
  type ModManifest, type Mount, type Progress, type Request, type Response, type Role, type Rolled, type Setting, type ShellData, type Status, type Topic,
  type Uninstalled, type UsbState, type Welcome,
} from "./gen/tinkerglass-control.ts";

export * from "./gen/tinkerglass-control.ts";

export const FRAME_MAGIC = 0x54;          // 'T'
export const FRAME_VERSION = 1;
export const FRAME_HEADER = 8;
export const PAYLOAD_MAX = contract.limits.link_payload_max;
/** The most bytes of a stream in one frame. */
export const STREAM_CHUNK = contract.limits.link_stream_chunk;
/** What a read of one transfer asks for: a whole stream frame, rounded up to bulk packets, and one more. */
export const RECV_MAX = (Math.ceil((FRAME_HEADER + STREAM_CHUNK) / 512) + 1) * 512;
/** The protocol this client speaks: the schema's highest. It talks only to a server of the same
 *  one; goggles that answer with an older one need an update first (OutdatedGoggles). */
export const PROTOCOL = Math.max(...Object.values(Protocol)) as Protocol;
/** The room the server has for a request's fields, by `<request>.<field>` (`#`: entries of a list),
 *  as device/core/link/nanopb.options gives it (link-limits.test.ts compares them). A longer field
 *  makes the whole request undecodable there, so it would go unanswered until its timeout. A
 *  string takes one byte less (nanopb's terminator). */
export const FIELD_MAX: Readonly<Record<string, number>> = {
  "launch.entry": 64, "launch.args": 64, "launch.args#": 12,
  "getConfig.mod": 64, "getManifest.mod": 64,
  "setConfig.mod": 64, "setConfig.values#": 32, "setConfig.values.key": 40, "setConfig.values.value": 96,
  "readFile.path": 256, "writeFile.path": 256, "writeFile.data": 12288,
  "commit.stage": 200, "settle.dir": 96, "settle.installId": 33,
  "revert.dir": 96, "revert.installId": 33, "revert.previous": 96, "journal.text": 300,
  "shellExec.command": 8192, "shellOpen.command": 8192, "shellOpen.term": 32, "shellInput.data": 4096,
  "streamOpen.service": 64,
};

/** The longest prefix of `s` within `max` UTF-8 bytes, cut between characters. */
export function utf8Prefix(s: string, max: number): string {
  const enc = new TextEncoder();
  if (enc.encode(s).length <= max) return s;
  let out = "", n = 0;
  for (const ch of s) {
    n += enc.encode(ch).length;
    if (n > max) break;
    out += ch;
  }
  return out;
}

/** bytes per ReadFile/WriteFile piece (the server's limit) */
/** What readWhole reads at most by default (it stops at or past it). */
export const READ_MAX = 32 * 1024 * 1024;
export const FILE_CHUNK = FIELD_MAX["writeFile.data"];
/** WriteFile pieces in flight at once: the server takes them in order on its one stream, so a
 *  window only saves the round trips (docs/architecture.md, "The install, step by step"). */
export const WRITE_WINDOW = 8;

/** How long each request may take on the goggles (its name is in the error when it does not
 *  answer in time). The changes run tgd; a commit copies the whole bundle and syncs /vendor. */
export const TIMEOUTS = {
  read: 8_000, write: 10_000, start: 30_000, stop: 40_000, boot: 20_000,
  settle: 60_000, revert: 90_000, uninstall: 120_000, usb: 20_000,
  // far beyond any measured commit: past it the result is unknown, not failed
  commit: 600_000,
} as const;

/** The link interfaces of the tinkerglass USB mode: all alike (class ff, subclass 54, this protocol). */
export const USB_CLASS = 0xff;
export const USB_SUBCLASS = 0x54;
export const USB_LINK_PROTOCOL = contract.usb.link_protocol;

/** An event of a subscribed topic; `closing` also when the link is lost. */
export type LinkEvent = NonNullable<Event["body"]>;

/** Settings as a record (key → value), the way hosts use them. */
export const settings = (values: Setting[]): Record<string, string> =>
  Object.fromEntries(values.filter((v) => v.key).map((v) => [v.key, v.value]));

type Replies = { [R in NonNullable<Response["body"]> as R["$case"]]: R["value"] };

/** The body of a response, if it is the expected one. */
function reply<C extends keyof Replies>(r: Response, c: C): Replies[C] | undefined {
  const b = r.body;
  return b?.$case === c ? (b.value as Replies[C]) : undefined;
}

// ---- framing -------------------------------------------------------------------------------

/** A frame of `channel`: 0 a control message, 1-255 a stream's bytes. */
export function frame(payload: Uint8Array, channel = 0): Uint8Array {
  if (payload.length > (channel ? STREAM_CHUNK : PAYLOAD_MAX))
    throw new Error(`${channel ? "stream" : "control"} frame of ${payload.length} bytes is too large`);
  const out = new Uint8Array(FRAME_HEADER + payload.length);
  out[0] = FRAME_MAGIC; out[1] = FRAME_VERSION; out[2] = channel; out[3] = 0;
  new DataView(out.buffer).setUint32(4, payload.length, true);
  out.set(payload, FRAME_HEADER);
  return out;
}

export interface Frame { channel: number; payload: Uint8Array }

/** Joins transfers into frames; drops what is not a frame (another version, byte 3 not 0). */
export class FrameReader {
  private buf = new Uint8Array(0);
  push(chunk: Uint8Array): Frame[] {
    let buf = this.buf.length ? new Uint8Array(this.buf.length + chunk.length) : chunk;
    if (this.buf.length) { buf.set(this.buf); buf.set(chunk, this.buf.length); }
    const out: Frame[] = [];
    for (;;) {
      if (buf.length >= 1 && buf[0] !== FRAME_MAGIC) { buf = new Uint8Array(0); break; }
      if (buf.length < FRAME_HEADER) break;
      const n = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(4, true);
      if (buf[1] !== FRAME_VERSION || buf[3] !== 0 || n > (buf[2] ? STREAM_CHUNK : PAYLOAD_MAX)) { buf = new Uint8Array(0); break; }
      if (buf.length < FRAME_HEADER + n) break;
      out.push({ channel: buf[2], payload: buf.slice(FRAME_HEADER, FRAME_HEADER + n) });
      buf = buf.subarray(FRAME_HEADER + n);
    }
    this.buf = buf.slice();
    return out;
  }
}

// ---- client --------------------------------------------------------------------------------

/** One transfer out, one transfer in (`recv` resolves with whatever the next transfer brought). */
export interface Pipe {
  send(data: Uint8Array): Promise<void>;
  recv(): Promise<Uint8Array>;
  close(): Promise<void>;
}

/** A byte stream to a mod on its own channel of a connection (StreamOpen): `send` cuts the bytes
 *  into frames, `recv` gives what the mod sent, piece by piece, and throws once the stream ended. */
export interface LinkStream extends Pipe {
  readonly channel: number;
  /** resolves with why the stream ended: the mod's side (StreamClosed), the link's loss, or "closed" */
  readonly ended: Promise<string>;
}

export class LinkError extends Error {
  readonly code?: Code;
  constructor(message: string, code?: Code) { super(message); this.code = code; }
}

/** A request did not get its answer in time; `request` names it. */
export class RequestTimeout extends LinkError {
  readonly request: string;
  constructor(request: string, ms: number) {
    super(`${request}: the goggles did not answer the request in time (${ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`})`);
    this.request = request;
  }
}

/** A commit whose answer never came (its deadline, or the link went): tgd may still be writing
 *  /vendor, and whether the new version is published is unknown until a status says so. */
export class CommitUnconfirmed extends LinkError {}

/** What a request that runs tgd reports while it runs: a line of tgd's log, and whether /vendor
 *  or the boot trigger is being written now (no power-off then). */
export type OnProgress = (step: string, writing: boolean) => void;

/** The link interface is claimed by another program (another tab or browser, eyepiece-pc, a terminal):
 *  a retry cannot help until one lets go, so hosts say so instead of falling back and forth. */
export class InterfaceBusy extends LinkError {}

/** The answer to a request that ends the session a connection belongs to (Code.ENDING): tgd runs
 *  after it, the connection closes on the way. */
export interface Done { message: string; ending: boolean }

/** The goggles run a tinkerglass whose control protocol is older than this client's: update
 *  them first (over ADB), the link is not used until then. */
export class OutdatedGoggles extends LinkError {
  readonly version: string;
  readonly protocol: number;
  constructor(w: Welcome) {
    super(`the goggles run tinkerglass ${w.version || "?"} (control protocol ${w.protocol}); this app needs protocol ${PROTOCOL}: update the goggles first`);
    this.version = w.version;
    this.protocol = w.protocol;
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  new Promise<T>((ok, fail) => {
    const t = setTimeout(() => fail(new RequestTimeout(what, ms)), ms);
    p.then((v) => { clearTimeout(t); ok(v); }, (e) => { clearTimeout(t); fail(e); });
  });

const send = (m: ClientMessage) => frame(ClientMessage.encode(m).finish());

const utf8 = new TextEncoder();

/** What of a request the server could not decode, or null. */
function overLimit(body: NonNullable<Request["body"]>): string | null {
  const check = (key: string, v: unknown): string | null => {
    if (Array.isArray(v)) {
      const n = FIELD_MAX[`${key}#`];
      if (n !== undefined && v.length > n) return `${key.split(".").pop()} has ${v.length} entries; the goggles take at most ${n}`;
      for (const x of v) { const p = check(key, x); if (p) return p; }
    } else if (typeof v === "string" || v instanceof Uint8Array) {
      const max = FIELD_MAX[key], room = typeof v === "string" ? max - 1 : max, len = typeof v === "string" ? utf8.encode(v).length : v.length;
      if (max !== undefined && len > room) return `${key.split(".").pop()} is ${len} bytes; the goggles take at most ${room}`;
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) { const p = check(`${key}.${k}`, x); if (p) return p; }
    }
    return null;
  };
  return check(body.$case, body.value);
}

export interface WriteRequest { path: string; offset?: number; data?: Uint8Array; last?: boolean; remove?: boolean }

export interface ShellSession {
  readonly session: number;
  write(data: Uint8Array | string): Promise<void>;
  resize(rows: number, cols: number): Promise<void>;
  close(): Promise<void>;
  readonly exited: Promise<number>;
}

const SHELL_INPUT_MAX = FIELD_MAX["shellInput.data"];
/** The most output shellExec collects; more fails the request (a command that would flood the
 *  page's memory). */
export const SHELL_OUT_MAX = 16 * 1024 * 1024;

const STREAM_RECV_MAX = contract.limits.link_stream_recv_max;

class Stream implements LinkStream {
  private chunks: Uint8Array[] = [];
  private queued = 0;
  private wake: (() => void) | null = null;
  private why: string | null = null;
  private finish!: (why: string) => void;
  readonly ended = new Promise<string>((ok) => { this.finish = ok; });
  readonly channel: number;
  private readonly link: ControlLink;
  private readonly out: (channel: number, payload: Uint8Array) => Promise<void>;

  constructor(link: ControlLink, channel: number, out: (channel: number, payload: Uint8Array) => Promise<void>) {
    this.link = link; this.channel = channel; this.out = out;
  }

  /** a frame of this stream arrived */
  data(b: Uint8Array) {
    if (this.why !== null) return;
    if (this.queued + b.length > STREAM_RECV_MAX) {
      this.chunks = [];
      this.queued = 0;
      this.link.overflowStream(this.channel, `the stream queued over ${STREAM_RECV_MAX >> 20} MiB unread`);
      return;
    }
    this.queued += b.length;
    this.chunks.push(b);
    this.wake?.();
  }

  end(why: string) {
    if (this.why !== null) return;
    this.why = why;
    this.finish(why);
    this.wake?.();
  }

  async send(data: Uint8Array) {
    if (this.why !== null) throw new LinkError(`the stream ended: ${this.why}`);
    const sent: Promise<void>[] = [];
    for (let off = 0; off < data.length; off += STREAM_CHUNK) sent.push(this.out(this.channel, data.subarray(off, off + STREAM_CHUNK)));
    await Promise.all(sent);
  }

  async recv(): Promise<Uint8Array> {
    while (!this.chunks.length) {
      if (this.why !== null) throw new LinkError(`the stream ended: ${this.why}`);
      await new Promise<void>((ok) => { this.wake = ok; });
      this.wake = null;
    }
    const chunk = this.chunks.shift()!;
    this.queued -= chunk.length;
    return chunk;
  }

  async close() {
    if (this.why !== null) return;
    this.end("closed");
    await this.link.closeStream(this.channel);
  }
}

/** The most stream data a waiting control frame lets go first (16 full stream frames, tens of
 *  ms over USB 2), so a request still gets out while a stream sends without pause. */
const CONTROL_WAIT_BYTES = 16 * STREAM_CHUNK;

interface Outgoing { channel: number; bytes: Uint8Array; ok: () => void; fail: (e: Error) => void }

export class ControlLink {
  private reader = new FrameReader();
  private queue: Frame[] = [];
  private streams = new Map<number, Stream>();
  /** Streams whose StreamOpen answer was handed to a request that has not picked them up yet:
   *  a quick StreamClosed must not lose the stream object and its buffered bytes. */
  private opening: Stream[] = [];
  /** Frames waiting for the pipe, one in flight at a time (whole frames, never interleaved).
   *  Stream frames go first: video (PC Display) must not wait for control, which may wait
   *  for up to CONTROL_WAIT_BYTES of stream data. Each class keeps its order. */
  private streamOut: Outgoing[] = [];
  private controlOut: Outgoing[] = [];
  private outBusy = false;
  /** stream bytes sent while a control frame waited */
  private passed = 0;
  private nextId = 1;
  private pending = new Map<number, { ok: (r: Response) => void; fail: (e: Error) => void }>();
  private listeners = new Set<(e: LinkEvent) => void>();
  private progress = new Map<number, OnProgress>();
  private shellExecOut = new Map<number, (data: Uint8Array) => void>();
  private shellPty = new Map<number, { data: (b: Uint8Array) => void; exit: (code: number) => void; fail: (e: Error) => void }>();
  private earlyShell = new Map<number, ShellData[]>();
  private pumping = false;
  private closed = false;
  /** set once the link failed (the goggles went away, or the session ended) */
  lost: Error | null = null;
  welcome?: Welcome;

  readonly pipe: Pipe;
  constructor(pipe: Pipe) { this.pipe = pipe; }

  /** Events of the subscribed topics, and a closing/lost notice; returns the unsubscribe. */
  onEvent(fn: (e: LinkEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** After Hello: one reader hands answers to their requests and events to the listeners. */
  private pump() {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        for (;;) {
          const m = (await this.next()).body;
          if (m?.$case === "response") {
            const done = this.pending.get(m.value.id);
            // the stream exists before its first frame can arrive; a StreamOpen nobody waits for
            // any more (its timeout) is closed again
            if (m.value.body?.$case === "streamOpened") {
              const ch = m.value.body.value.channel;
              if (done) {
                const s = new Stream(this, ch, (c, d) => this.sendStream(c, d));
                this.streams.set(ch, s);
                this.opening.push(s);
              } else void this.closeStream(ch);
            }
            if (done) { this.pending.delete(m.value.id); done.ok(m.value); }
          } else if (m?.$case === "event" && m.value.body?.$case === "streamClosed") {
            const { channel, reason } = m.value.body.value;
            this.dropStream(channel, reason);
          } else if (m?.$case === "event" && m.value.body?.$case === "progress") {
            const p: Progress = m.value.body.value;
            // a progress view's fault is not the link's: the request goes on
            try { this.progress.get(p.request)?.(p.step, p.writing); } catch { /* ignored */ }
          } else if (m?.$case === "event" && m.value.body?.$case === "shell") {
            const sh: ShellData = m.value.body.value;
            const pty = sh.session ? this.shellPty.get(sh.session) : undefined;
            if (!sh.session) {
              if (sh.data.length) this.shellExecOut.get(sh.id)?.(sh.data);
            } else if (pty) {
              if (sh.data.length) pty.data(sh.data);
              if (sh.exited) { this.shellPty.delete(sh.session); pty.exit(sh.exitCode); }
            } else {
              // a PTY's first output can arrive before its ShellOpened: kept for openShell
              const buf = this.earlyShell.get(sh.session) ?? [];
              if (buf.length < 64) { buf.push(sh); this.earlyShell.set(sh.session, buf); }
            }
          } else if (m?.$case === "event" && m.value.body?.$case === "closing") {
            // the server ends (the session stops or restarts): the interface stays, but the next
            // server knows nothing of this client; reconnect
            throw new LinkError(m.value.body.value.reason || "the goggles closed the link");
          } else if (m?.$case === "event" && m.value.body) {
            const body = m.value.body;
            for (const l of this.listeners) try { l(body); } catch { /* a listener's fault, not the link's */ }
          }
        }
      } catch (e) {
        this.lost = e instanceof Error ? e : new Error(String(e));
        // requests in flight can't be answered any more: fail them now, not at their timeout
        const gone = new LinkError(`the control link is gone: ${this.lost.message}`);
        for (const p of this.pending.values()) p.fail(gone);
        this.pending.clear();
        for (const s of this.shellPty.values()) s.fail(gone);
        this.shellPty.clear();
        this.earlyShell.clear();
        for (const ch of [...this.streams.keys()]) this.dropStream(ch, this.closed ? "closed" : `the control link is gone: ${this.lost.message}`);
        this.opening = [];
        const closing: LinkEvent = { $case: "closing", value: { reason: this.lost.message } };
        if (!this.closed) for (const l of this.listeners) try { l(closing); } catch { /* as above */ }
      }
    })();
  }

  /** The next control message; stream frames on the way go to their stream. */
  private async next(): Promise<ServerMessage> {
    for (;;) {
      while (!this.queue.length) this.queue.push(...this.reader.push(await this.pipe.recv()));
      const f = this.queue.shift()!;
      if (f.channel === 0) return ServerMessage.decode(f.payload);
      this.streams.get(f.channel)?.data(f.payload);
    }
  }

  private sendStream(channel: number, data: Uint8Array): Promise<void> {
    return new Promise<void>((ok, fail) => {
      this.streamOut.push({ channel, bytes: frame(data, channel), ok, fail });
      this.flush();
    });
  }

  /** A control message, queued behind the stream frames waiting (see streamOut). */
  private sendControl(m: ClientMessage): Promise<void> {
    return new Promise<void>((ok, fail) => {
      this.controlOut.push({ channel: 0, bytes: send(m), ok, fail });
      this.flush();
    });
  }

  private flush() {
    if (this.outBusy) return;
    const control = this.controlOut.length > 0 && (!this.streamOut.length || this.passed >= CONTROL_WAIT_BYTES);
    const next = control ? this.controlOut.shift() : this.streamOut.shift();
    if (!next) return;
    if (control) this.passed = 0;
    else if (this.controlOut.length) this.passed += next.bytes.length;
    this.outBusy = true;
    this.pipe.send(next.bytes).then(next.ok, next.fail).finally(() => {
      this.outBusy = false;
      this.flush();
    });
  }

  /** The stream ended: its waiting frames fail, its reader hears why. */
  private dropStream(channel: number, why: string) {
    const s = this.streams.get(channel);
    this.streams.delete(channel);
    s?.end(why);
    const gone = new LinkError(`the stream ended: ${why}`);
    this.streamOut = this.streamOut.filter((o) => o.channel !== channel || (o.fail(gone), false));
  }

  /** LinkStream.close(): the goggles end the mod's side too (an error answer is a stream that ended already). */
  async closeStream(channel: number) {
    this.dropStream(channel, "closed");
    if (this.lost || this.closed) return;
    await this.request({ $case: "streamClose", value: { channel } }, TIMEOUTS.read, "closing a stream").catch(() => {});
  }

  /** Close only this stream (its unread queue outgrew the limit); the connection stays up. */
  overflowStream(channel: number, why: string) {
    this.dropStream(channel, why);
    if (this.lost || this.closed) return;
    void this.request({ $case: "streamClose", value: { channel } }, TIMEOUTS.read, "closing a stream").catch(() => {});
  }

  /** A byte stream to `service` (a mod id) on this connection; the mod must be listening on its
   *  stream socket (tg_stream.h), so a bridge is launched first. `pid` (its Launch's): only that
   *  instance may answer (Code.NOT_FOUND otherwise). */
  async openStream(service: string, pid = 0): Promise<LinkStream> {
    const what = `opening a stream to ${service}`;
    const ch = reply(await this.ok({ $case: "streamOpen", value: { service, pid } }, what), "streamOpened")?.channel;
    if (!ch) throw new LinkError(`${what}: no channel in the answer`);
    const s = this.streams.get(ch) ?? this.opening.find((x) => x.channel === ch);
    if (!s) throw new LinkError(`${what}: no channel in the answer`);
    const i = this.opening.indexOf(s);
    if (i >= 0) this.opening.splice(i, 1);
    return s;
  }

  /** Hello → Welcome; afterwards a reader runs for answers and events. A goggle without a
   *  session does not answer: then this times out. The write is inside the timeout too: with the
   *  USB mode on but nothing serving the interface (mods stopped or uninstalled) the bulk write
   *  itself never completes. */
  async hello(role: Role, client: string, timeoutMs = 2000): Promise<Welcome> {
    let step = "write";
    const exchange = (async () => {
      await this.sendControl({ body: { $case: "hello", value: { role, protocol: PROTOCOL, client } } });
      step = "reply";
      for (;;) {                              // skip a reply that was queued for an earlier client
        const m = (await this.next()).body;
        if (m?.$case === "welcome") return m.value;
      }
    })();
    // say which step stalled: a write that never completes (the PC side: the driver, another
    // program touching the device) is not the same as a goggles side that does not reply
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cut = new Promise<never>((_, no) => { timer = setTimeout(() => no(new LinkError(step === "write"
      ? "the USB write to the link interface never completed: the mods are not running, or the USB connection is stuck (replug the goggles)"
      : "the goggles took the hello but did not answer on the link interface: are the tinkerglass mods running?")), timeoutMs); });
    try {
      this.welcome = await Promise.race([exchange, cut]);
    } finally {
      clearTimeout(timer);
    }
    if (this.welcome.protocol < PROTOCOL) throw new OutdatedGoggles(this.welcome);
    // a newer protocol's messages decode without error but may mean something else
    if (this.welcome.protocol > PROTOCOL)
      throw new LinkError(`the goggles run tinkerglass ${this.welcome.version || "?"} with control protocol ${this.welcome.protocol}; this app speaks ${PROTOCOL}: update the app`);
    this.pump();
    return this.welcome;
  }

  private async request(
    body: Request["body"],
    timeoutMs: number,
    what = body?.$case ?? "request",
    onProgress?: OnProgress,
    onShell?: (data: Uint8Array) => void,
  ): Promise<Response> {
    if (this.lost) throw new LinkError(`${what}: the control link is gone: ${this.lost.message}`);
    const over = body && overLimit(body);
    if (over) throw new LinkError(`${what}: ${over}`, Code.INVALID);
    const id = this.nextId++;
    const wait = new Promise<Response>((ok, fail) => this.pending.set(id, { ok, fail }));
    wait.catch(() => {});
    if (onProgress) this.progress.set(id, onProgress);
    // a handler that throws fails its request (later output is dropped)
    if (onShell) this.shellExecOut.set(id, (d) => {
      try { onShell(d); } catch (e) { this.pending.get(id)?.fail(e as Error); this.pending.delete(id); }
    });
    const exchange = Promise.all([
      this.sendControl({ body: { $case: "request", value: { id, body } } }),
      wait,
    ]).then(([, response]) => response);
    try {
      return await withTimeout(exchange, timeoutMs, what);
    } catch (e) {
      if (e instanceof LinkError && !(e instanceof RequestTimeout) && !e.message.startsWith(what)) throw new LinkError(`${what}: ${e.message}`, e.code);
      throw e;
    } finally {
      this.pending.delete(id);
      this.progress.delete(id);
      this.shellExecOut.delete(id);
    }
  }

  /** A request that must succeed. */
  private async ok(body: Request["body"], what: string, timeoutMs: number = TIMEOUTS.read, onProgress?: OnProgress): Promise<Response> {
    const r = await this.request(body, timeoutMs, what, onProgress);
    if (r.code !== Code.OK) throw new LinkError(r.message || `${what} failed (code ${r.code})`, r.code);
    return r;
  }

  /** A change that may end this link's session (Code.ENDING: answered, then done). */
  private async ending(body: Request["body"], what: string, timeoutMs: number, onProgress?: OnProgress): Promise<Done> {
    const r = await this.request(body, timeoutMs, what, onProgress);
    if (r.code !== Code.OK && r.code !== Code.ENDING) throw new LinkError(r.message || `${what} failed (code ${r.code})`, r.code);
    return { message: r.message, ending: r.code === Code.ENDING };
  }

  async subscribe(topics: Topic[]) {
    await this.sendControl({ body: { $case: "subscribe", value: { topics } } });
  }

  /** Every setting of a mod (or of every mod with settings), defaults filled in. */
  async getConfig(mod = ""): Promise<Config> {
    return reply(await this.ok({ $case: "getConfig", value: { mod } }, "reading the settings"), "config") ?? { mods: [] };
  }

  /** Change some settings of a mod (checked on the goggles); `apply` reloads the UI when one
   *  that is not live changed. */
  async setConfig(mod: string, values: Record<string, string>, apply: boolean): Promise<ConfigSet> {
    const list = Object.entries(values).map(([key, value]) => ({ key, value }));
    return reply(await this.ok({ $case: "setConfig", value: { mod, values: list, apply } }, "saving the settings"), "configSet")
      ?? { values: [], reloadNeeded: false, reloading: false };
  }

  /** One piece of a file (offset < 0: from the end). */
  async readFile(path: string, offset = 0, length = FILE_CHUNK): Promise<FileData> {
    return reply(await this.ok({ $case: "readFile", value: { path, offset, length } }, `reading ${path}`), "file")
      ?? { exists: false, size: 0, offset: 0, data: new Uint8Array() };
  }

  /** A whole file, piece by piece (null: there is none). /proc files report no size: read until
   *  a short piece. */
  async readWhole(path: string, max = READ_MAX): Promise<Uint8Array | null> {
    const parts: Uint8Array[] = [];
    let off = 0;
    for (;;) {
      const d = await this.readFile(path, off);
      if (!d.exists) return null;
      parts.push(d.data);
      off += d.data.length;
      // not at `size`: a /proc file reports size 0, and the server then names the end of the piece
      if (!d.data.length || d.data.length < FILE_CHUNK || off >= max) break;
    }
    const out = new Uint8Array(off);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  /** Write a whole file (next to it, renamed at the end: never half a file). Up to WRITE_WINDOW
   *  pieces are on their way at once; the publish (last) piece waits for their answers, so a
   *  failed or unconfirmed piece never publishes a partial file. */
  async writeFile(path: string, data: Uint8Array, progress?: (done: number, total: number) => void) {
    const inFlight: Promise<unknown>[] = [];
    let off = 0, failed = false, failure: unknown;
    while (off + FILE_CHUNK < data.length) {
      const piece = data.subarray(off, off + FILE_CHUNK);
      const end = off + piece.length;
      // a progress callback that throws (anything, even undefined) fails the write like a failed
      // piece: all drain first
      const p = this.ok({ $case: "writeFile", value: { path, offset: off, data: piece, last: false, remove: false } }, `writing ${path}`, TIMEOUTS.write)
        .then(() => progress?.(end, data.length)).catch((e: unknown) => { if (!failed) { failed = true; failure = e; } });
      inFlight.push(p);
      if (inFlight.length >= WRITE_WINDOW) await inFlight.shift();
      if (failed) break;
      off = end;
    }
    await Promise.all(inFlight);
    if (failed) throw failure;
    const piece = data.subarray(off);
    try {
      await this.ok({ $case: "writeFile", value: { path, offset: off, data: piece, last: true, remove: false } }, `writing ${path}`, TIMEOUTS.write);
    } catch (e) {
      if (e instanceof RequestTimeout)
        throw new LinkError(`writing ${path}: the final piece was not confirmed (the file may have been published): ${e.message}`);
      throw e;
    }
    progress?.(data.length, data.length);
  }

  async removeFile(path: string) {
    await this.ok({ $case: "writeFile", value: { path, offset: 0, data: new Uint8Array(), last: false, remove: true } }, `deleting ${path}`);
  }

  /** The goggles' mounted block devices and their space */
  async diskUsage(): Promise<Mount[]> {
    return reply(await this.ok({ $case: "diskUsage", value: {} }, "reading the disk usage"), "diskUsage")?.mounts ?? [];
  }

  /** An installed mod's mod.json as the install wrote it (`manifest`, compact JSON). */
  async getManifest(mod: string): Promise<ModManifest> {
    return reply(await this.ok({ $case: "getManifest", value: { mod } }, `reading the mod.json of ${mod}`), "manifest") ?? { mod, manifest: "" };
  }

  /** Reload the goggles' UI with the mods (as a changed setting that is not live needs). */
  async reload() {
    await this.ok({ $case: "reload", value: {} }, "reload");
  }

  /** Reboot the goggles, or switch them off as the power button does. The session does it after
   *  this answer; the link closes on the way. */
  async power(off: boolean) {
    await this.ok({ $case: "power", value: { action: off ? PowerAction.OFF : PowerAction.REBOOT } }, off ? "the power-off" : "the reboot");
  }

  /** Start an app as a menu tap does; resolves with its pid once it reported ready. */
  async launch(l: Pick<Launch, "entry"> & Partial<Launch>): Promise<Launched & { code: Code }> {
    const value: Launch = { args: [], replace: false, readyTimeoutMs: 0, ...l };
    const r = await this.request({ $case: "launch", value }, value.readyTimeoutMs + 6000, `launch ${value.entry}`);
    if (r.code !== Code.OK && r.code !== Code.ALREADY_RUNNING) throw new LinkError(r.message || `launch failed (code ${r.code})`, r.code);
    return { pid: 0, ready: false, ...reply(r, "launch"), code: r.code };
  }

  // ---- changes: the server runs tgd for them ----

  /** Start the mods now, as at boot (the session's domain). */
  async start(onProgress?: OnProgress): Promise<string> {
    return (await this.ok({ $case: "start", value: {} }, "start", TIMEOUTS.start, onProgress)).message;
  }

  /** Stop the mods; the stock UI comes back. Over the USB link the link ends with it (ending). */
  stop(onProgress?: OnProgress): Promise<Done> {
    return this.ending({ $case: "stop", value: {} }, "stop", TIMEOUTS.stop, onProgress);
  }

  /** Start at power-on: on, off, never. Never also stops a running session; over the USB link
   *  that is this link's (Code.ENDING). */
  setBoot(mode: BootMode, onProgress?: OnProgress): Promise<Done> {
    return this.ending({ $case: "boot", value: { mode } }, "boot start", TIMEOUTS.boot, onProgress);
  }

  /** A new, empty stage in the goggles' temp folder for an upload; its device path. */
  async newStage(): Promise<string> {
    const s = reply(await this.ok({ $case: "stage", value: {} }, "new stage"), "stage");
    if (!s?.path) throw new LinkError("new stage: no path in the answer");
    return s.path;
  }

  /** The stage's own tgd installs it (/vendor, or RAM). Code.FAILED with `committed` set: the
   *  version is published but a later step failed (settle or revert it with the receipt). */
  async commit(stage: string, ram: boolean, onProgress?: OnProgress): Promise<{ committed?: Committed; message: string; code: Code }> {
    // the writing warning stays until the answer, a lost link or this deadline ends the wait
    let r: Response;
    try {
      r = await this.request({ $case: "commit", value: { stage, ram } }, TIMEOUTS.commit, "commit", onProgress);
    } catch (e) {
      const why = e instanceof RequestTimeout ? `no answer in ${TIMEOUTS.commit / 60_000} minutes`
        : this.lost ? `the link went before the answer (${this.lost.message})` : null;
      if (!why) throw e;
      throw new CommitUnconfirmed(`commit: ${why}; its result is unconfirmed (the new version may or may not be published): check the status before installing again`);
    }
    return { committed: reply(r, "committed"), message: r.message, code: r.code };
  }

  /** Drop an upload stage this host gave up on before Commit. */
  async discard(stage: string): Promise<string> {
    return (await this.ok({ $case: "discard", value: { stage } }, "discarding the stage")).message;
  }

  async settle(dir: string, installId: string, arm: boolean, onProgress?: OnProgress): Promise<string> {
    return (await this.ok({ $case: "settle", value: { dir, installId, arm } }, "settle", TIMEOUTS.settle, onProgress)).message;
  }

  /** Back to `previous` after a failed update; `rolled` also when it failed half way. */
  async revert(dir: string, installId: string, previous: string, onProgress?: OnProgress): Promise<{ rolled?: Rolled; message: string; code: Code }> {
    const r = await this.request({ $case: "revert", value: { dir, installId, previous } }, TIMEOUTS.revert, "revert", onProgress);
    return { rolled: reply(r, "rolled"), message: r.message, code: r.code };
  }

  async rollback(onProgress?: OnProgress): Promise<{ rolled?: Rolled; message: string; code: Code }> {
    const r = await this.request({ $case: "rollback", value: {} }, TIMEOUTS.revert, "rollback", onProgress);
    return { rolled: reply(r, "rolled"), message: r.message, code: r.code };
  }

  /** Code.NO_UI over the USB link with the mods running: stop them first. */
  async uninstall(purge: boolean, onProgress?: OnProgress): Promise<{ message: string; uninstalled?: Uninstalled }> {
    const r = await this.ok({ $case: "uninstall", value: { purge } }, "uninstall", TIMEOUTS.uninstall, onProgress);
    return { message: r.message, uninstalled: reply(r, "uninstalled") };
  }

  leaveRam(onProgress?: OnProgress): Promise<Done> {
    return this.ending({ $case: "leaveRam", value: {} }, "leave the RAM try", TIMEOUTS.stop, onProgress);
  }

  /** The running session switches to the installed version (its tgd hands over when tgd changed). */
  async switchVersion(): Promise<void> {
    await this.ok({ $case: "switchVersion", value: {} }, "switch", TIMEOUTS.read);
  }

  /** The USB mode: read it, set it for boot start, or switch now (ADB drops ~3 s later). */
  async usb(action: UsbAction = UsbAction.UNSPECIFIED, onProgress?: OnProgress): Promise<UsbState & { message: string }> {
    const r = await this.ok({ $case: "usb", value: { action } }, "USB mode", TIMEOUTS.usb, onProgress);
    return { enabled: false, active: false, config: "", switching: false, ...reply(r, "usb"), message: r.message };
  }

  /** A line in the goggles' log from this host (installs, who did what). */
  async journal(text: string): Promise<void> {
    await this.ok({ $case: "journal", value: { text: utf8Prefix(text.replace(/[\r\n]/g, " "), FIELD_MAX["journal.text"] - 1) } }, "journal");
  }

  /** Run a one-shot shell command (`sh -c`, stdout and stderr merged). Never throws on non-zero
   *  exit. The goggles kill it after `timeoutMs` and say so (Code.TIMEOUT); the wait here is a
   *  little longer, so that answer arrives. 0: no deadline (it ends when it exits or this
   *  connection does). */
  async shellExec(command: string, timeoutMs: number = contract.limits.link_shell_exec_ms): Promise<{ out: string; code: number }> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const r = await this.request(
      { $case: "shellExec", value: { command, timeoutMs } },
      timeoutMs ? timeoutMs + 5000 : 2 ** 31 - 1,          // setTimeout's longest
      "running a shell command",
      undefined,
      (d) => {
        total += d.length;
        if (total > SHELL_OUT_MAX) throw new LinkError(`the command's output is over ${SHELL_OUT_MAX >> 20} MiB: write it to a file and read that instead`);
        chunks.push(d);
      },
    );
    if (r.code !== Code.OK) throw new LinkError(r.message || `running a shell command: code ${r.code}`, r.code);
    const all = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { all.set(c, at); at += c.length; }
    const exitCode = reply(r, "shellExit")?.exitCode ?? 0;
    return { out: new TextDecoder().decode(all), code: exitCode };
  }

  /** Open an interactive PTY shell on this link (at most one per connection). */
  async openShell(opts: {
    command?: string;
    rows?: number;
    cols?: number;
    term?: string;
    onData: (data: Uint8Array) => void;
  }): Promise<ShellSession> {
    const r = await this.ok(
      { $case: "shellOpen", value: { command: opts.command ?? "", rows: opts.rows ?? 24, cols: opts.cols ?? 80, term: opts.term ?? "xterm-256color" } },
      "opening a shell",
    );
    const session = reply(r, "shellOpened")?.session;
    if (!session) throw new LinkError("opening a shell: no session id");
    let resolveExit!: (code: number) => void;
    let rejectExit!: (e: Error) => void;
    const exited = new Promise<number>((ok, fail) => { resolveExit = ok; rejectExit = fail; });
    exited.catch(() => {});
    let done = false;
    const onExit = (code: number) => { if (!done) { done = true; resolveExit(code); } };
    const onFail = (e: Error) => { if (!done) { done = true; rejectExit(e); } };
    this.shellPty.set(session, { data: opts.onData, exit: onExit, fail: onFail });
    const early = this.earlyShell.get(session);
    if (early) {
      this.earlyShell.delete(session);
      for (const sh of early) {
        if (sh.data.length) opts.onData(sh.data);
        if (sh.exited) { this.shellPty.delete(session); onExit(sh.exitCode); }
      }
    }
    const enc = new TextEncoder();
    const link = this;
    // whole writes one after the other: a key typed during a long paste's pieces comes after it
    let writes: Promise<unknown> = Promise.resolve();
    return {
      session,
      exited,
      write(data: Uint8Array | string) {
        const bytes = typeof data === "string" ? enc.encode(data) : data;
        const done = writes.then(async () => {
          for (let off = 0; off < bytes.length; off += SHELL_INPUT_MAX) {
            await link.ok({ $case: "shellInput", value: { session, data: bytes.subarray(off, off + SHELL_INPUT_MAX) } }, "writing to the shell");
          }
        });
        writes = done.catch(() => {});
        return done;
      },
      resize: async (rows: number, cols: number) => {
        await link.ok({ $case: "shellResize", value: { session, rows, cols } }, "resizing the shell");
      },
      close: async () => {
        link.shellPty.delete(session);
        onExit(0);
        if (!link.lost && !link.closed) {
          await link.ok({ $case: "shellClose", value: { session } }, "closing the shell").catch(() => {});
        }
      },
    };
  }

  async status(timeoutMs: number = TIMEOUTS.read): Promise<Status> {
    const r = await this.request({ $case: "status", value: {} }, timeoutMs, "status");
    const s = reply(r, "status");
    if (r.code !== Code.OK || !s) throw new LinkError(r.message || `status failed (code ${r.code})`, r.code);
    return s;
  }

  /** Let go of the interface; the reader's pending read ends without a "closing" event. */
  close() {
    this.closed = true;
    for (const ch of [...this.streams.keys()]) this.dropStream(ch, "closed");
    return this.pipe.close();
  }

  /** Closed by this client (close()); unlike `lost`, not a transport failure. */
  get isClosed(): boolean { return this.closed; }
}

// ---- WebUSB --------------------------------------------------------------------------------

export interface UsbInterface extends Pipe {
  readonly interfaceNumber: number;
  readonly packetSize: number;
}

/** Chrome's refusal of any interface or device state change while another one is in flight — after
 *  this page's own release or close (the link and its ADB share one USBDevice), or another tab's —
 *  and a transfer its own close cancelled. Both clear within a moment and are not a program
 *  holding the interface. */
export const usbStateBusy = (e: unknown) => e instanceof Error &&
  (e.name === "InvalidStateError" || e.name === "AbortError" ||
    /operation that changes (the )?(interface|device) state|must be opened first|transfer was cancelled/i.test(e.message));

/** The wait for such a state change to settle, before a claim failure is taken as a refusal. */
const CLAIM_TRIES = 10;
const CLAIM_MS = 150;

/** Runs an interface state change, retrying while the refusal is another state change in flight. */
async function retried<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= CLAIM_TRIES || !usbStateBusy(e)) throw e;
      await new Promise((r) => setTimeout(r, CLAIM_MS));
    }
  }
}

/** The busy message when no link interface is free: who usually holds them. */
export const LINKS_BUSY = "Both link interfaces of the goggles are in use; stop one of these programs, then try again:\n" +
  "- another tab or window with this app\n" +
  "- eyepiece-pc, or a tinkerglass command in a terminal (tg screencast, tg dev shell)\n" +
  "- none of these: replug the goggles";

/** The busy message when the first link interface, the only one the web app takes, is held. */
export const FIRST_LINK_BUSY = "The goggles' link is in use by another tab, browser window or program (eyepiece-pc, a tg command), " +
  "so this one uses ADB. Close the other one, then Reconnect.";

/** A link interface of the device (class/subclass/protocol, never by number). */
const isLink = (i: USBInterface) => {
  const a = i.alternates[0];
  return !!a && a.interfaceClass === USB_CLASS && a.interfaceSubclass === USB_SUBCLASS && a.interfaceProtocol === USB_LINK_PROTOCOL;
};

/** Does the device offer link interfaces (is it in the tinkerglass USB mode)? */
export const hasLink = (dev: USBDevice) => dev.configurations.some((c) => c.interfaces.some(isLink));

/** Which link interface to claim: by default the lowest free one. "first-only" (the web app): the
 *  lowest-numbered one or none (FIRST_LINK_BUSY), so a holder in any tab, browser or program is
 *  seen by the claim itself. "last-first" (`tg screencast`): the highest free one, which leaves
 *  the first to the web app. */
export type LinkOrder = "lowest-free" | "first-only" | "last-first";

/** Claim a free link interface of an open or closed device (`order`) and make a pipe of its bulk
 *  pair. One this page holds already is skipped; one another program holds refuses the claim.
 *  Other interfaces stay untouched (Chrome claims per interface, so the web app's ADB and another
 *  program's interfaces keep working). */
export async function openLink(dev: USBDevice, order: LinkOrder = "lowest-free"): Promise<UsbInterface> {
  await retried(async () => {
    if (!dev.opened) await dev.open();
    if (!dev.configuration) await dev.selectConfiguration(1);
  });
  const links = dev.configuration!.interfaces.filter(isLink).sort((a, b) => a.interfaceNumber - b.interfaceNumber);
  if (!links.length) throw new LinkError("the goggles have no tinkerglass link interface: they are not in the tinkerglass USB mode (start the mods at power-on)");
  if (order === "first-only") {
    if (links[0].claimed) throw new InterfaceBusy(FIRST_LINK_BUSY);
    try {
      return await claim(dev, links[0]);
    } catch (e) {
      if (usbStateBusy(e)) throw new LinkError(`The goggles' link interface could not be claimed: ${(e as Error).message}`);
      throw e instanceof InterfaceBusy ? new InterfaceBusy(FIRST_LINK_BUSY) : e;
    }
  }
  for (const iface of order === "last-first" ? links.reverse() : links) {
    if (iface.claimed) continue;
    try {
      return await claim(dev, iface);
    } catch (e) {
      // a state change in flight that did not settle is not a holder: say so
      if (usbStateBusy(e)) throw new LinkError(`The goggles' link interface could not be claimed: ${(e as Error).message}`);
      if (!(e instanceof InterfaceBusy)) throw e;
    }
  }
  throw new InterfaceBusy(LINKS_BUSY);
}

async function claim(dev: USBDevice, iface: USBInterface): Promise<UsbInterface> {
  const alt = iface.alternates[0];
  const epIn = alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk");
  const epOut = alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk");
  if (!epIn || !epOut) throw new LinkError("the tinkerglass link interface has no bulk endpoint pair");
  try {
    // open/select again as well: another path of this page (its ADB) may have closed the device
    // between the lookup and now
    await retried(async () => {
      if (!dev.opened) await dev.open();
      if (!dev.configuration) await dev.selectConfiguration(1);
      await dev.claimInterface(iface.interfaceNumber);
    });
  } catch (e) {
    if (usbStateBusy(e)) throw e;
    throw new InterfaceBusy(`link interface ${iface.interfaceNumber} is in use by another program`);
  }
  const packetSize = epOut.packetSize || 512;
  let closing: Promise<void> | undefined;
  return {
    interfaceNumber: iface.interfaceNumber,
    packetSize,
    async send(data: Uint8Array) {
      const r = await dev.transferOut(epOut.endpointNumber, data as Uint8Array<ArrayBuffer>);
      if (r.status !== "ok") throw new LinkError(`USB write: ${r.status}`);
      if (data.length % packetSize === 0) await dev.transferOut(epOut.endpointNumber, new Uint8Array(0));
    },
    async recv() {
      const r = await dev.transferIn(epIn.endpointNumber, RECV_MAX);
      if (r.status !== "ok") throw new LinkError(`USB read: ${r.status}`);
      return r.data ? new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength) : new Uint8Array(0);
    },
    close() {
      // one promise: a caller that closed the device first waits for this very release to settle
      return closing ??= (async () => {
        try { await dev.releaseInterface(iface.interfaceNumber); } catch { /* already gone */ }
      })();
    },
  };
}

/** How to connect: Hello on the lowest free link interface. */
export interface ConnectOpts {
  /** Which link interface (the lowest free one by default). */
  order?: LinkOrder;
  /** How long the Hello may take (the default 2 s; tests use less). */
  helloMs?: number;
  /** How long the interface close may take before the device is closed instead (1.5 s). */
  closeMs?: number;
}

export async function connectLink(dev: USBDevice, role: Role, client: string, opts: ConnectOpts = {}): Promise<ControlLink> {
  const pipe = await openLink(dev, opts.order);
  const link = new ControlLink(pipe);
  try {
    await link.hello(role, client, opts.helloMs);
  } catch (e) {
    // A transfer that never completes (the server is gone) holds the close as well: do not wait
    // for it. Closing the device aborts the transfer and gives the interface back, or the next
    // attempt (the mods may start again in a moment) finds it claimed by this page. The release
    // that waited then settles before this returns, so nothing races the page's ADB reopen.
    const closed = await Promise.race([
      pipe.close().then(() => true, () => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), opts.closeMs ?? 1500)),
    ]);
    if (!closed) {
      await dev.close().catch(() => {});
      // the release that waited on the transfer settles now; give it that moment, but no longer
      await Promise.race([pipe.close().catch(() => {}), new Promise((r) => setTimeout(r, opts.closeMs ?? 1500))]);
    }
    throw e;
  }
  return link;
}
