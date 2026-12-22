import assert from "node:assert/strict";
import { test } from "node:test";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { device } from "../../core/src/contract.ts";
import { CaptureQueue } from "../../../device/sdk/panel.ts";
import { installedPanelAsset, PanelHost, PanelPreferences, type PanelCaptureSource, type PanelOperations, type PanelStream } from "../src/lib/panel-host.ts";
import { panelDocument, panelHeight } from "../src/lib/panel-frame.ts";

test("panel height messages are scoped to the current frame and bounded", () => {
  const source = {} as Window;
  const event = (data: unknown, from = source) => ({ source: from, data }) as MessageEvent<unknown>;
  assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height: 420.1 }), source), 421);
  assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height: 0 }), source), 1);
  for (const height of [-1, Infinity, NaN, 1_000_001, "500"])
    assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height }), source), null);
  assert.equal(panelHeight(event({ type: "other", height: 500 }), source), null);
  assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height: 500 }, {} as Window), source), null);
  assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height: 500 }), null), null);
});

test("panel document keeps the doctype and safely embeds host styles", () => {
  const html = '<!doctype html><html><head></head><body><p>panel</p></body></html>';
  const result = panelDocument(html, 'p::after { content: "</script>"; }');
  assert.match(result, /^<!doctype html><script>/);
  assert.ok(result.endsWith(html.slice("<!doctype html>".length)));
  assert.equal((result.match(/<\/script>/gi) ?? []).length, 1);
  assert.ok(result.includes("\\u003c/script>"));
  assert.ok(panelDocument("<div>panel</div>", "").endsWith("<div>panel</div>"));

  const themed = panelDocument(html, "", "dark");
  assert.match(themed, /^<!doctype html><script>/);
  assert.equal((themed.match(/<\/script>/gi) ?? []).length, 1);
  assert.ok(themed.includes("(() => {"));
  assert.ok(themed.includes("})();\n</script>"));
  assert.ok(themed.includes('applyTheme("dark")'));
  assert.ok(themed.includes('"tinkerglass-panel-theme"'));
});

function fixture(openStream?: (pid: number) => Promise<PanelStream>, readFile?: (path: string) => Promise<Uint8Array>,
  getPreference?: (key: string) => Promise<string | null>, restartApproved = false, onclose?: () => void,
  startCapture?: PanelOperations["startCapture"]) {
  const manifest = validateManifest({
    schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { bins: { tool: { src: ["main.c"] } } },
    menu: [{ label: "Tool", run: "tool" }],
    config: { value: { type: "string", label: "Value", default: "" } },
    data: {
      image: { label: "Image", accept: "image/*", file: "image.jpg", max_kb: 1 },
      small: { label: "Small", accept: "application/octet-stream", file: "small.bin", max_kb: 0.5 },
    },
    web: { panel: "web/Panel.svelte" },
  });
  const calls: string[] = [];
  let releaseRead: ((bytes: Uint8Array) => void) | undefined;
  const ops: PanelOperations = {
    readAsset: async () => new Uint8Array([3]),
    getStatus: async () => ({ installed: true, version: "1.0.0", running: true }),
    getConfig: async () => ({ value: "saved" }),
    setConfig: async (values) => { calls.push(`config:${values.value}`); },
    readData: async () => new Uint8Array([1, 2]),
    writeData: async (slot) => { calls.push(`write:${slot}`); },
    removeData: async (slot) => { calls.push(`remove:${slot}`); },
    readFile: readFile ?? (async (path) => { calls.push(`read:${path}`); return new Uint8Array([1, 2]); }),
    getPreference: getPreference ?? (async (key) => { calls.push(`get:${key}`); return "nv12"; }),
    setPreference: async (key, value) => { calls.push(`set:${key}:${value}`); },
    requestRestart: async () => { calls.push("restart"); return restartApproved; },
    launch: async (index, args) => { calls.push(`launch:${index}:${args.join(",")}`); return { pid: 41 }; },
    openStream: openStream ?? (async () => ({
      send: async () => { calls.push("send"); },
      recv: async () => new Promise<Uint8Array>((resolve) => { releaseRead = resolve; }),
      close: async () => { calls.push("close"); },
    })),
    startCapture: startCapture ?? (async () => { throw new Error("no capture"); }),
  };
  const channel = new MessageChannel();
  const host = new PanelHost(channel.port1, manifest, ops, onclose);
  const events: Record<string, unknown>[] = [];
  channel.port2.addEventListener("message", (event: MessageEvent<Record<string, unknown>>) => { if (event.data.event) events.push(event.data); });
  let next = 1;
  const request = (method: string, params: object = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => {
      channel.port2.removeEventListener("message", listener);
      channel.port2.close();
      reject(new Error(`panel request timed out: ${method}`));
    }, 5000);
    const listener = (event: MessageEvent<Record<string, unknown>>) => {
      if (event.data.id === id) { clearTimeout(timer); channel.port2.removeEventListener("message", listener); resolve(event.data); }
    };
    channel.port2.addEventListener("message", listener);
    channel.port2.start();
    channel.port2.postMessage({ version: 1, id, method, params });
  });

  return { host, port: channel.port2, calls, events, request, releaseRead: () => releaseRead?.(new Uint8Array([7])) };
}

test("panel preferences validate requests and propagate storage failures", async () => {
  const f = fixture();
  const failed = fixture(undefined, undefined, async () => { throw new Error("storage denied"); });
  try {
    assert.equal((await f.request("preference.get", { key: "../other" })).ok, false);
    assert.equal((await f.request("preference.set", { key: "format", value: "x".repeat(1025) })).ok, false);
    assert.equal((await f.request("preference.get", { key: "format" })).result, "nv12");
    assert.equal((await f.request("preference.set", { key: "format", value: "h264" })).ok, true);
    assert.deepEqual(f.calls, ["get:format", "set:format:h264"]);
    assert.match(String((await failed.request("preference.get", { key: "format" })).error), /storage denied/);
  } finally {
    for (const panel of [f, failed]) { await panel.host.close(); panel.port.close(); }
  }
});

test("panel restart returns whether the user approved it", async () => {
  const cancelled = fixture();
  const approved = fixture(undefined, undefined, undefined, true);
  try {
    assert.equal((await cancelled.request("restart.request")).result, false);
    assert.equal((await approved.request("restart.request")).result, true);
  } finally {
    for (const panel of [cancelled, approved]) { await panel.host.close(); panel.port.close(); }
  }
});

test("browser preferences persist per mod and reject oversized or corrupt storage", () => {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
  const first = new PanelPreferences(storage, "alpha");
  const second = new PanelPreferences(storage, "beta");
  first.set("format", "nv12");
  first.set("__proto__", "safe");
  assert.equal(new PanelPreferences(storage, "alpha").get("format"), "nv12");
  assert.equal(first.get("__proto__"), "safe");
  assert.equal(second.get("format"), null);
  first.set("a", "x".repeat(1024));
  first.set("b", "x".repeat(1024));
  first.set("c", "x".repeat(1024));
  assert.throws(() => first.set("d", "x".repeat(1024)), /size limit/);
  values.set("tinkerglass.panel.alpha.preferences", '{"format":1}');
  assert.throws(() => first.get("format"), /invalid panel preferences/);
});

test("panel file reads validate paths and bounds and report device errors", async () => {
  const panel = fixture();
  const oversized = fixture(undefined, async () => new Uint8Array(device.limits.ram_bytes + 1));
  const failed = fixture(undefined, async () => { throw new Error("device read failed"); });
  try {
    for (const path of ["relative", "/data/../vendor/x", "/data//x", "/data/x\0", "/"])
      assert.equal((await panel.request("file.get", { path })).ok, false);
    assert.deepEqual(panel.calls, []);
    assert.deepEqual((await panel.request("file.get", { path: "/system/example" })).result, new Uint8Array([1, 2]));
    assert.deepEqual(panel.calls, ["read:/system/example"]);
    assert.match(String((await oversized.request("file.get", { path: "/data/x" })).error), /size limit/);
    assert.match(String((await failed.request("file.get", { path: "/data/x" })).error), /device read failed/);
  } finally {
    for (const f of [panel, oversized, failed]) { await f.host.close(); f.port.close(); }
  }
});

test("stream opened after panel teardown is immediately released", { timeout: 10_000 }, async () => {
  let resolveOpen!: (stream: PanelStream) => void;
  let opened!: () => void;
  const started = new Promise<void>((resolve) => { opened = resolve; });
  const f = fixture(() => {
    opened();
    return new Promise((resolve) => { resolveOpen = resolve; });
  });

  let closed!: () => void;
  const released = new Promise<void>((resolve) => { closed = resolve; });
  try {
    f.port.postMessage({ version: 1, id: 100, method: "stream.open", params: {} });
    await started;
    let finished = false;
    const closing = f.host.close().then(() => { finished = true; });
    let finishedAgain = false;
    const closingAgain = f.host.close().then(() => { finishedAgain = true; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(finished, false);
    assert.equal(finishedAgain, false);
    resolveOpen({ send: async () => {}, recv: async () => new Uint8Array(), close: async () => { closed(); } });
    await released;
    await closing;
    await closingAgain;
  } finally { await f.host.close(); f.port.close(); }
});

test("stream close waits for a pending open and releases its claim", { timeout: 10_000 }, async () => {
  let resolveOpen!: (stream: PanelStream) => void;
  let opened!: () => void;
  const started = new Promise<void>((resolve) => { opened = resolve; });
  let count = 0;
  const f = fixture(() => {
    if (count++) return Promise.resolve({ send: async () => {}, recv: async () => new Uint8Array(), close: async () => {} });
    opened();
    return new Promise((resolve) => { resolveOpen = resolve; });
  });
  let released = false;
  try {
    const opening = f.request("stream.open");
    await started;
    let finished = false;
    const closing = f.request("stream.close").then((response) => { finished = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(finished, false);
    resolveOpen({ send: async () => {}, recv: async () => new Uint8Array(), close: async () => { released = true; } });
    assert.equal((await opening).ok, false);
    assert.equal((await closing).ok, true);
    assert.equal(released, true);
    assert.equal((await f.request("stream.open")).ok, true);
    assert.equal((await f.request("stream.close")).ok, true);
  } finally { await f.host.close(); f.port.close(); }
});

test("panel close notification releases stream", { timeout: 10_000 }, async () => {
  let closed!: () => void;
  const released = new Promise<void>((resolve) => { closed = resolve; });
  const f = fixture(async () => ({
    send: async () => {}, recv: async () => new Uint8Array(), close: async () => { closed(); },
  }));
  try {
    assert.equal((await f.request("stream.open")).ok, true);
    f.port.postMessage({ version: 1, id: 100, method: "panel.close", params: {} });
    await released;
  } finally { await f.host.close(); f.port.close(); }
});

test("panel operations are scoped to declared settings and slots", async () => {
  const f = fixture();
  try {
    assert.deepEqual((await f.request("config.get")).result, { value: "saved" });
    assert.equal((await f.request("config.set", { values: { other: "x" } })).ok, false);
    assert.equal((await f.request("config.set", { values: { value: "new" } })).ok, true);
    assert.equal((await f.request("data.set", { slot: "image", bytes: new Uint8Array(1025) })).ok, false);
    assert.equal((await f.request("data.set", { slot: "../other", bytes: new Uint8Array(1) })).ok, false);
    assert.equal((await f.request("data.set", { slot: "image", bytes: new Uint8Array(1024) })).ok, true);
    assert.equal((await f.request("data.set", { slot: "small", bytes: new Uint8Array(513) })).ok, false);
    assert.equal((await f.request("data.set", { slot: "small", bytes: new Uint8Array(512) })).ok, true);
    assert.equal((await f.request("launch", { index: 1, args: [] })).ok, false);
    assert.equal((await f.request("launch", { index: 0, args: [] })).ok, true);
    assert.equal((await f.request("restart.request")).result, false);
    assert.deepEqual(f.calls, ["config:new", "write:image", "write:small", "launch:0:", "restart"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("panel assets use indexed installed paths, including flattened source globs", () => {
  const entry = { path: "mods/alpha/assets/foo.dpf", size: 1, sha256: "0".repeat(64),
    mode: "0644" as const, label: "file" as const };
  assert.equal(installedPanelAsset("alpha", [entry], "assets/foo.dpf"), entry);
  for (const path of ["assets/subdir/foo.dpf", "../secret", "assets/../foo.dpf", "/assets/foo.dpf", "assets/other.dpf"])
    assert.equal(installedPanelAsset("alpha", [entry], path), undefined, path);
  assert.equal(installedPanelAsset("beta", [entry], "assets/foo.dpf"), undefined);
  assert.equal(installedPanelAsset("alpha", [{ ...entry, label: "exec" }], "assets/foo.dpf"), undefined);
});

test("stream uses one bounded read and closes on panel teardown", async () => {
  const f = fixture();
  try {
    assert.equal((await f.request("launch", { index: 0, args: ["-1"] })).ok, true);
    assert.equal((await f.request("stream.open")).ok, true);
    assert.equal((await f.request("stream.open")).ok, false);
    assert.equal((await f.request("stream.send", { bytes: new Uint8Array(4 * 1024 * 1024 + 1) })).ok, false);
    const read = f.request("stream.recv");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await f.request("stream.recv")).ok, false);
    f.releaseRead();
    assert.deepEqual((await read).result, new Uint8Array([7]));
    await f.host.close();
    assert.deepEqual(f.calls, ["launch:0:-1", "close"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("a launch answers its pid; a stream opened with it is bound to that instance", async () => {
  const pids: number[] = [];
  const f = fixture(async (pid) => { pids.push(pid); return { send: async () => {}, recv: async () => new Uint8Array(), close: async () => {} }; });
  try {
    assert.deepEqual((await f.request("launch", { index: 0, args: [] })).result, { pid: 41 });
    for (const pid of ["41", -1, 1.5, 2 ** 32]) assert.equal((await f.request("stream.open", { pid })).ok, false, String(pid));
    assert.equal((await f.request("stream.open", { pid: 41 })).ok, true);
    assert.deepEqual(pids, [41]);
  } finally { await f.host.close(); f.port.close(); }
});

test("panel close notification invokes onclose callback", async () => {
  let closed = 0;
  let resolved!: () => void;
  const done = new Promise<void>((resolve) => { resolved = resolve; });
  const f = fixture(undefined, undefined, undefined, false, () => { closed++; resolved(); });
  try {
    f.port.postMessage({ version: 1, id: 100, method: "panel.close", params: {} });
    await done;
    assert.equal(closed, 1);
  } finally { await f.host.close(); f.port.close(); }
});

function captureSource(calls: string[], produce?: (enqueue: (frame: VideoFrame) => void) => void) {
  let end!: () => void;
  const frames = new ReadableStream<VideoFrame>({
    start(controller) {
      end = () => { try { controller.close(); } catch { /* already ended */ } };
      produce?.((frame) => controller.enqueue(frame));
    },
  });
  const source: PanelCaptureSource = { frames, frameRate: 30, stop: () => { calls.push("capture-stop"); end(); } };
  return source;
}

// a transferable stand-in for a VideoFrame
const fakeFrame = (closed: number[], n: number) => Object.assign(new ArrayBuffer(8), { close: () => { closed.push(n); } }) as unknown as VideoFrame;
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const start = (id = 1) => ({ fps: 60, width: 1920, height: 1080, capture: id });

test("capture requests are validated, one at a time, and stopped by the panel or its teardown", async () => {
  const calls: string[] = [];
  const f = fixture(undefined, undefined, undefined, false, undefined, async (opts) => {
    calls.push(`capture:${opts.fps}:${opts.width}x${opts.height}`);
    return captureSource(calls);
  });
  try {
    for (const params of [{}, { ...start(), capture: 0 }, { ...start(), capture: "1" }, { ...start(), fps: 0 }, { ...start(), fps: 241 },
      { ...start(), fps: "60" }, { ...start(), width: 1.5 }, { ...start(), height: 4321 }])
      assert.equal((await f.request("capture.start", params)).ok, false, JSON.stringify(params));
    assert.deepEqual(calls, []);
    const started = (await f.request("capture.start", start(1))).result as Record<string, unknown>;
    assert.deepEqual(started, { frameRate: 30, timeOrigin: performance.timeOrigin });
    assert.equal((await f.request("capture.start", start(2))).ok, false);
    assert.equal((await f.request("capture.stop", { capture: 1 })).ok, true);
    assert.deepEqual(calls, ["capture:60:1920x1080", "capture-stop"]);
    assert.equal((await f.request("capture.start", start(2))).ok, true);
    await f.host.close();
    assert.deepEqual(calls.slice(2), ["capture:60:1920x1080", "capture-stop"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("a stop for an earlier capture leaves its successor running", async () => {
  const calls: string[] = [];
  const f = fixture(undefined, undefined, undefined, false, undefined, async () => captureSource(calls));
  try {
    assert.equal((await f.request("capture.start", start(2))).ok, true);
    assert.equal((await f.request("capture.stop", { capture: 1 })).ok, true);
    assert.equal((await f.request("capture.stop", {})).ok, true);
    assert.deepEqual(calls, []);
    assert.equal((await f.request("capture.stop", { capture: 2 })).ok, true);
    assert.deepEqual(calls, ["capture-stop"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("a capture that ends on its own is reported to the panel with its id and released", async () => {
  const calls: string[] = [];
  let source!: PanelCaptureSource;
  const f = fixture(undefined, undefined, undefined, false, undefined, async () => (source = captureSource(calls)));
  try {
    assert.equal((await f.request("capture.start", start(7))).ok, true);
    source.stop();
    for (let i = 0; i < 50 && !f.events.length; i++) await settle(10);
    assert.deepEqual(f.events.map((e) => [e.event, e.capture]), [["capture.end", 7]]);
    assert.equal((await f.request("capture.start", start(8))).ok, true);
  } finally { await f.host.close(); f.port.close(); }
});

test("a panel that does not acknowledge frames gets a bounded number of them", async () => {
  const closed: number[] = [];
  let send!: (frame: VideoFrame) => void;
  const f = fixture(undefined, undefined, undefined, false, undefined, async () => captureSource([], (enqueue) => { send = enqueue; }));
  try {
    assert.equal((await f.request("capture.start", start(3))).ok, true);
    for (let n = 0; n < 6; n++) send(fakeFrame(closed, n));
    await settle();
    assert.deepEqual(f.events.map((e) => [e.event, e.capture]), Array(4).fill(["capture.frame", 3]));
    assert.deepEqual(closed, [4, 5]);
    // an acknowledgement frees one slot, for its own capture only
    f.port.postMessage({ version: 1, event: "capture.received", capture: 99 });
    f.port.postMessage({ version: 1, event: "capture.received", capture: 3 });
    await settle();
    send(fakeFrame(closed, 6));
    send(fakeFrame(closed, 7));
    await settle();
    assert.equal(f.events.length, 5);
    assert.deepEqual(closed, [4, 5, 7]);
  } finally { await f.host.close(); f.port.close(); }
});

test("a capture the browser refuses is an error and leaves no capture running", async () => {
  let refuse = true;
  const f = fixture(undefined, undefined, undefined, false, undefined, async () => {
    if (refuse) throw new Error("Permission denied");
    return captureSource([]);
  });
  try {
    const refused = await f.request("capture.start", start());
    assert.deepEqual([refused.ok, refused.error], [false, "Permission denied"]);
    refuse = false;
    assert.equal((await f.request("capture.start", start())).ok, true);
  } finally { await f.host.close(); f.port.close(); }
});

test("a stop that names a capture still waiting for the browser stops it when it arrives", async () => {
  const calls: string[] = [];
  let grant!: () => void;
  const f = fixture(undefined, undefined, undefined, false, undefined,
    () => new Promise<PanelCaptureSource>((resolve) => { grant = () => resolve(captureSource(calls)); }));
  try {
    const starting = f.request("capture.start", start(4));
    await settle();
    assert.equal((await f.request("capture.stop", { capture: 3 })).ok, true);
    assert.equal((await f.request("capture.stop", { capture: 4 })).ok, true);
    grant();
    const refused = await starting;
    assert.deepEqual([refused.ok, refused.error], [false, "capture stopped"]);
    assert.deepEqual(calls, ["capture-stop"]);
    // the next capture is not cancelled by that stop
    const next = f.request("capture.start", start(5));
    await settle();
    grant();
    assert.equal((await next).ok, true);
    assert.deepEqual(calls, ["capture-stop"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("a capture stop is not refused when the panel's requests are all pending", async () => {
  const calls: string[] = [];
  const f = fixture(undefined, undefined, async () => new Promise<string | null>(() => {}), false, undefined, async () => captureSource(calls));
  try {
    assert.equal((await f.request("capture.start", start())).ok, true);
    for (let i = 0; i < 8; i++) void f.request("preference.get", { key: "k" }).catch(() => {});
    await settle();
    assert.equal((await f.request("preference.get", { key: "k" })).ok, false);
    assert.equal((await f.request("capture.stop", { capture: 1 })).ok, true);
    assert.deepEqual(calls, ["capture-stop"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("a stopped capture queue closes its stream without a read; a natural end delivers what is queued", async () => {
  const closed: number[] = [];
  let released = 0;
  const queue = new CaptureQueue(1, () => {}, async () => { released++; });
  const reader = queue.frames.getReader();
  queue.push(fakeFrame(closed, 1));
  queue.push(fakeFrame(closed, 2));
  queue.push(fakeFrame(closed, 3));
  assert.deepEqual(closed, [1]);
  await queue.end(true);
  assert.deepEqual(closed, [1, 2, 3]);
  await reader.closed;
  assert.equal(released, 1);

  const natural = new CaptureQueue(2, () => {}, async () => { released++; });
  const naturalReader = natural.frames.getReader();
  natural.push(fakeFrame(closed, 4));
  await natural.end(false, false);
  const { value, done } = await naturalReader.read();
  assert.equal(done, false);
  assert.ok(value);
  assert.equal((await naturalReader.read()).done, true);
  assert.equal(released, 1);
});

test("a capture queue retries a release that failed", async () => {
  let attempts = 0;
  const queue = new CaptureQueue(1, () => {}, async () => { if (++attempts === 1) throw new Error("busy"); });
  await assert.rejects(queue.end(true), /busy/);
  await queue.end(true);
  await queue.end(true);
  assert.equal(attempts, 2);
});
