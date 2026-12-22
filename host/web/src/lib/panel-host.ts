import { device } from "#core/contract.ts";
import type { FileEntry } from "#core/bundle.ts";
import type { Manifest } from "#core/mod/manifest.ts";

export interface PanelStream {
  send(bytes: Uint8Array): Promise<void>;
  recv(): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface PanelCaptureOptions { fps: number; width: number; height: number }

/** A screen capture the app made for the panel: the panel gets its frames, never the stream. */
export interface PanelCaptureSource {
  frames: ReadableStream<VideoFrame>;   // closes when the capture ends
  frameRate: number | null;
  stop(): void;
}

export interface PanelOperations {
  readAsset(path: string): Promise<Uint8Array>;
  getStatus(): Promise<{ installed: boolean; version: string; running: boolean }>;
  getConfig(): Promise<Record<string, string>>;
  setConfig(values: Record<string, string>): Promise<void>;
  readData(slot: string, limit: number): Promise<Uint8Array | null>;
  writeData(slot: string, bytes: Uint8Array): Promise<void>;
  removeData(slot: string): Promise<void>;
  readFile(path: string, limit: number): Promise<Uint8Array>;
  getPreference(key: string): Promise<string | null>;
  setPreference(key: string, value: string): Promise<void>;
  requestRestart(): Promise<boolean>;
  launch(index: number, args: string[]): Promise<{ pid: number }>;
  openStream(pid: number): Promise<PanelStream>;
  startCapture(opts: PanelCaptureOptions): Promise<PanelCaptureSource>;
}

type Emit = (message: Record<string, unknown>, transfer: Transferable[]) => void;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const has = (value: object, key: string) => Object.hasOwn(value, key);
const MAX_PENDING = 8;
const MAX_CAPTURE_IN_FLIGHT = 4;   // frames posted to the panel and not yet received
const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_PREFERENCES_LENGTH = 4096;
const PREFERENCE_KEY = /^[a-zA-Z0-9_-]{1,64}$/;

export class PanelPreferences {
  private readonly storageKey: string;

  constructor(private readonly storage: Storage, id: string) {
    this.storageKey = `tinkerglass.panel.${id}.preferences`;
  }

  private read(): Record<string, string> {
    const raw = this.storage.getItem(this.storageKey);
    if (raw === null) return {};
    if (raw.length > MAX_PREFERENCES_LENGTH) throw new Error("panel preferences exceed size limit");
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) throw new Error("invalid panel preferences");
    const entries: [string, string][] = [];
    for (const [key, item] of Object.entries(value)) {
      if (!PREFERENCE_KEY.test(key) || typeof item !== "string" || item.length > 1024)
        throw new Error("invalid panel preferences");
      entries.push([key, item]);
    }
    return Object.fromEntries(entries);
  }

  get(key: string): string | null {
    const values = this.read();
    return has(values, key) ? values[key] : null;
  }

  set(key: string, value: string): void {
    const values = this.read();
    const raw = JSON.stringify({ ...values, [key]: value });
    if (raw.length > MAX_PREFERENCES_LENGTH) throw new Error("panel preferences exceed size limit");
    this.storage.setItem(this.storageKey, raw);
  }
}

export function installedPanelAsset(id: string, files: FileEntry[], path: string): FileEntry | undefined {
  if (!path.startsWith("assets/") || path.length > device.limits.max_path ||
      !/^[A-Za-z0-9._/-]+$/.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")) return undefined;
  return files.find((file) => file.path === `mods/${id}/${path}` &&
    file.size <= device.limits.ram_bytes && file.mode === "0644" && file.label === "file");
}

/** The panel operations of one installed mod, scoped to its manifest; panels may use all of them. */
export class PanelSession {
  private closed = false;
  private stream: PanelStream | null = null;
  private streamOpening = false;
  private streamOpened: Promise<void> | null = null;
  private streamClosing: Promise<void> | null = null;
  private streamStop: Promise<void> | null = null;
  private streamCancel = false;
  private closing: Promise<void> | null = null;
  private streamReading = false;
  private streamWriting = false;
  private capture: { id: number; source: PanelCaptureSource; reader: ReadableStreamDefaultReader<VideoFrame>; inFlight: number } | null = null;
  /** The capture whose start is waiting for the browser, and whether the panel stopped it meanwhile. */
  private captureOpening: number | null = null;
  private captureCancelled = false;

  constructor(
    private readonly manifest: Manifest,
    private readonly ops: PanelOperations,
    private readonly emit: Emit = () => { throw new Error("no channel for panel events"); },
  ) {}

  private slot(value: unknown): { name: string; max: number } {
    if (typeof value !== "string" || !this.manifest.data || !has(this.manifest.data, value))
      throw new Error("unknown data slot");
    const slot = this.manifest.data[value];
    const max = Math.floor(slot.max_kb * 1024);
    if (!Number.isFinite(slot.max_kb) || max < 1 ||
        max > device.limits.ram_bytes ||
        slot.file === "." || slot.file === "..")
      throw new Error("invalid data slot");
    return { name: value, max };
  }

  async request(method: string, params: unknown): Promise<unknown> {
    // a panel's teardown may still close its stream after the session ended; everything else is refused
    if (this.closed) {
      if (method === "stream.close") return null;
      throw new Error("panel closed");
    }
    if (!isRecord(params)) throw new Error("invalid request parameters");
    switch (method) {
      case "asset.get":
        if (typeof params.path !== "string" || params.path.length > device.limits.max_path)
          throw new Error("invalid panel asset path");
        return this.ops.readAsset(params.path);
      case "status.get":
        return this.ops.getStatus();
      case "config.get":
        return this.ops.getConfig();
      case "config.set": {
        if (!isRecord(params.values)) throw new Error("invalid config values");
        const values: Record<string, string> = {};
        for (const [key, value] of Object.entries(params.values)) {
          if (!this.manifest.config || !has(this.manifest.config, key) ||
              typeof value !== "string" || value.length > 1024 || /[\r\n\0]/.test(value))
            throw new Error("invalid config value");
          values[key] = value;
        }
        if (!Object.keys(values).length) throw new Error("no config values");
        await this.ops.setConfig(values);
        return null;
      }
      case "data.get": {
        const slot = this.slot(params.slot);
        const bytes = await this.ops.readData(slot.name, slot.max);
        if (bytes && bytes.byteLength > slot.max) throw new Error("data exceeds slot limit");
        return bytes;
      }
      case "data.set": {
        const slot = this.slot(params.slot);
        if (!(params.bytes instanceof Uint8Array) || params.bytes.byteLength > slot.max)
          throw new Error("invalid data payload");
        await this.ops.writeData(slot.name, params.bytes);
        return null;
      }
      case "data.remove":
        await this.ops.removeData(this.slot(params.slot).name);
        return null;
      case "file.get": {
        const path = params.path;
        if (typeof path !== "string" || path.length > device.limits.max_path ||
            !path.startsWith("/") || path.includes("\0") ||
            path.slice(1).split("/").some((part) => !part || part === "." || part === ".."))
          throw new Error("invalid file path");
        const bytes = await this.ops.readFile(path, device.limits.ram_bytes);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > device.limits.ram_bytes)
          throw new Error("file exceeds size limit");
        return bytes;
      }
      case "preference.get":
        if (typeof params.key !== "string" || !PREFERENCE_KEY.test(params.key))
          throw new Error("invalid preference key");
        return this.ops.getPreference(params.key);
      case "preference.set":
        if (typeof params.key !== "string" || !PREFERENCE_KEY.test(params.key) ||
            typeof params.value !== "string" || params.value.length > 1024)
          throw new Error("invalid preference");
        await this.ops.setPreference(params.key, params.value);
        return null;
      case "restart.request":
        return this.ops.requestRestart();
      case "launch": {
        if (!Number.isSafeInteger(params.index) || typeof params.index !== "number" ||
            params.index < 0 || params.index >= (this.manifest.menu?.length ?? 0) ||
            !Array.isArray(params.args) || params.args.length > 8 ||
            params.args.some((arg) => typeof arg !== "string" || !/^[A-Za-z0-9._,:=/+-]{1,64}$/.test(arg)))
          throw new Error("invalid launch request");
        return { pid: (await this.ops.launch(params.index, params.args)).pid };
      }
      case "stream.open": {
        const pid = params.pid ?? 0;
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 0 || pid > 0xffffffff)
          throw new Error("invalid stream pid");
        if (this.stream || this.streamOpening || this.streamStop) throw new Error("stream already open");
        this.streamOpening = true;
        let finished!: () => void;
        this.streamOpened = new Promise((resolve) => { finished = resolve; });
        try {
          const stream = await this.ops.openStream(pid);
          if (this.closed || this.streamCancel) { await this.releaseStream(stream); throw new Error("stream opening cancelled"); }
          this.stream = stream;
        } finally { this.streamOpening = false; finished(); }
        return null;
      }
      case "stream.send": {
        if (!this.stream || this.streamWriting) throw new Error("stream not open or write pending");
        if (!(params.bytes instanceof Uint8Array) || params.bytes.byteLength > MAX_STREAM_BYTES)
          throw new Error("invalid stream payload");
        this.streamWriting = true;
        try { await this.stream.send(params.bytes); } finally { this.streamWriting = false; }
        return null;
      }
      case "stream.recv": {
        if (!this.stream || this.streamReading) throw new Error("stream not open or read pending");
        this.streamReading = true;
        try {
          const bytes = await this.stream.recv();
          if (bytes.byteLength > MAX_STREAM_BYTES) throw new Error("stream response too large");
          return bytes;
        } finally { this.streamReading = false; }
      }
      case "stream.close":
        await this.stopStream();
        return null;
      case "capture.start": {
        const { fps, width, height } = params;
        const id = params.capture;
        if (!Number.isSafeInteger(id) || (id as number) < 1) throw new Error("invalid capture request");
        if (!Number.isSafeInteger(fps) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
            (fps as number) < 1 || (fps as number) > 240 ||
            (width as number) < 1 || (width as number) > 7680 || (height as number) < 1 || (height as number) > 4320)
          throw new Error("invalid capture request");
        if (this.capture || this.captureOpening !== null) throw new Error("capture already running");
        this.captureOpening = id as number;
        this.captureCancelled = false;
        let source: PanelCaptureSource;
        try {
          source = await this.ops.startCapture({ fps: fps as number, width: width as number, height: height as number });
        } finally { this.captureOpening = null; }
        if (this.closed) { source.stop(); throw new Error("panel closed"); }
        if (this.captureCancelled) { source.stop(); throw new Error("capture stopped"); }
        this.capture = { id: id as number, source, reader: source.frames.getReader(), inFlight: 0 };
        void this.pump(this.capture);
        // the panel's clock differs from this page's: it needs the origin to compare frame timestamps
        return { frameRate: source.frameRate, timeOrigin: performance.timeOrigin };
      }
      case "capture.stop":
        // a stop belongs to one capture: a late one must not end its successor
        if (this.capture?.id === params.capture) this.stopCapture();
        // one still waiting for the browser is stopped as soon as it arrives
        else if (this.captureOpening !== null && this.captureOpening === params.capture) this.captureCancelled = true;
        return null;
      default:
        throw new Error("unknown panel operation");
    }
  }
  private async pump(capture: NonNullable<PanelSession["capture"]>): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await capture.reader.read();
        if (done) break;
        if (this.capture !== capture) { value.close(); break; }
        // a panel that does not receive frames must not make this page queue them
        if (capture.inFlight >= MAX_CAPTURE_IN_FLIGHT) { value.close(); continue; }
        try { this.emit({ version: 1, event: "capture.frame", capture: capture.id, frame: value }, [value]); }
        catch (error) { value.close(); throw error; }
        capture.inFlight++;
      }
    } catch { /* the panel went away, or the capture failed: both end it */ }
    if (this.capture !== capture) return;
    this.stopCapture();
    try { this.emit({ version: 1, event: "capture.end", capture: capture.id }, []); } catch { /* the panel went away */ }
  }

  /** The panel received a frame of this capture. */
  frameReceived(id: unknown): void {
    if (this.capture && this.capture.id === id && this.capture.inFlight > 0) this.capture.inFlight--;
  }

  private stopCapture(): void {
    const capture = this.capture;
    if (!capture) return;
    this.capture = null;
    capture.source.stop();
    void capture.reader.cancel().catch(() => {});
  }

  private async releaseStream(stream: PanelStream): Promise<void> {
    const closing = stream.close();
    this.streamClosing = closing;
    try { await closing; } finally { if (this.streamClosing === closing) this.streamClosing = null; }
  }

  private stopStream(): Promise<void> {
    if (this.streamStop) return this.streamStop;
    this.streamCancel = true;
    const stop = (async () => {
      await this.streamOpened;
      const stream = this.stream;
      this.stream = null;
      if (stream) await this.releaseStream(stream);
      if (this.streamClosing) await this.streamClosing;
    })();
    this.streamStop = stop;
    return stop.finally(() => {
      if (this.streamStop === stop) this.streamStop = null;
      this.streamCancel = false;
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.stopCapture();
    this.closing = this.stopStream();
    return this.closing;
  }
}

/** One port belongs to one installed release and never receives a Device or USBDevice. */
export class PanelHost {
  private closed = false;
  private closing: Promise<void> | null = null;
  private pending = new Set<number>();
  private readonly session: PanelSession;

  constructor(
    private readonly port: MessagePort,
    manifest: Manifest,
    ops: PanelOperations,
    private readonly onclose?: () => void,
  ) {
    this.session = new PanelSession(manifest, ops, (message, transfer) => {
      if (this.closed) throw new Error("panel closed");
      this.port.postMessage(message, transfer);
    });
    port.onmessage = (event: MessageEvent<unknown>) => { void this.receive(event.data); };
    port.start();
  }

  private async receive(message: unknown): Promise<void> {
    if (!this.closed && isRecord(message) && message.version === 1 && message.event === "capture.received") {
      this.session.frameReceived(message.capture);
      return;
    }
    if (this.closed || !isRecord(message) || message.version !== 1 ||
        !Number.isSafeInteger(message.id) || typeof message.id !== "number" || message.id < 1 ||
        typeof message.method !== "string" || message.method.length > 32) return;
    const id = message.id;
    if (message.method === "panel.close") {
      try { await this.close(); }
      catch (error) { console.error("panel close failed", error); }
      return;
    }
    if (this.pending.has(id)) return;
    if (this.pending.size >= MAX_PENDING && message.method !== "capture.stop") {
      this.port.postMessage({ version: 1, id, ok: false, error: "too many requests" });
      return;
    }
    this.pending.add(id);
    try {
      const result = await this.session.request(message.method, message.params);
      if (!this.closed) {
        if (result instanceof Uint8Array) {
          const bytes = new Uint8Array(result);
          this.port.postMessage({ version: 1, id, ok: true, result: bytes }, [bytes.buffer]);
        } else this.port.postMessage({ version: 1, id, ok: true, result });
      }
    } catch (error) {
      if (!this.closed) this.port.postMessage({ version: 1, id, ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally { this.pending.delete(id); }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.port.close();
    this.onclose?.();
    this.closing = this.session.close();
    return this.closing;
  }
}
