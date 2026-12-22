// A whole session against a recorded stream (web/replay.ts instead of the link stream): what the
// panel and `tg screencast` see of the bridge, and the liveview refusing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { seam, startCast, type Cast, type CastOptions } from "../web/cast.ts";
import { Health } from "../web/health.ts";
import { accessUnits, replayStream } from "../web/replay.ts";
import { hello, PIXFMT } from "../web/wire.ts";

const nal = (...b: number[]) => [0, 0, 0, 1, ...b];
const stream = Uint8Array.from([
  ...nal(0x67, 0x64, 0, 0x34, 0xac), ...nal(0x68, 0xee, 0x3c), ...nal(0x65, 0xb8, 1, 2, 3),
  ...nal(0x61, 0x9a, 4), ...nal(0x61, 0x9a, 5),
]);

const link = { launch: async () => ({ pid: 1 }) } as unknown as CastOptions["link"];
const opts = (health: Health, frames: { key: boolean }[] = []): CastOptions => ({
  link, health, want: { format: "h264" },
  onFrame: (_d, _i, _p, au) => { frames.push({ key: !!au?.key }); },
});
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

test("access units of a recording keep SPS/PPS with their IDR slice", () => {
  const au = accessUnits(stream);
  assert.equal(au.length, 3);
  assert.deepEqual([...au[0].subarray(0, 5)], [0, 0, 0, 1, 0x67]);
  assert.equal(au[1][4], 0x61);
});

test("a session starts at the first frame, learns the clock and reports live", async () => {
  seam.stream = async () => replayStream(accessUnits(stream), { fps: 60, deviceOffsetUs: 7_000_000 });
  let cast: Cast | undefined;
  try {
    const health = new Health(false);
    const frames: { key: boolean }[] = [];
    cast = await startCast(opts(health, frames));
    await sleep(1300);
    const s = health.snapshot();
    assert.equal(s.state, "live");
    assert.equal(frames[0].key, true);
    assert.ok(frames.length > 20, `${frames.length} frames`);
    assert.ok(Math.abs(health.clock.offsetUs! - 7_000_000) < 20_000, `offset ${health.clock.offsetUs}`);
    assert.ok(s.bridge && s.bridge.sent === 60, "a STAT arrived");
    assert.ok(s.now && s.now.fps > 20);
    await cast.stop("done");
    assert.equal(health.snapshot().state, "ended");
  } finally {
    await cast?.stop("done");
    delete seam.stream;
  }
});

test("a second stop waits for the shutdown already under way", async () => {
  const iface = replayStream(accessUnits(stream), { fps: 60 });
  seam.stream = async () => ({ ...iface, close: async () => { await sleep(300); await iface.close(); } });
  let cast: Cast | undefined;
  try {
    const health = new Health(false);
    cast = await startCast(opts(health));
    void cast.stop("first");
    await cast.stop("second");
    assert.equal(health.snapshot().state, "ended");
    assert.equal(await cast.ended, "first");
  } finally {
    await cast?.stop();
    delete seam.stream;
  }
});

test("a refusing bridge fails the start with its reason", async () => {
  seam.stream = async () => replayStream(accessUnits(stream), { refuse: "liveview: cannot load libmdcclient.so" });
  try {
    await assert.rejects(startCast(opts(new Health(false))), /the goggles ended the cast: liveview: cannot load libmdcclient\.so/);
  } finally { delete seam.stream; }
});

test("a drone source that announces NV12 and then refuses fails the start", async () => {
  seam.stream = async () => replayStream(accessUnits(stream), { pixfmt: PIXFMT.NV12, refuse: "drone: no video channel" });
  try {
    await assert.rejects(startCast({ ...opts(new Health(false)), want: { format: "nv12" } }), /the goggles ended the cast: drone: no video channel/);
  } finally { delete seam.stream; }
});

test("no stream is opened when the launch fails", async () => {
  let opened = false;
  seam.stream = async () => { opened = true; return replayStream(accessUnits(stream)); };
  try {
    const link = { launch: async () => { throw new Error("no such entry"); }, readWhole: async () => null } as unknown as CastOptions["link"];
    const health = new Health(false);
    await assert.rejects(startCast({ ...opts(health), link }), /no such entry/);
    assert.equal(opened, false);
    assert.equal(health.snapshot().state, "ended");                  // not left "connecting"
    assert.match(health.snapshot().detail, /no such entry/);
  } finally { delete seam.stream; }
});

test("without a seam the stream goes on the launching link, to the instance it launched", async () => {
  const opened: string[] = [];
  const iface = () => replayStream(accessUnits(stream), { fps: 60 });
  const link = { launch: async () => ({ pid: 41 }), openStream: async (service: string, pid?: number) => { opened.push(`link ${service} ${pid}`); return iface(); } } as unknown as CastOptions["link"];
  const cast = await startCast({ ...opts(new Health(false)), link });
  await cast.stop();
  assert.deepEqual(opened, ["link screencast 41"]);
});

test("a link failure after the first frame is a failed cast, a stop is not", async () => {
  const iface = replayStream(accessUnits(stream), { fps: 60 });
  let broken = false;
  seam.stream = async () => ({ ...iface, recv: async () => { if (broken) throw new Error("LIBUSB_ERROR_NO_DEVICE"); return iface.recv(); } });
  try {
    const cast = await startCast(opts(new Health(false)));
    broken = true;
    assert.match(await cast.ended, /^link: LIBUSB_ERROR_NO_DEVICE/);
    assert.equal(cast.failed(), true);
    seam.stream = async () => replayStream(accessUnits(stream), { fps: 60 });
    const ok = await startCast(opts(new Health(false)));
    await ok.stop("stopped here");
    assert.equal(ok.failed(), false);
  } finally { delete seam.stream; }
});

test("a replay bound to one link leaves other links alone", async () => {
  const fake = { launch: async () => ({ pid: 1 }) } as unknown as CastOptions["link"];
  seam.link = fake;
  seam.stream = async () => replayStream(accessUnits(stream), { fps: 60 });
  try {
    const cast = await startCast({ ...opts(new Health(false)), link: fake });
    await cast.stop();
    // another link opens its own stream, which this fake lacks
    await assert.rejects(startCast(opts(new Health(false))));
  } finally { delete seam.stream; delete seam.link; }
});

test("a replay held up by a paused timer resumes at a key frame instead of queuing every missed frame", async () => {
  const iface = replayStream(accessUnits(stream), { fps: 60 });
  await iface.send(hello(1, { format: "h264" }));
  await iface.recv();                                  // INFO
  const until = performance.now() + 1500;
  while (performance.now() < until) { /* the timer cannot run: a background tab */ }
  await sleep(30);
  await iface.close();                                 // what is queued stays readable
  const frames: Uint8Array[] = [];
  for (;;) {
    const r = await iface.recv().catch(() => null);
    if (!r) break;
    if (String.fromCharCode(...r.subarray(4, 8)) === "FRAM") frames.push(r.subarray(20));
  }
  assert.ok(frames.length > 0 && frames.length < 10, `${frames.length} frames queued`);
  assert.equal(frames[0][4], 0x67, "resumes at a key frame");
});

test("a bridge that goes silent after the start fails the cast and closes the stream", async () => {
  const iface = replayStream(accessUnits(stream), { fps: 60 });
  let silent = false, closed = false;
  seam.stream = async () => ({
    ...iface,
    recv: async () => silent ? new Promise<Uint8Array>(() => {}) : iface.recv(),   // replaced: no DONE, the read never ends
    close: async () => { closed = true; await iface.close(); },
  });
  try {
    const cast = await startCast(opts(new Health(false)));
    silent = true;
    assert.match(await cast.ended, /sent nothing for 4 s/);
    assert.equal(cast.failed(), true);
    assert.equal(closed, true);
  } finally { delete seam.stream; }
});

test("a failed link write after the start fails the cast", async () => {
  const iface = replayStream(accessUnits(stream), { fps: 60 });
  let broken = false;
  seam.stream = async () => ({ ...iface, send: async (b: Uint8Array) => { if (broken) throw new Error("LIBUSB_ERROR_PIPE"); return iface.send(b); } });
  try {
    const cast = await startCast(opts(new Health(false)));
    broken = true;
    assert.match(await cast.ended, /^link: LIBUSB_ERROR_PIPE/);
    assert.equal(cast.failed(), true);
  } finally { delete seam.stream; }
});

test("the demo's liveview recording refuses the drone source instead of showing nothing", async () => {
  seam.stream = async () => replayStream(accessUnits(stream), { fps: 60 });
  try {
    await assert.rejects(startCast({ ...opts(new Health(false)), want: { format: "nv12" } }), /the drone source needs goggles/);
  } finally { delete seam.stream; }
});

test("a start given up before it began launches no bridge", async () => {
  const ctl = new AbortController();
  ctl.abort();
  let launched = false;
  const link = { launch: async () => { launched = true; return { pid: 1 }; } } as unknown as CastOptions["link"];
  await assert.rejects(startCast({ ...opts(new Health(false)), link, signal: ctl.signal }), /cancelled/);
  assert.equal(launched, false);
});

test("a start given up while waiting for the bridge ends at once and closes the stream", async () => {
  const iface = replayStream(accessUnits(stream));
  const ctl = new AbortController();
  let closed = false;
  seam.stream = async () => ({
    ...iface,
    recv: () => new Promise<Uint8Array>(() => {}),                 // a bridge that never answers
    close: async () => { closed = true; await iface.close(); },
  });
  try {
    const t0 = performance.now();
    setTimeout(() => ctl.abort(), 100);
    await assert.rejects(startCast({ ...opts(new Health(false)), signal: ctl.signal }), /cancelled/);
    assert.ok(performance.now() - t0 < 3000, `${performance.now() - t0} ms`);
    assert.equal(closed, true);
  } finally { delete seam.stream; }
});

test("a start given up while the launch is pending ends at once and opens no stream", async () => {
  const ctl = new AbortController();
  let opened = false, linkClosed = false;
  seam.stream = async () => { opened = true; return replayStream(accessUnits(stream)); };
  let reply!: (r: { pid: number }) => void;
  const link = {
    launch: () => new Promise((ok) => { reply = ok; }),
    close: async () => { linkClosed = true; },
  } as unknown as CastOptions["link"];
  try {
    const starting = startCast({ ...opts(new Health(false)), link, signal: ctl.signal });
    await sleep(20);
    const t0 = performance.now();
    ctl.abort();
    const outcome = await Promise.race([starting.then(() => "started", (e: Error) => e.message), sleep(500).then(() => "still waiting")]);
    assert.match(outcome, /cancelled/);
    assert.ok(performance.now() - t0 < 200, `${performance.now() - t0} ms`);
    reply({ pid: 1 });                                            // the launch answers after the cancel
    await sleep(50);
    assert.equal(opened, false);
    assert.equal(linkClosed, false, "the link stays open");
  } finally {
    reply?.({ pid: 1 });
    delete seam.stream;
  }
});

test("a start given up while the stream is opening ends at once, and closes the stream that arrives later", async () => {
  const ctl = new AbortController();
  const iface = replayStream(accessUnits(stream));
  let closed = false, resolveStream!: (s: unknown) => void;
  const link = {
    launch: async () => ({ pid: 41 }),
    openStream: () => new Promise((ok) => { resolveStream = ok; }),
  } as unknown as CastOptions["link"];
  try {
    const starting = startCast({ ...opts(new Health(false)), link, signal: ctl.signal });
    await sleep(20);
    const t0 = performance.now();
    ctl.abort();
    const outcome = await Promise.race([starting.then(() => "started", (e: Error) => e.message), sleep(500).then(() => "still waiting")]);
    assert.match(outcome, /cancelled/);
    assert.ok(performance.now() - t0 < 200, `${performance.now() - t0} ms`);
    resolveStream({ ...iface, close: async () => { closed = true; await iface.close(); } });
    await sleep(50);
    assert.equal(closed, true, "the stream that opened after the cancel is closed");
  } finally { delete seam.stream; }
});

test("a stream that opens just before the cancel is closed without waiting for its close", async () => {
  const ctl = new AbortController();
  const iface = replayStream(accessUnits(stream));
  let closed = false, resolveStream!: (s: unknown) => void;
  const link = {
    launch: async () => ({ pid: 41 }),
    openStream: () => new Promise((ok) => { resolveStream = ok; }),
  } as unknown as CastOptions["link"];
  const starting = startCast({ ...opts(new Health(false)), link, signal: ctl.signal });
  await sleep(20);
  // the stream wins the race, the cancel comes before the start looks again; its close never answers
  resolveStream({ ...iface, close: () => { closed = true; return new Promise<void>(() => {}); } });
  ctl.abort();
  const outcome = await Promise.race([starting.then(() => "started", (e: Error) => e.message), sleep(500).then(() => "still waiting")]);
  assert.match(outcome, /cancelled/);
  assert.equal(closed, true);
});

test("a network start given up while waiting for the bridge ends at once and closes the connection", async () => {
  const ctl = new AbortController();
  let closed = false;
  const pipe = { send: async () => {}, recv: () => new Promise<Uint8Array>(() => {}), close: async () => { closed = true; } };
  const t0 = performance.now();
  setTimeout(() => ctl.abort(), 100);
  await assert.rejects(startCast({ ...opts(new Health(false)), link: undefined, pipe, signal: ctl.signal }), /cancelled/);
  assert.ok(performance.now() - t0 < 3000, `${performance.now() - t0} ms`);
  assert.equal(closed, true);
});

test("a network start given up before it began writes nothing", async () => {
  const ctl = new AbortController();
  ctl.abort();
  let writes = 0, closed = false;
  const pipe = { send: async () => { writes++; }, recv: () => new Promise<Uint8Array>(() => {}), close: async () => { closed = true; } };
  const health = new Health(false);
  await assert.rejects(startCast({ ...opts(health), link: undefined, pipe, signal: ctl.signal }), /cancelled/);
  assert.equal(writes, 0);
  assert.equal(closed, true);
  assert.equal(health.snapshot().state, "ended");
});
