// What `tg screencast` does with its output when the session ends: nothing is left unwritten,
// and a sink that broke is reported.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { finished } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeSink, type ScreencastOpts } from "../src/screencast.ts";
import { PIXFMT, type Info } from "../../../mods/screencast/web/wire.ts";

const info = { w: 1920, h: 1080, fps: 30, pixfmt: PIXFMT.H264 } as Info;

test("closing a file sink waits until everything is on disk", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "tg-sink-")), "out.h264");
  const o: ScreencastOpts = { want: { format: "h264" }, sink: "file", file, log: () => {} };
  const sink = makeSink(o, info, () => assert.fail("no failure expected"), () => {});
  const chunk = Buffer.alloc(1 << 20, 7);
  for (let i = 0; i < 8; i++) sink.stream.write(chunk);
  await sink.close();
  assert.equal(readFileSync(file).length, 8 << 20);
});

test("a file that cannot be created is a failure", async () => {
  const fails: string[] = [];
  const o: ScreencastOpts = { want: { format: "h264" }, sink: "file", file: "/nonexistent-dir/out.h264", log: () => {} };
  const sink = makeSink(o, info, (w) => fails.push(w), () => {});
  await sink.close();
  assert.equal(fails.length, 1);
  assert.match(fails[0], /nonexistent-dir/);
});

test("a missing ffplay is a failure, not a normal stop", async () => {
  const fails: string[] = [], stops: string[] = [];
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const sink = makeSink({ want: { format: "h264" }, sink: "ffplay", log: () => {} }, info, (w) => fails.push(w), (w) => stops.push(w));
    await sink.close();
  } finally { process.env.PATH = path; }
  assert.equal(fails.length, 1);
  assert.match(fails[0], /ffplay/);
  assert.deepEqual(stops, []);
});

/** The fake players are shell scripts found through a `:`-separated PATH: POSIX only. */
const posix = { skip: process.platform === "win32" };

/** An `ffplay` on PATH that runs `body` (sh) instead of the player. */
function fakePlayer(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tg-ffplay-"));
  writeFileSync(join(dir, "ffplay"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return dir;
}

async function withPlayer(body: string, run: (sink: ReturnType<typeof makeSink>, fails: string[], stops: string[]) => Promise<void>) {
  const fails: string[] = [], stops: string[] = [];
  const path = process.env.PATH;
  process.env.PATH = `${fakePlayer(body)}:${path}`;
  try {
    await run(makeSink({ want: { format: "h264" }, sink: "ffplay", log: () => {} }, info, (w) => fails.push(w), (w) => stops.push(w)), fails, stops);
  } finally { process.env.PATH = path; }
}

test("a player that fails (no display) is a failure", posix, async () => {
  await withPlayer("exit 1", async (sink, fails, stops) => {
    await new Promise((ok) => setTimeout(ok, 300));
    await sink.close();
    assert.deepEqual(stops, []);
    assert.equal(fails.length, 1);
    assert.match(fails[0], /exited with 1/);
  });
});

test("a player closed by the user is a normal stop", posix, async () => {
  await withPlayer("exit 0", async (sink, fails, stops) => {
    // the player has to be gone before the sink closes; a loaded machine takes longer than a fixed wait
    for (let i = 0; i < 100 && !stops.length && !fails.length; i++) await new Promise((ok) => setTimeout(ok, 50));
    await sink.close();
    assert.deepEqual(fails, []);
    assert.deepEqual(stops, ["ffplay closed"]);
  });
});

test("closing the player sink lets it read everything before it ends", posix, async () => {
  const out = join(mkdtempSync(join(tmpdir(), "tg-sink-")), "played");
  await withPlayer(`sleep 0.3; cat > ${out}`, async (sink, fails, stops) => {
    const chunk = Buffer.alloc(1 << 20, 3);
    for (let i = 0; i < 4; i++) sink.stream.write(chunk);
    await sink.close();
    assert.deepEqual(fails, []);
    assert.deepEqual(stops, []);
  });
  assert.equal(readFileSync(out).length, 4 << 20);
});

test("a player that fails while it plays what was left is a failure", posix, async () => {
  await withPlayer("cat > /dev/null; exit 1", async (sink, fails, stops) => {
    sink.stream.write(Buffer.alloc(1 << 16, 1));
    await sink.close();
    assert.deepEqual(stops, []);
    assert.equal(fails.length, 1);
    assert.match(fails[0], /exited with 1/);
  });
});

test("a recording not written out in time is a failure, not a clean end", posix, async () => {
  // a FIFO nobody reads: the file's open, and so its flush, cannot finish
  const fifo = join(mkdtempSync(join(tmpdir(), "tg-sink-")), "out.h264");
  execFileSync("mkfifo", [fifo]);
  const fails: string[] = [];
  const sink = makeSink({ want: { format: "h264" }, sink: "file", file: fifo, log: () => {} }, info, (w) => fails.push(w), () => {});
  sink.stream.write(Buffer.alloc(16, 1));
  await sink.close();
  assert.equal(fails.length, 1);
  assert.match(fails[0], /not written out/);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);   // lets the pending open finish
  await finished(sink.stream).catch(() => {});
  closeSync(reader);
});
