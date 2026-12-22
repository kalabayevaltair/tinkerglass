import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hostC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { fileURLToPath } from "node:url";

const { after, before, test } = hostC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("badge-");
const BIN = join(TMP, "badge");
before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-DTG_HOST", "-I", resolve(HERE, ".."),
    "-I", resolve(HERE, "../../../sdk"), "-o", BIN, resolve(HERE, "badge_driver.c")]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

const run = (lines: string[]) =>
  execFileSync(BIN, { input: lines.join("\n") + "\n" }).toString().trim().split("\n");

const stat = (pid: number, comm: string, state: string, start: number) =>
  `${pid} (${comm}) ${state} ${Array.from({ length: 18 }, (_, i) => i + 1).join(" ")} ${start} 0 0`;

const SIGNAL = "signal", ROUTER = "router", FAULT = "fault", CAST = "cast", PERSON = "person", DOT = "dot";
const GREY = 0, GREEN = 1, AMBER = 2, RED = 3, BLUE = 4;
// premultiplied fills, as the card holds them
const FILL = { [GREEN]: "ff3ec46d", [AMBER]: "ffffb020", [RED]: "ffe5484d", [BLUE]: "ff3b8cf6" } as Record<number, string>;
const GREY_FILL = "a00e1213";
const INK = "ff0a1012";

// the network's and Screen Cast's declarations (mods/*/mod.json home.pills), idle or with a status
const net = (status = "-") => `mod signal|person ${status}`;
const cast = (status = "-") => `mod cast ${status}`;
const JOINED = "pid=0|tone=green|pill=signal green - 4|pill=person grey -";

function slots(lines: string[]) {
  const f = run([...lines, "slots"]).at(-1)!.split(" ").slice(1).map((s) => s.split(":"));
  return { x: f.map((p) => +p[0]), glyph: f.map((p) => p[1]), tone: f.map((p) => +p[2]), count: f.map((p) => +p[3]) };
}
const px = (lines: string[], probes: [number, number][]) =>
  run([...lines, "render", ...probes.map(([x, y]) => `px ${x} ${y}`)]).slice(-probes.length);

test("idle mods: their declared pills, muted, right-aligned in Home order", () => {
  const s = slots([net(), cast()]);
  assert.deepEqual(s.glyph, [SIGNAL, PERSON, CAST]);
  assert.deepEqual(s.tone, [GREY, GREY, GREY]);
  assert.deepEqual(s.count, [-1, -1, -1]);
  assert.deepEqual(s.x, [76, 140, 204]);
  const [fill, edge, glyph] = px([net(), cast()], [[s.x[0] + 4, 20], [s.x[0] + 30, 0], [s.x[0] + 19, 29]]);
  assert.equal(fill, GREY_FILL);
  assert.notEqual(edge, GREY_FILL);
  assert.notEqual(glyph, GREY_FILL, "the dim zero-strength bars are visible");
  assert.deepEqual(run([net(), "shown 0 0"]).at(-1), "shown=1");
});

test("a live status sets each pill's glyph, tone, count and bars", () => {
  const s = slots([net(JOINED), cast()]);
  assert.deepEqual(s.tone, [GREEN, GREY, GREY]);
  const [fill, bar4] = px([net(JOINED), cast()], [[s.x[0] + 4, 20], [s.x[0] + 36, 28]]);
  assert.equal(fill, FILL[GREEN]);
  assert.equal(bar4, INK, "four bars");
  const weak = net("tone=amber|pill=signal amber - 2|pill=person grey -");
  assert.equal(slots([weak]).tone[0], AMBER);
  assert.notEqual(px([weak], [[slots([weak]).x[0] + 36, 28]])[0], INK, "two bars");
  assert.deepEqual(slots([net("pill=fault red -")]).glyph, [FAULT, PERSON]);
  assert.deepEqual(slots([net("pill=fault red -")]).tone, [RED, GREY], "a pill it does not write stays idle");
  assert.equal(slots([net("pill=bogus blue -")]).glyph[0], DOT, "an unknown glyph is a dot");
});

test("the hotspot has two antennas; its devices pill counts", () => {
  const ap = net("pill=router green -|pill=person green 2");
  const s = slots([ap]);
  assert.deepEqual(s.glyph, [ROUTER, PERSON]);
  assert.deepEqual(s.count, [-1, 2]);
  assert.deepEqual(px([ap], [[s.x[0] + 19, 16], [s.x[0] + 36, 16]]), [INK, INK]);
  assert.equal(s.x[1], 260 - (56 + 2 + 14), "a count widens the pill");
});

test("Screen Cast: blue while on, green with the count while watched", () => {
  assert.equal(slots([cast("pill=cast blue 0")]).tone[0], BLUE);
  const s = slots([net(JOINED), cast("pill=cast green 1")]);
  assert.deepEqual(s.tone, [GREEN, GREY, GREEN]);
  assert.deepEqual(s.count, [-1, -1, 1]);
  assert.equal(px([net(JOINED), cast("pill=cast green 1")], [[s.x[2] + 4, 20]])[0], FILL[GREEN]);
});

test("pills that do not fit are left out from the left", () => {
  const busy = "mod person|person pill=person green 12|pill=person green 12";
  const s = slots([busy, busy]);
  assert.deepEqual(s.x.map((x) => x >= 0), [false, false, true, true]);
  assert.equal(s.x[3], 260 - 86);
});

test("active shows only coloured pills; off shows none", () => {
  assert.deepEqual(slots(["show active", net(JOINED), cast()]).x, [204]);
  assert.deepEqual(slots(["show active", net(), cast()]).x, []);
  assert.deepEqual(slots(["show off", net(JOINED)]).x, []);
  const outside = px(["show active", net(JOINED)], Array.from({ length: 200 }, (_, x) => [x, 20] as [number, number]));
  assert.ok(outside.every((l) => l === "00000000"));
});

test("active: idle mods' grey pills take no slot from a coloured one", () => {
  const s = slots(["show active", net(), net(), cast("pill=cast green 1")]);
  assert.deepEqual([s.glyph, s.tone, s.x], [[CAST], [GREEN], [260 - 72]]);
  assert.equal(run(["show active", net(), net(), cast("pill=cast green 1"), "shown 0 0"]).at(-1), "shown=1");
  assert.equal(slots(["show all", net(), net(), cast("pill=cast green 1")]).glyph.length, 4, "all keeps the grey ones, up to the limit");
});

test("shown when there is a pill to show, no app lease and the UI not busy", () => {
  const r = run([net(), "shown 0 0", "show active", "shown 0 0", net(JOINED), "shown 0 0", "shown 1 0", "shown 0 1", "show off", "shown 0 0", "show bogus", "shown 0 0"]);
  assert.deepEqual(r.filter((l) => l.startsWith("shown")), ["shown=1", "shown=0", "shown=1", "shown=0", "shown=0", "shown=0", "shown=1"]);
});

test("a status counts while its writer lives: pid and start time, not a zombie or a reused pid", () => {
  const alive = (status: string, st: string) => run([`alive ${status}\t${st}`]).at(-1);
  assert.equal(alive("tone=green", "absent"), "alive=1", "no pid: always");
  assert.equal(alive("pid=77|start=900", stat(77, "network", "S", 900)), "alive=1");
  assert.equal(alive("pid=77|start=900", stat(77, "network", "S", 901)), "alive=0", "a reused pid");
  assert.equal(alive("pid=77|start=900", stat(77, "network", "Z", 900)), "alive=0", "a zombie");
  assert.equal(alive("pid=77", stat(77, "network", "S", 5)), "alive=1", "no start: the pid alone");
  assert.equal(alive("pid=77", "absent"), "alive=0", "gone");
});

// tg_status_self and the liveness check read /proc, which only Linux has
test("tg_status_self pins the writer: alive as written, not with another start time", { skip: process.platform !== "linux" && "needs Linux /proc" }, () => {
  const [, len, pid, alive, later] = run(["self"]).at(-1)!.match(/^self=(\d):(\d+):(\d):(\d)$/)!;
  assert.equal(len, "1", "returns the length like snprintf");
  assert.ok(+pid > 1);
  assert.equal(alive, "1");
  assert.equal(later, "0", "start= was written and checked");
});

test("a pill declaration can omit the Home glyph; every declaring mod is read, in Home order", () => {
  const mod = (id: string, order: number) => `mod\t${id}\t${id};home\t${id}\t${order}\t\t${id}.status\tLabel\t\t;pills\t${id}\twifi`;
  const schema = ["aa", "bb", "cc", "dd", "ee"].map((id, i) => mod(id, 5 - i)).join(";");
  assert.deepEqual(run([`schema ${schema}`]),
    ["ee:ee.status:wifi", "dd:dd.status:wifi", "cc:cc.status:wifi", "bb:bb.status:wifi", "aa:aa.status:wifi"]);
});

test("show active finds a coloured pill behind four idle mods", () => {
  const mod = (id: string, order: number) => `mod\t${id}\t${id};home\t${id}\t${order}\t\t${id}.status\tLabel\t\t;pills\t${id}\twifi`;
  const schema = ["aa", "bb", "cc", "dd", "ee"].map((id, i) => mod(id, i + 1)).join(";");
  writeFileSync(join(TMP, "ee.status"), "pill=cast green -\n");
  const s = slots(["show active", `declared ${TMP} ${schema}`]);
  assert.deepEqual([s.glyph, s.tone], [[CAST], [GREEN]]);
});

test("only changes to drawn pills dirty the badge", () => {
  const visible = "mod display pill=display blue - 1", idle = "mod wifi -";
  const changed = run(["show active", visible, "sync", idle, "mod display pill=display blue - 4", "sync",
    "show off", visible, "sync", "mod router pill=router green 2", "sync"]);
  assert.deepEqual(changed.filter((s) => s.startsWith("changed")), ["changed=1", "changed=0", "changed=1", "changed=0"]);
});

test("a partial status does not invent a count or treat an invalid pid as a live writer", () => {
  assert.deepEqual(slots([net("pill=signal")]).count, [-1, -1]);
  assert.deepEqual(slots([net("pill=signal green 999999999999")]).count, [999, -1]);
  assert.deepEqual(run(["alive pid=oops\tabsent"]), ["alive=0"]);
});

test("unchanged status files reuse the parsed snapshot", () => {
  const path = join(TMP, "status");
  writeFileSync(path, "value=Idle\n");
  assert.deepEqual(run([`load ${path}`, `load ${path}`]), ["load=1:Idle", "load=0:Idle"]);
});

test("a FIFO where the status file goes is not read: no reader blocks on it", () => {
  const path = join(TMP, "fifo");
  execFileSync("mkfifo", [path]);
  assert.deepEqual(run([`load ${path}`]), ["load=-1:"]);
});
