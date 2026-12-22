// The settings app on the host: tg_ui renders frames to files and reads keys
// from $TG_UI_KEYS; device paths live under a temporary $TG_ROOT.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { fileURLToPath } from "node:url";
import { menuText, settingsText } from "../../../../host/core/src/plan.ts";
import { validateManifest, type Manifest } from "../../../../host/core/src/mod/manifest.ts";
import { device } from "../../../../host/core/src/contract.ts";
import type { BundleMod } from "../../../../host/core/src/bundle.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("settings-");
const BIN = join(TMP, "tinkerglass_settings");

before(() => {
  const common = [
    "-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Wno-unused-parameter", "-Wno-format-truncation", "-std=gnu11",
    "-I", join(REPO, "device/sdk"), "-I", join(REPO, "device/runtime/common"), "-I", join(REPO, "device/lib/ui"),
  ];
  for (const [bin, src] of [[BIN, "settings.c"], [join(TMP, "refresh"), "test/refresh_driver.c"], [join(TMP, "render"), "test/render_driver.c"]]) {
    execFileSync("cc", [...common, "-o", bin, join(REPO, "device/core/settings", src), join(REPO, "device/lib/ui/ui.c"),
      join(REPO, "device/lib/ui/draw.c"), join(REPO, "device/runtime/common/tgc.c"), "-lm", "-lpthread"], { stdio: "inherit" });
  }
});
after(() => rmSync(TMP, { recursive: true, force: true }));

const realBackground = validateManifest(JSON.parse(readFileSync(join(REPO, "mods/background/mod.json"), "utf8")));
// a mod with a normal setting (needs a reload) and a live one: background 3.x's two choices
const background = validateManifest({
  schema: 2, id: "background", name: "Background", version: "3", summary: "s", build: { preload: { src: ["b.c"] } },
  config: {
    picture: { type: "enum", label: "Background", default: "tinkerglass", options: ["tinkerglass", "Aurora", "Stars", "Contours", "My picture", "DJI picture"] },
    screensaver: { type: "enum", label: "Screensaver", default: "DJI pictures", options: ["DJI pictures", "Background", "My picture"], live: true },
  },
});
// a mod whose setting is live (it notices changes itself)
const tones = validateManifest({
  schema: 2, id: "tones", name: "Tones", version: "1", summary: "s", build: { preload: { src: ["t.c"] } },
  config: { tone: { type: "enum", label: "Tone", default: "Soft", options: ["Soft", "Bright", "Off"], live: true } },
});
const level = validateManifest({
  schema: 2, id: "level", name: "Level", version: "1", summary: "s", build: { preload: { src: ["l.c"] } },
  config: { volume: { type: "int", label: "Volume", default: 100, min: 10, max: 200, step: 10, unit: "%", live: true } },
});
const bundle = (...ms: Manifest[]) => ms.map((manifest) => ({ manifest, files: [] }) as BundleMod);

function root(conf?: string, mods = bundle(background)) {
  const r = mkdtempSync(join(TMP, "root-"));
  const ver = join(r, "vendor/tinkerglass/v1");
  mkdirSync(ver, { recursive: true });
  symlinkSync("v1", join(r, "vendor/tinkerglass/current"));
  writeFileSync(join(ver, "settings"), settingsText(mods));
  for (const d of ["config", "run/display", "log"]) mkdirSync(join(r, "data/tinkerglass", d), { recursive: true });
  if (conf) writeFileSync(join(r, "data/tinkerglass/config/background.conf"), conf);
  return r;
}

const remember = (r: string) => join(r, "data/tinkerglass/run/settings.remember");
function run(r: string, keys: string, dump?: string, keepFocus = false, text?: string) {
  if (!keepFocus) rmSync(remember(r), { force: true });
  const p = spawnSync(BIN, [], {
    env: { ...process.env, TG_ROOT: r, TG_UI_KEYS: keys, TG_UI_FONTS: join(REPO, "device/lib/ui/font"),
      ...(dump ? { TG_UI_DUMP: dump } : {}), ...(text ? { TG_UI_TEXT: text } : {}) },
    encoding: "utf8", timeout: 20000,
  });
  assert.equal(p.status, 0, p.stderr);
}

const conf = (r: string, id = "background") => readFileSync(join(r, `data/tinkerglass/config/${id}.conf`), "utf8");
const reload = (r: string) => existsSync(join(r, "data/tinkerglass/run/reload.req"));
// The console opens on the rail at Home; Down picks a category, OK enters it.
const RAIL = "DOWN,OK";             // Home -> Mods
const SYSTEM = "DOWN,DOWN,DOWN,OK"; // Home -> System

test("the goggles' 5 GHz switch reads legacy off before saving the next press", () => {
  const network = validateManifest({ ...background, id: "network", config: {
    hotspot_5g: {type: "bool", label: "5 GHz hotspot", default: true, live: true},
    channel_5g: {type: "enum", label: "Channel", default: "36", options: ["36", "48"], live: true},
  } });
  const r = root(undefined, bundle(network));
  writeFileSync(join(r, "data/tinkerglass/config/network.conf"), "channel_5g=off\n");
  run(r, `${RAIL},OK,RIGHT,BACK,BACK`);
  assert.equal(conf(r, "network"), "channel_5g=off\nhotspot_5g=1\n");
  writeFileSync(join(r, "data/tinkerglass/config/network.conf"), "channel_5g=off\n");
  run(r, `${RAIL},OK,DOWN,RIGHT,BACK,BACK`);
  assert.match(conf(r, "network"), /^channel_5g=48$/m);
  assert.match(conf(r, "network"), /^hotspot_5g=0$/m, "editing the channel does not turn 5 GHz on");
});

test("schema lines come from mod.json config (strings too: read-only on the goggles)", () => {
  const named = validateManifest({
    schema: 2, id: "named", name: "Named", version: "1", summary: "s", build: { preload: { src: ["n.c"] } },
    config: { name: { type: "string", label: "Your name", default: "goggles" } },
  });
  assert.equal(settingsText(bundle(named)), "tinkerglass-settings\t1\nmod\tnamed\tNamed\nstring\tnamed\tname\tgoggles\tYour name\n");
  assert.equal(settingsText([{ manifest: realBackground, files: [] } as BundleMod]),
    "tinkerglass-settings\t1\nmod\tbackground\tBackground\n" +
    "enum\tbackground\tpicture\ttinkerglass\tBackground\ttinkerglass|Aurora|Stars|Contours|My picture|DJI picture\n" +
    "live\tbackground\tpicture\n");
  assert.equal(settingsText([{ manifest: background, files: [] } as BundleMod]),
    "tinkerglass-settings\t1\nmod\tbackground\tBackground\n" +
    "enum\tbackground\tpicture\ttinkerglass\tBackground\ttinkerglass|Aurora|Stars|Contours|My picture|DJI picture\n" +
    "enum\tbackground\tscreensaver\tDJI pictures\tScreensaver\tDJI pictures|Background|My picture\n" +
    "live\tbackground\tscreensaver\n");
});

test("the Mods list shows each mod's current values, not how many settings it has", () => {
  const rows = of(last(root(), RAIL), K.SUBMENU);
  assert.deepEqual(rows.map((i) => [i.label, i.value]), [["Background", ""]]);
  assert.match(rows[0].detail, /^Background /);
});

test("Left/Right stage choices, Back applies in one press, other lines kept, reload requested", () => {
  const r = root("enabled=1\nlegacy=x\n");
  const dir = mkdtempSync(join(TMP, "frames-"));
  // Background: picture=Aurora, screensaver=Background, Back applies and leaves
  run(r, `${RAIL},OK,RIGHT,DOWN,RIGHT,BACK,BACK`, join(dir, "f-%02d.ppm"));
  assert.equal(conf(r), "enabled=1\nlegacy=x\nscreensaver=Background\npicture=Aurora\n", "the live one at once, the other on Back");
  assert.ok(reload(r));
  assert.ok(readdirSync(dir).length >= 6, "a frame per screen");
});

// accent pixels (tg_ui's C_ACCENT) at the right end of the pane's title line, where the note chip sits
function notePixels(ppm: string) {
  const b = readFileSync(ppm);
  const off = b.length - 1920 * 1080 * 3;
  let n = 0;
  for (let y = 136; y < 206; y++)
    for (let x = 1300; x < 1554; x++) {
      const i = off + (y * 1920 + x) * 3;
      if (b[i] === 0x5f && b[i + 1] === 0xd4 && b[i + 2] === 0xc4) n++;
    }
  return n;
}

test("Apply shows Applied on the title line until the next key", () => {
  const r = root();
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(r, `${RAIL},OK,RIGHT,DOWN,DOWN,OK,BACK,BACK`, join(dir, "f-%02d.ppm"));
  assert.equal(conf(r), "picture=Aurora\n");
  assert.equal(notePixels(join(dir, "f-07.ppm")), 0, "nothing before Apply");
  assert.ok(notePixels(join(dir, "f-08.ppm")) > 1000, "the note after Apply");
  assert.equal(notePixels(join(dir, "f-09.ppm")), 0, "gone at the next key");
});

// a frame's pixel at x, y as [r, g, b]
function pixels(ppm: string) {
  const b = readFileSync(ppm);
  const off = b.length - 1920 * 1080 * 3;
  return (x: number, y: number) => [...b.subarray(off + (y * 1920 + x) * 3, off + (y * 1920 + x) * 3 + 3)];
}

const PALETTE_MAGIC = 0x5447504c;
const PALETTE_VERSION = 1;
const PALETTE_ORIGINAL = [
  0xff050a0b, 0x30ffffff, 0xffe8f1f1, 0xffa3b5b7,
  0xff5fd4c4, 0xff062320, 0xff5ab4f0, 0xff3a4b4e,
  0xff0b1315, 0xff1e3f3d, 0xff091113, 0xff101d20,
  0xff122226, 0xff1a2f33, 0xff1c2d30, 0xff123a35,
];
const PALETTE_EMBER = [
  0xff0a0605, 0x30ffe5d0, 0xfff8eee8, 0xffc6a89c,
  0xffff8a4c, 0xff280e02, 0xffffc15e, 0xff4d332a,
  0xff140b09, 0xff47241a, 0xff100807, 0xff1d100d,
  0xff22130f, 0xff311b15, 0xff2b1813, 0xff401e11,
];

/* tg_style, in order: flags, square, bevel_light, bevel_dark, title_from, title_to, title_text,
 * field, field_edge, check, thumb, modal. A style makes the file a version 2 one. */
const STYLE_FIELDS = 12;
function writePalette(r: string, colors: number[], style?: number[]) {
  const dir = join(r, "data/tinkerglass/run/ui");
  mkdirSync(dir, { recursive: true });
  const words = [...colors, ...(style ?? [])];
  const buf = Buffer.alloc(8 + words.length * 4);
  buf.writeUInt32LE(PALETTE_MAGIC, 0);
  buf.writeUInt32LE(style ? 2 : PALETTE_VERSION, 4);
  words.forEach((c, i) => buf.writeUInt32LE(c >>> 0, 8 + i * 4));
  const tmp = join(dir, `palette.tmp.${process.pid}`);
  writeFileSync(tmp, buf);
  renameSync(tmp, join(dir, "palette"));
}

test("dynamic run/ui/palette recolors the console; removing or breaking it keeps original colors", () => {
  const stockDir = mkdtempSync(join(TMP, "pal-stock-"));
  run(root(), "DOWN", join(stockDir, "f-%02d.ppm"));
  const stockFrame = readFileSync(lastFrame(stockDir, "f-"));
  assert.deepEqual(pixels(lastFrame(stockDir, "f-"))(1500, 800), [0x0b, 0x13, 0x15]);

  const origDir = mkdtempSync(join(TMP, "pal-orig-"));
  const rOrig = root();
  writePalette(rOrig, PALETTE_ORIGINAL);
  run(rOrig, "DOWN", join(origDir, "f-%02d.ppm"));
  assert.ok(readFileSync(lastFrame(origDir, "f-")).equals(stockFrame), "ORIGINAL palette matches stock frame");

  const emberDir = mkdtempSync(join(TMP, "pal-ember-"));
  const rEmber = root();
  writePalette(rEmber, PALETTE_EMBER);
  run(rEmber, "DOWN", join(emberDir, "f-%02d.ppm"));
  assert.deepEqual(pixels(lastFrame(emberDir, "f-"))(1500, 800), [0x14, 0x0b, 0x09]);
  assert.ok(count(lastFrame(emberDir, "f-"), 365, 170, 665, 320, [0xff, 0x8a, 0x4c]) > 5000,
    "selected rail tile uses the palette accent");

  const badDir = mkdtempSync(join(TMP, "pal-bad-"));
  const rBad = root();
  mkdirSync(join(rBad, "data/tinkerglass/run/ui"), { recursive: true });
  writeFileSync(join(rBad, "data/tinkerglass/run/ui/palette"), "not-a-palette");
  run(rBad, "DOWN", join(badDir, "f-%02d.ppm"));
  assert.deepEqual(pixels(lastFrame(badDir, "f-"))(1500, 800), [0x0b, 0x13, 0x15], "malformed palette file falls back to stock");
});

test("an open console follows dynamic run/ui/palette updates and restores original when removed", async () => {
  const r = root();
  const palPath = join(r, "data/tinkerglass/run/ui/palette");
  const dir = mkdtempSync(join(TMP, "pal-live-"));
  const p = spawn(join(TMP, "render"), [], {
    env: { ...process.env, TG_ROOT: r, TG_UI_FONTS: join(REPO, "device/lib/ui/font"), TG_UI_DUMP: join(dir, "f-%02d.ppm") },
  });
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  async function step(cmd: string) {
    p.stdin.write(`${cmd}\n`);
    assert.equal((await lines.next()).done, false);
    return lastFrame(dir, "f-");
  }
  try {
    const stock = readFileSync(await step("down"));
    writePalette(r, PALETTE_EMBER);
    const ember = await step("poll");
    assert.deepEqual(pixels(ember)(1500, 800), [0x14, 0x0b, 0x09]);
    assert.equal(await step("poll"), ember, "unchanged palette does not redraw");
    const custom = [...PALETTE_EMBER];
    custom[8] = 0xff654321;
    writePalette(r, custom);
    const edited = await step("poll");
    assert.notEqual(edited, ember);
    assert.deepEqual(pixels(edited)(1500, 800), [0x65, 0x43, 0x21]);
    unlinkSync(palPath);
    assert.ok(readFileSync(await step("poll")).equals(stock), "removing run/ui/palette restores the stock frame");
    writePalette(r, custom);
    await step("poll");
    writeFileSync(palPath, "bad");
    assert.deepEqual(pixels(await step("poll"))(1500, 800), [0x65, 0x43, 0x21],
      "invalid palette file preserves the last valid palette");
  } finally {
    const exited = new Promise((done) => p.once("exit", done));
    p.stdin.end();
    if (p.exitCode === null && p.signalCode === null) await exited;
  }
});

test("the note goes when its time is up, without a key; page, selection and value stay", () => {
  const r = root();
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(r, `${RAIL},OK,RIGHT,DOWN,DOWN,OK,TIMEOUT,BACK,BACK`, join(dir, "f-%02d.ppm"));
  assert.equal(conf(r), "picture=Aurora\n");
  assert.ok(notePixels(join(dir, "f-08.ppm")) > 1000, "the note after Apply");
  assert.equal(notePixels(join(dir, "f-09.ppm")), 0, "gone after the timeout");
  const before = readFileSync(join(dir, "f-08.ppm")), after = readFileSync(join(dir, "f-09.ppm"));
  const off = before.length - 1920 * 1080 * 3, row = 1920 * 3;
  assert.ok(before.subarray(off + 230 * row).equals(after.subarray(off + 230 * row)), "the same page below the title line");
});

test("an Apply that cannot be saved shows Not applied in red", () => {
  const r = root();
  // a directory where the file goes: the write fails, even for root (the container tests)
  mkdirSync(join(r, "data/tinkerglass/config/background.conf"));
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(r, `${RAIL},OK,RIGHT,DOWN,DOWN,OK,BACK,BACK`, join(dir, "f-%02d.ppm"));
  assert.equal(notePixels(join(dir, "f-08.ppm")), 0, "not the accent");
  const px = pixels(join(dir, "f-08.ppm"));
  let red = 0;
  for (let y = 136; y < 206; y++) for (let x = 1300; x < 1554; x++) if (px(x, y).join() === "229,83,75") red++;
  assert.ok(red > 1000, "a red pill");
});

test("a long title ends before the note and inside the pane", () => {
  const long = validateManifest({ ...background, name: "M".repeat(60) });
  const r = root(undefined, bundle(long));
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(r, `${RAIL},OK,RIGHT,DOWN,DOWN,OK,TIMEOUT,BACK,BACK`, join(dir, "f-%02d.ppm"));
  const bright = ([red, green, blue]: number[]) => red >= 0xc0 && green >= 0xc0 && blue >= 0xc0;
  const noted = pixels(join(dir, "f-08.ppm"));
  let pill = 1554;
  for (let x = 900; x < 1554; x++) if (noted(x, 168).join() === "95,212,196") { pill = x; break; }
  assert.ok(pill < 1500, "the note is there");
  for (let y = 128; y < 206; y++)
    for (let x = pill - 20; x < pill; x++) assert.ok(!bright(noted(x, y)), `title at ${x},${y}, the note starts at ${pill}`);
  const plain = pixels(join(dir, "f-09.ppm"));
  for (let y = 128; y < 206; y++)
    for (let x = 1554; x < 1920; x++) assert.ok(!bright(plain(x, y)), `title at ${x},${y}, past the pane`);
});

test("leaving without a change writes nothing and requests no reload", () => {
  const r = root();
  run(r, `${RAIL},OK,BACK,BACK`);
  assert.ok(!existsSync(join(r, "data/tinkerglass/config/background.conf")));
  assert.ok(!reload(r));
});

const many = validateManifest({
  schema: 2, id: "many", name: "Many", version: "1", summary: "s", build: { preload: { src: ["m.c"] } },
  config: { pick: { type: "enum", label: "Pick", default: "one", options: ["one", "two", "three", "four", "five", "six", "seven", "eight"], live: true } },
});

test("a long choice list wraps at its ends and Back cancels", () => {
  const r = root(undefined, bundle(many));
  run(r, `${RAIL},OK,OK,UP,OK,BACK,BACK`);
  assert.equal(conf(r, "many"), "pick=eight\n", "Up at the first option wraps to the last");
  const r2 = root(undefined, bundle(many));
  run(r2, `${RAIL},OK,OK,BACK,BACK,BACK`);
  assert.ok(!existsSync(join(r2, "data/tinkerglass/config/many.conf")), "Back leaves it unsaved");
  const r3 = root(undefined, bundle(many));
  run(r3, `${RAIL},OK,OK,${Array(8).fill("DOWN").join(",")},DOWN,OK,EXIT`);
  assert.equal(conf(r3, "many"), "pick=two\n", "Down past the last option wraps to the first");
  const ten = validateManifest({
    ...many,
    config: { pick: { type: "enum", label: "Pick", default: "o1", options: ["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8", "o9", "o10"], live: true } },
  });
  const r4 = root(undefined, bundle(ten));
  run(r4, `${RAIL},OK,OK,UP,OK,EXIT`);
  assert.equal(conf(r4, "many"), "pick=o10\n", "wrapping past the 8-row window reaches the last option");
  const r5 = root(undefined, bundle(ten));
  run(r5, `${RAIL},OK,OK,UP,DOWN,DOWN,OK,EXIT`);
  assert.equal(conf(r5, "many"), "pick=o2\n", "Down from the wrapped bottom returns to the top");
});

test("the popup goes to core.display, which also answers screenshots", () => {
  const r = root();
  writeFileSync(join(r, "data/tinkerglass/run/display/screencap.req"), "4\n");
  run(r, `${RAIL},OK,BACK,BACK,EXIT`);
  assert.ok(existsSync(join(r, "data/tinkerglass/run/display/screencap.req")), "left for core.display");
  const pop = join(r, "data/tinkerglass/run/display/popup");
  assert.ok(!existsSync(pop), "removed when the app closed");
});

test("a live setting is marked in the schema and saved without a reload", () => {
  assert.equal(settingsText(bundle(tones)),
    "tinkerglass-settings\t1\nmod\ttones\tTones\nenum\ttones\ttone\tSoft\tTone\tSoft|Bright|Off\nlive\ttones\ttone\n");
  const r = root(undefined, bundle(background, tones));
  // Background is first in the list; Down reaches Tones, Right steps the tone twice
  run(r, `${RAIL},DOWN,OK,RIGHT,RIGHT,BACK,BACK`);
  assert.equal(conf(r, "tones"), "tone=Off\n");
  assert.ok(!reload(r), "the mod applies it by itself");
});

test("changing only a live setting needs no reload", () => {
  const r = root();
  run(r, `${RAIL},OK,DOWN,RIGHT,BACK,BACK`);
  assert.equal(conf(r), "screensaver=Background\n");
  assert.ok(!reload(r));
});

test("a live and a normal change together still reload on leaving", () => {
  const r = root(undefined, bundle(background, tones));
  run(r, `${RAIL},OK,RIGHT,BACK,DOWN,OK,RIGHT,BACK,BACK`);
  assert.equal(conf(r, "tones"), "tone=Bright\n");
  assert.equal(conf(r), "picture=Aurora\n");
  assert.ok(reload(r));
});

test("a number is a slider: unit in the schema, left/right change it in place, stops at the ends", () => {
  assert.equal(settingsText(bundle(level)),
    "tinkerglass-settings\t1\nmod\tlevel\tLevel\nint\tlevel\tvolume\t100\tVolume\t10|200|10|%\nlive\tlevel\tvolume\n");
  const r = root(undefined, bundle(level));
  run(r, `${RAIL},OK,RIGHT,RIGHT,RIGHT,BACK,BACK`);
  assert.equal(conf(r, "level"), "volume=130\n");
  const r2 = root(undefined, bundle(level));
  run(r2, `${RAIL},OK,${Array(30).fill("LEFT").join(",")},BACK,BACK`);
  assert.equal(conf(r2, "level"), "volume=10\n");
  assert.ok(!reload(r2));
});

test("Back applies an unsaved change in one press", () => {
  const r = root();
  run(r, `${RAIL},OK,RIGHT,BACK,BACK`);
  assert.equal(conf(r), "picture=Aurora\n");
  assert.ok(reload(r));
});

const duo = validateManifest({
  schema: 2, id: "duo", name: "Duo", version: "1", summary: "s", build: { preload: { src: ["d.c"] } },
  config: { side: { type: "enum", label: "Side", default: "Left", options: ["Left", "Right"], live: true } },
});

test("two options are a choice: left/right steps it, OK also steps forward", () => {
  const r = root(undefined, bundle(duo));
  run(r, `${RAIL},OK,RIGHT,BACK,BACK`);
  assert.equal(conf(r, "duo"), "side=Right\n");
  const r2 = root(undefined, bundle(duo));
  run(r2, `${RAIL},OK,OK,BACK,BACK`);
  assert.equal(conf(r2, "duo"), "side=Right\n");
});

test("a setting shows only while its when holds, as edited on the page; the focus stays on its row", () => {
  const network = validateManifest(JSON.parse(readFileSync(join(REPO, "mods/network/mod.json"), "utf8")));
  const text = settingsText(bundle(network));
  assert.match(text, /^int\tnetwork\tchannel\t.*\nlive\tnetwork\tchannel\nwhen\tnetwork\tchannel\tmode\thotspot\nwhen\tnetwork\tchannel\thotspot_5g\t0\n/m);
  assert.match(text, /^when\tnetwork\tssid\tmode\tjoin$/m);
  // the rows that take keys: the status card and the strings set in the web app are around them
  const rows = (keys: string) => last(root(undefined, bundle(network)), keys).items
    .filter((i) => i.kind !== K.HERO && i.kind !== K.HEADER && i.kind !== K.ROW).map((i) => (i.sel ? "*" : "") + i.label);
  assert.match(of(last(root(undefined, bundle(network)), RAIL), K.SUBMENU)[0].detail, /^Mode hotspot  ·  5 GHz hotspot on$/);
  // a stored value that is no longer an option (the hotspot was stored as ap) reads as the default
  const old = root(undefined, bundle(network));
  writeFileSync(join(old, "data/tinkerglass/config/network.conf"), "mode=ap\n");
  assert.match(of(last(old, RAIL), K.SUBMENU)[0].detail, /^Mode hotspot  ·  5 GHz hotspot on$/);
  assert.deepEqual(rows(`${RAIL},OK`), ["*Mode", "5 GHz hotspot", "5 GHz channel"]);
  assert.deepEqual(rows(`${RAIL},OK,DOWN,RIGHT`), ["Mode", "*5 GHz hotspot", "2.4 GHz channel"]);
  assert.deepEqual(rows(`${RAIL},OK,DOWN,RIGHT,UP,RIGHT`), ["*Mode", "Join band"]);
  assert.deepEqual(rows(`${RAIL},OK,DOWN,RIGHT,UP,RIGHT,LEFT`), ["*Mode", "5 GHz hotspot", "2.4 GHz channel"]);
  assert.deepEqual(rows(`${RAIL},OK,DOWN,RIGHT,DOWN,RIGHT,UP,RIGHT`), ["Mode", "*5 GHz hotspot", "5 GHz channel"],
    "the channel row's edit stays, the 5 GHz one comes back");
  const r = root(undefined, bundle(network));
  run(r, `${RAIL},OK,DOWN,RIGHT,DOWN,RIGHT,UP,UP,RIGHT,DOWN,RIGHT,BACK,BACK`);
  assert.equal(conf(r, "network"), "hotspot_5g=0\nchannel=7\nmode=join\nband=5low\n");
});

test("System: groups actions and shows a distinct icon for each", () => {
  const r = root();
  const items = last(r, SYSTEM).items;
  assert.deepEqual(items.map((i) => i.label),
    ["Reboot", "Power off", "TINKERGLASS", "Stop until reboot", "Turn off permanently"]);
  const actionIcons = items.filter((i) => i.icon);
  assert.equal(actionIcons.length, 4);
  assert.equal(new Set(actionIcons.map((i) => i.icon)).size, 4);
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(r, SYSTEM, join(dir, "f-%02d.ppm"));
  assert.ok(count(lastFrame(dir, "f-"), 716, 361, 744, 389, [0xff, 0x6b, 0x6b]) > 0, "reboot icon is visible");
});

test("Power off asks first, then requests power-off from the running session", async () => {
  const r = root();
  const runDir = join(r, "data/tinkerglass/run");
  const lock = join(runDir, "session.lock");
  const ready = join(runDir, "session.ready");
  const holder = spawn("flock", [lock, "sh", "-c", 'touch "$1"; IFS= read -r _', "sh", ready], { stdio: ["pipe", "ignore", "ignore"] });
  try {
    for (let i = 0; i < 100 && !existsSync(ready); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(existsSync(ready), "session lock acquired");
    run(r, `${SYSTEM},DOWN,OK,LEFT,OK`);
    assert.equal(readFileSync(join(runDir, "power.req"), "utf8"), "off\n");
  } finally {
    holder.stdin.end("stop\n");
    await new Promise((resolve) => holder.once("exit", resolve));
  }
});

test("confirmation dialogs do not show navigation hints", () => {
  const dir = mkdtempSync(join(TMP, "dialog-"));
  run(root(), `${SYSTEM},OK,BACK,BACK,BACK`, join(dir, "f-%02d.ppm"));
  assert.equal(count(join(dir, "f-07.ppm"), 640, 584, 1280, 614, [0x1c, 0x2d, 0x30]), 0);
  assert.equal(count(join(dir, "f-07.ppm"), 640, 584, 1280, 614, [0xa3, 0xb5, 0xb7]), 0);
});

test("Stop asks first: Back keeps the mods running, OK stops them", () => {
  const stop = (r: string) => existsSync(join(r, "data/tinkerglass/run/stop.req"));
  const r = root();
  run(r, `${SYSTEM},DOWN,DOWN,OK,BACK,BACK`);
  assert.ok(!stop(r));
  const r2 = root();
  run(r2, `${SYSTEM},DOWN,DOWN,OK,OK`);
  assert.ok(stop(r2));
});

test("Turn off reports what it could not do: the console stays to retry a failed stop", () => {
  const tg = (r: string, p: string) => join(r, "data/tinkerglass", p);
  const OFF = `${SYSTEM},DOWN,DOWN,DOWN,OK,LEFT,OK`;   // the danger dialog's focus starts on Cancel
  const r = root();
  mkdirSync(tg(r, "state"));
  mkdirSync(tg(r, "run/stop.req"));   // a directory where the request goes: the write fails
  const s = screens(r, `${OFF},BACK,BACK`);
  assert.ok(existsSync(tg(r, "state/disabled")), "off at power-on");
  assert.deepEqual(s.map((x) => x.note).filter(Boolean), ["Off at power-on, not stopped"]);
  assert.deepEqual([s.at(-1)!.title, s.at(-1)!.content], ["System", false], "still open: the first Back went to the rail");
  rmSync(tg(r, "run/stop.req"), { recursive: true });
  const again = screens(r, `${OFF},BACK,BACK`);
  assert.ok(existsSync(tg(r, "run/stop.req")), "the retry stops the mods");
  assert.ok(again.at(-1)!.content, "and closes the console: the Backs after it are never read");

  const r2 = root();                   // no state directory: the marker cannot be written
  run(r2, `${OFF},BACK,BACK`);
  assert.ok(existsSync(tg(r2, "run/stop.req")) && !existsSync(tg(r2, "state/disabled")));
  assert.match(readFileSync(tg(r2, "log/tinkerglass.log"), "utf8"), /cannot write .*state\/disabled/);
});

// mods as their mod.json would declare them: a program with a switch and a status card, PC Display, and a
// mod that has neither menu entries nor settings, on Home only by its declaration
const streamMod = validateManifest({
  schema: 2, id: "stream", name: "Stream", version: "1", summary: "s", build: { bins: { stream_bridge: { src: ["b.c"] } } },
  menu: [{ label: "Stream", subtitle: "Share the view", run: "stream_bridge", args: ["toggle"], priority: 250, kind: "toggle", state: "stream/bridge.pid" },
    { label: "Stop Stream", run: "stream_bridge", args: ["stop"], priority: 251, kind: "hidden" }],
  config: { mbit: { type: "int", label: "Bitrate", default: 4, min: 2, max: 20, step: 1, unit: "Mbit/s", live: true } },
  home: { order: 20, glyph: "cast", idle: "Off", hint: "Switch it on", card: true, footer: "Stream",
    pills: ["cast"], logs: [{ label: "Bridge", file: "bridge.log" }] },
  page: { status: true },
});
const pcMod = validateManifest({
  schema: 2, id: "pcdisplay", name: "PC Display", version: "1", summary: "s", build: { bins: { pcdisplay_bridge: { src: ["p.c"] } } },
  menu: [{ label: "PC Display", subtitle: "The goggles as a PC screen", run: "pcdisplay_bridge", args: ["-b"], priority: 200 }],
  home: { order: 30, glyph: "display", idle: "Idle", hint: "connect over USB" },
});
const radar = validateManifest({
  schema: 2, id: "radar", name: "Radar", version: "1", summary: "s", build: { bins: { radar: { src: ["r.c"] } } },
  home: { order: 5, glyph: "devices", idle: "Asleep", hint: "no drones seen", card: true, footer: "Radar",
    logs: [{ label: "Radar", file: "radar.log" }] },
});
const MODS = [streamMod, pcMod, background];

function withMenu(...mods: Manifest[]) {
  const ms = bundle(...(mods.length ? mods : MODS));
  const r = root(undefined, ms);
  writeFileSync(join(r, "vendor/tinkerglass/v1/menu"), menuText(ms));
  mkdirSync(join(r, "data/tinkerglass/run/menu"));
  return r;
}
const menuDir = (r: string) => join(r, "data/tinkerglass/run/menu");
/** core.menu's requests (device/sdk/tg_request.h), their lines in name order */
const launched = (r: string) => readdirSync(menuDir(r)).filter((f) => f.startsWith("launch-")).sort()
  .map((f) => readFileSync(join(menuDir(r), f), "utf8")).join("");
const runDir = (r: string, id: string) => {
  const d = join(r, "data/tinkerglass/run", id);
  mkdirSync(d, { recursive: true });
  return d;
};
const status = (r: string, id: string, ...lines: string[]) => writeFileSync(join(runDir(r, id), "status"), lines.join("\n") + "\n");

// what each frame said (TG_UI_TEXT, device/lib/ui/draw.c)
const K = { SUBMENU: 0, TOGGLE: 1, HEADER: 5, HERO: 7, LIVE: 8, ROW: 9, ALERT: 10, NOTE: 11, FILTER: 12, BAR: 13, LOG: 14 } as const;
interface Item { kind: number; label: string; value: string; detail: string; tag: string; dot: string; icon: number; level: number; sel: boolean }
interface Screen { title: string; note: string; content: boolean; live: { label: string; value: string; dot: string }[]; items: Item[] }
function screens(r: string, keys: string, remember = false): Screen[] {
  const file = join(mkdtempSync(join(TMP, "text-")), "screens.txt");
  run(r, keys, undefined, remember, file);
  const out: Screen[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const f = line.split("\t");
    if (f[0] === "screen") out.push({ title: f[1], note: f[2], content: f[3] === "1", live: [], items: [] });
    else if (f[0] === "live") out.at(-1)!.live.push({ label: f[1], value: f[2], dot: f[3] });
    else if (f[0] === "item")
      out.at(-1)!.items.push({ kind: +f[1], label: f[2], value: f[3], detail: f[4], tag: f[5], dot: f[6], icon: +f[7], level: +f[8], sel: f[9] === "*" });
  }
  return out;
}
const last = (r: string, keys: string) => screens(r, keys).at(-1)!;
const of = (s: Screen, kind: number) => s.items.filter((i) => i.kind === kind);
const DOT = { GREY: "ff6b7b7e", GREEN: "ff3ec46d", AMBER: "ffffb020", RED: "ffe5484d", BLUE: "ff3b8cf6" };
const MODS_LIST = "DOWN,OK";   // the Mods list, by name: Background, PC Display, Stream (radar has no page)
const STREAM = `${MODS_LIST},DOWN,DOWN`;   // its row

test("home lines come from mod.json home: cards, footer, pills, logs", () => {
  assert.equal(settingsText(bundle(radar)),
    "tinkerglass-settings\t1\nmod\tradar\tRadar\nhome\tradar\t5\tdevices\tstatus\tRadar\tAsleep\tno drones seen\n" +
    "card\tradar\nfooter\tradar\tRadar\nlog\tradar\tRadar\tradar.log\n");
  assert.match(settingsText(bundle(streamMod)), /^home\tstream\t20\tcast\tstatus\tStream\tOff\tSwitch it on$/m, "the label is the first visible entry's");
  assert.match(settingsText(bundle(streamMod)), /^pills\tstream\tcast$/m);
  const bad = (home: object) => () => validateManifest({ ...radar, home });
  assert.throws(bad({ glyph: "rocket" }), /glyph "rocket" is not one of/);
  assert.throws(bad({ pills: ["cast", "cast", "cast"] }), /1 to 2 pills/);
  assert.throws(bad({ status: "../x" }), /\/home\/status/);
  assert.throws(bad({ idle: "a\tb" }), /\/home\/idle/);
});

test("Home shows only what the mods declare, read-only: cards, status rows in order, the LIVE footer", () => {
  const r = withMenu();
  const s = last(r, "BACK");
  assert.deepEqual(of(s, K.HERO).map((i) => [i.label, i.value, i.detail]), [["Stream", "Off", "Switch it on"]]);
  assert.deepEqual(of(s, K.LIVE).map((i) => [i.label, i.value, i.dot]), [["PC Display", "Idle  ·  connect over USB", DOT.GREY]],
    "Stream is a card, not a row too; Background declares no home: no row");
  assert.deepEqual(s.live.map((l) => [l.label, l.value, l.dot]), [["Stream", "Off", DOT.GREY]]);
  assert.ok(s.items.every((i) => !i.sel), "nothing on Home takes the keys");
  run(r, "RIGHT,OK,RIGHT,LEFT,BACK,BACK");
  assert.equal(launched(r), "", "no key on Home starts anything");
});

test("a live status fills the card, the row, the footer and the devices; a dead writer is idle again", () => {
  const r = withMenu();
  status(r, "stream", `pid=${process.pid}`, "tone=green", "value=2 watching", "detail=50 fps", "short=2 watching", "tag=LAN",
    "glyph=cast", "device=192.168.1.20\tphone", "viewer=192.168.1.20\t50 fps", "viewer=192.168.1.30\t50 fps");
  const s = last(r, "BACK");
  const [card] = of(s, K.HERO);
  assert.deepEqual([card.value, card.detail, card.tag, card.dot], ["2 watching", "50 fps", "LAN", DOT.GREEN]);
  assert.deepEqual(s.live.map((l) => [l.value, l.dot]), [["2 watching", DOT.GREEN]]);
  assert.ok(of(s, K.HEADER).some((h) => h.label === "DEVICES & VIEWERS  ·  1 device  ·  2 watching"), "one address, merged");
  assert.deepEqual(of(s, K.ROW).map((i) => [i.label, i.value, i.tag, i.dot]),
    [["192.168.1.20", "phone", "50 fps", DOT.GREEN], ["192.168.1.30", "a PC or phone", "50 fps", DOT.GREEN]]);
  status(r, "stream", "pid=999999999", "tone=green", "value=2 watching");
  const gone = last(r, "BACK");
  assert.deepEqual([of(gone, K.HERO)[0].value, of(gone, K.HERO)[0].dot], ["Off", DOT.GREY]);
  assert.ok(!of(gone, K.HEADER).some((h) => h.label.startsWith("DEVICES")), "no devices section while nothing is connected");
});

test("a mod gets a row, a card, a footer line, devices and a Logs source only by declaring them", () => {
  const r = withMenu(radar, ...MODS);
  const idle = last(r, "BACK");
  assert.equal(of(idle, K.HERO)[0].label, "Radar", "its order puts its card first");
  assert.deepEqual(of(idle, K.LIVE).map((i) => i.label), ["PC Display"], "the cards' mods have no row");
  status(r, "radar", "tone=blue", "value=3 drones", "detail=nearest 120 m", "short=3 seen", "device=10.0.0.7\tmavic");
  writeFileSync(join(runDir(r, "radar"), "radar.log"), "1700000000 cannot reach the receiver\n1700000001 sweep done\n");
  const s = last(r, "BACK");
  assert.deepEqual([of(s, K.HERO)[0].value, of(s, K.HERO)[0].dot], ["3 drones", DOT.BLUE]);
  assert.deepEqual(s.live[0], { label: "Radar", value: "3 seen", dot: DOT.BLUE });
  assert.deepEqual(of(s, K.ROW).map((i) => [i.label, i.value]), [["10.0.0.7", "mavic"]]);
  assert.deepEqual(of(s, K.ALERT).map((i) => i.label), ["cannot reach the receiver"], "its log feeds RECENT ERRORS");
  const logs = last(r, "DOWN,DOWN,OK,OK,DOWN,OK,RIGHT,OK,UP,OK");
  assert.deepEqual(of(logs, K.FILTER).map((i) => i.label), ["Radar", "All levels"], "the source list holds All logs, Radar, Bridge");
  assert.deepEqual(of(logs, K.LOG).map((i) => [i.label, i.value]), [["sweep done", ""], ["cannot reach the receiver", ""]],
    "newest first, its number prefix dropped");
});

test("a FIFO where a mod's status, log or toggle state goes blocks nothing: it is not read", () => {
  const r = withMenu(radar, ...MODS);
  for (const f of [join(runDir(r, "radar"), "status"), join(runDir(r, "radar"), "radar.log"), join(runDir(r, "stream"), "bridge.pid")])
    execFileSync("mkfifo", [f]);
  const s = last(r, `${STREAM},OK`);   // the console would hang on the first open
  assert.equal(of(s, K.TOGGLE)[0].value, "0");
  assert.deepEqual([of(last(r, "BACK"), K.HERO)[0].value, of(last(r, "BACK"), K.HERO)[0].detail], ["Asleep", "no drones seen"]);
});

test("Home keeps four status rows besides the cards and counts the rest", () => {
  const extra = (id: string, order: number) => validateManifest({ ...radar, id, name: id, home: { order, glyph: "fault" } });
  const s = last(withMenu(radar, streamMod, pcMod, extra("aa", 40), extra("bb", 50), extra("cc", 60), extra("dd", 70)), "BACK");
  assert.deepEqual(of(s, K.HERO).map((i) => i.label), ["Radar", "Stream"]);
  assert.deepEqual(of(s, K.LIVE).map((i) => i.label), ["PC Display", "aa", "bb", "cc"]);
  assert.equal(of(s, K.NOTE)[0].label, "1 more mod");
});

test("a card that does not fit stays a status row; with only cards there is no STATUS section", () => {
  const card = (id: string, order: number) => validateManifest({ ...radar, id, name: id, home: { order, glyph: "fault", card: true } });
  const three = last(withMenu(card("aa", 1), card("bb", 2), card("cc", 3)), "BACK");
  assert.deepEqual([of(three, K.HERO).map((i) => i.label), of(three, K.LIVE).map((i) => i.label)], [["aa", "bb"], ["cc"]]);
  const two = last(withMenu(card("aa", 1), card("bb", 2)), "BACK");
  assert.deepEqual([of(two, K.LIVE).length, of(two, K.NOTE).map((i) => i.label)], [0, ["No errors in the log"]], "no note that no mod reports a status");
  assert.ok(!of(two, K.HEADER).some((h) => h.label === "STATUS"));
  const none = last(withMenu(background), "BACK");
  assert.deepEqual(of(none, K.NOTE).map((i) => i.label), ["No mod reports a status", "No errors in the log"]);
});

test("the Mods list: a row per mod with a page, its switch's state, nothing started from the list", () => {
  const r = withMenu();
  const list = last(r, MODS_LIST);
  assert.equal(list.title, "Mods");
  assert.deepEqual(list.items.map((i) => [i.kind, i.label, i.value]),
    [[K.SUBMENU, "Background", ""], [K.SUBMENU, "PC Display", ""], [K.SUBMENU, "Stream", "Off"]], "by name; radar is on Home only");
  assert.equal(list.items[1].detail, "The goggles as a PC screen", "without settings: what its entry does");
  writeFileSync(join(runDir(r, "stream"), "bridge.pid"), `${process.pid}\n`);
  assert.equal(last(r, MODS_LIST).items[2].value, "On", "on while the program in its state file lives");
  for (const key of ["OK", "RIGHT"]) assert.equal(last(r, `${STREAM},${key}`).title, "Stream", `${key} enters the page`);
  run(r, `${MODS_LIST},DOWN,OK,BACK,BACK`);
  assert.equal(launched(r), "", "neither entering nor leaving starts anything");
});

test("a page's first row is its switch: it asks core.menu to run the program and stays", () => {
  for (const key of ["OK", "RIGHT", "LEFT"]) {
    const r = withMenu();
    const s = last(r, `${STREAM},OK,${key}`);
    assert.equal(launched(r), "stream.0\n");
    assert.equal(s.title, "Stream");
    assert.deepEqual([of(s, K.TOGGLE)[0].value, of(s, K.TOGGLE)[0].detail], ["1", "Starting…"]);
  }
  const r = withMenu();
  const page = last(r, `${STREAM},OK`);
  assert.deepEqual(page.items.map((i) => [i.kind, i.label, i.sel]),
    [[K.TOGGLE, "Stream", true], [K.HERO, "Status", false], [3, "Bitrate", false]], "the hidden entry has no row");
  assert.equal(page.items[0].detail, "Share the view", "the entry's subtitle");
  run(r, `${MODS_LIST},DOWN,OK,OK`);
  assert.equal(launched(r), "pcdisplay.0\n", "an app's row starts it");
});

test("a page shows the mod's status: its idle reading, a live one, a failure that says why", () => {
  const r = withMenu();
  const hero = () => of(last(r, `${STREAM},OK`), K.HERO)[0];
  assert.deepEqual([hero().value, hero().detail, hero().dot], ["Off", "Switch it on", DOT.GREY]);
  status(r, "stream", `pid=${process.pid}`, "tone=green", "value=2 watching", "detail=50 fps");
  assert.deepEqual([hero().value, hero().detail, hero().dot], ["2 watching", "50 fps", DOT.GREEN]);
  // a press that brought nothing up: no pid, so it stays until the mod replaces it
  status(r, "stream", "tone=red", "value=Not connected", "detail=Set the network name and password in the web app");
  assert.deepEqual([hero().value, hero().detail, hero().dot], ["Not connected", "Set the network name and password in the web app", DOT.RED]);
  assert.equal(of(last(r, `${MODS_LIST},OK`), K.HERO).length, 0, "a mod without home has no status row");
  assert.equal(of(last(r, `${MODS_LIST},DOWN,OK`), K.HERO).length, 0, "nor one with home but no page block");
});

test("a page block can word the card its own way; what it leaves out is home's", () => {
  const worded = validateManifest({ ...streamMod, page: { status: true, idle: "Not casting" } });
  assert.match(settingsText(bundle(worded)), /^page\tstream\tNot casting\t$/m);
  assert.doesNotMatch(settingsText(bundle(pcMod)), /^page\t/m, "no page block, no line");
  const hero = of(last(withMenu(worded), `${MODS_LIST},OK`), K.HERO)[0];
  assert.deepEqual([hero.value, hero.detail], ["Not casting", "Switch it on"]);
  assert.throws(() => validateManifest({ ...background, page: { status: true } }), /page: status needs a home block/);
});

test("strings are read-only rows set in the web app; a password shows only whether it is set", () => {
  const link = validateManifest({
    schema: 2, id: "link", name: "Link", version: "1", summary: "s", build: { preload: { src: ["l.c"] } },
    config: {
      mode: { type: "enum", label: "Mode", default: "hotspot", options: ["hotspot", "join"], live: true },
      name: { type: "string", label: "Network name", default: "", when: { mode: "join" } },
      pass: { type: "string", label: "Password", default: "public", secret: true },
    },
  });
  const text = settingsText(bundle(link));
  assert.match(text, /^string\tlink\tpass\tpublic\tPassword\nsecret\tlink\tpass$/m);
  const r = root(undefined, bundle(link));
  const page = (keys = "") => last(r, `${RAIL},OK${keys}`).items.map((i) => [i.kind, i.label, i.value, i.sel]);
  assert.deepEqual(page(), [[2, "Mode", "hotspot", true], [K.HEADER, "SET IN THE WEB APP", "", false], [K.ROW, "Password", "the default", false]]);
  assert.deepEqual(page(",RIGHT,DOWN"), [[2, "Mode", "join", true], [K.HEADER, "SET IN THE WEB APP", "", false],
    [K.ROW, "Network name", "not set", false], [K.ROW, "Password", "the default", false]], "Down stays: nothing below is selectable");
  assert.equal(conf(r, "link"), "mode=join\n");
  writeFileSync(join(r, "data/tinkerglass/config/link.conf"), "mode=join\nname=home\npass=hunter22\n");
  assert.deepEqual(page().slice(2).map((i) => i[2]), ["home", "set"], "the password's text never shows");
  assert.equal(of(last(r, RAIL), K.SUBMENU)[0].detail, "Mode join", "strings are not previewed");
});

test("the Mods list is in name order, whatever the case", () => {
  const named = (id: string, name: string) => validateManifest({ ...pcMod, id, name });
  const r = withMenu(named("bb", "beta"), named("cc", "Gamma"), named("aa", "Alpha"));
  assert.deepEqual(last(r, MODS_LIST).items.map((i) => i.label), ["Alpha", "beta", "Gamma"]);
  assert.equal(last(r, `${MODS_LIST},DOWN,OK`).title, "beta", "a row opens its own page");
});

test("the network page shows the hotspot password and the join name, never the join password", () => {
  const network = validateManifest(JSON.parse(readFileSync(join(REPO, "mods/network/mod.json"), "utf8")));
  const r = root(undefined, bundle(network));
  const strings = () => of(last(r, `${RAIL},OK`), K.ROW).map((i) => [i.label, i.value]);
  assert.deepEqual(strings(), [["Hotspot name", "tinkerglass"], ["Hotspot password", "tinkerglass"], ["Hotspot country", "US"]]);
  writeFileSync(join(r, "data/tinkerglass/config/network.conf"), "ap_psk=a long passphrase\n");
  assert.deepEqual(strings()[1], ["Hotspot password", "a long passphrase"]);
  writeFileSync(join(r, "data/tinkerglass/config/network.conf"), "mode=join\n");
  assert.deepEqual(strings(), [["Network name", "not set"], ["Network password", "not set"]]);
  writeFileSync(join(r, "data/tinkerglass/config/network.conf"), "mode=join\nssid=Home Net\npsk=hunter2hunter2\n");
  assert.deepEqual(strings(), [["Network name", "Home Net"], ["Network password", "set"]]);
});

test("the strings set in the web app sit at the pane's foot, however few rows are above them", () => {
  const page = (fields: number) => validateManifest({
    schema: 2, id: "pin", name: "Pin", version: "1", summary: "s", build: { preload: { src: ["p.c"] } },
    config: {
      ...Object.fromEntries(Array.from({ length: fields }, (_, i) => [`on${i}`, { type: "bool", label: `Switch ${i}`, default: true, live: true }])),
      name: { type: "string", label: "Name", default: "x" },
    },
  });
  // the top of the header's accent text: a pixel line partly accent (a focused row's edge is wholly accent)
  const header = (fields: number) => {
    const dir = mkdtempSync(join(TMP, "pin-"));
    run(root(undefined, bundle(page(fields))), `${RAIL},OK`, join(dir, "f-%02d.ppm"));
    const px = pixels(join(dir, "f-04.ppm"));
    for (let y = 300; y < 1080; y++) {
      let n = 0;
      for (let x = 710; x < 1000; x++) { const [r, g, b] = px(x, y); n += +(g > 150 && b > 140 && g - r > 70); }
      if (n && n < 200) return y;
    }
    return -1;
  };
  const one = header(1);
  assert.ok(one > 760, `at the foot, not under the one row (${one})`);
  assert.equal(header(3), one, "the same place with more rows above");
});

test("rows hidden below are counted right under the last row shown, not in the key hints", () => {
  const page = (fields: number) => validateManifest({
    schema: 2, id: "lots", name: "Lots", version: "1", summary: "s", build: { preload: { src: ["l.c"] } },
    config: Object.fromEntries(Array.from({ length: fields }, (_, i) => [`on${i}`, { type: "bool", label: `Switch ${i}`, default: false, live: true }])),
  });
  // lines of the pane's middle that are partly accent: the marker's text (a focused row's edge is a whole line)
  const marker = (fields: number) => {
    const dir = mkdtempSync(join(TMP, "more-"));
    run(root(undefined, bundle(page(fields))), `${RAIL},OK`, join(dir, "f-%02d.ppm"));
    const px = pixels(join(dir, "f-04.ppm"));
    const lines: number[] = [];
    for (let y = 300; y < 1000; y++) {
      let n = 0;
      for (let x = 1000; x < 1250; x++) { const [r, g, b] = px(x, y); n += +(g > 150 && b > 140 && g - r > 70); }
      if (n && n < 200) lines.push(y);
    }
    return lines;
  };
  assert.deepEqual(marker(3), [], "all rows fit: no marker");
  const lines = marker(12);
  assert.ok(lines.length > 5 && lines.at(-1)! < 940, `the marker sits above the key hints (${lines[0]}..${lines.at(-1)})`);
});

test("a status card alone makes a page: the mod is in the Mods list", () => {
  const watch = validateManifest({ ...radar, id: "watch", name: "Watch", page: { status: true } });
  const r = withMenu(watch, pcMod);
  assert.deepEqual(last(r, MODS_LIST).items.map((i) => i.label), ["PC Display", "Watch"]);
  const page = last(r, `${MODS_LIST},DOWN,OK`);
  assert.deepEqual([page.title, page.items.map((i) => [i.kind, i.label, i.value])], ["Watch", [[K.HERO, "Status", "Asleep"]]]);
  assert.deepEqual(last(withMenu(radar, pcMod), MODS_LIST).items.map((i) => i.label), ["PC Display"], "without page: Home only");
});

test("a mod without settings has a page of its entries; a core mod's entries stay in the More menu", () => {
  assert.match(settingsText(bundle(pcMod)), /^open\tpcdisplay\tpcdisplay\.0\tPC Display$/m);
  const core = validateManifest({ ...pcMod, id: "core.extra", name: "Extra" });
  assert.doesNotMatch(settingsText(bundle(core)), /^open\t/m);
  const page = last(withMenu(pcMod), `${MODS_LIST},OK`);
  assert.deepEqual(page.items.map((i) => [i.kind, i.label]), [[K.SUBMENU, "PC Display"]], "its home has no page block: no card");
});

test("a page lists as many entries as core.menu holds: none is left without a launch path", () => {
  const n = device.limits.menu_entries;
  const many = validateManifest({
    schema: 2, id: "many", name: "Many", version: "1", summary: "s", build: { bins: { app: { src: ["a.c"] } } },
    menu: Array.from({ length: n }, (_, i) => ({ label: `App ${i}`, run: "app" })),
  });
  const r = withMenu(many);
  assert.equal(of(last(r, `${MODS_LIST},OK`), K.SUBMENU).length, n);
  run(r, `${MODS_LIST},OK,${Array(n - 1).fill("DOWN").join(",")},OK`);
  assert.equal(launched(r), `many.${n - 1}\n`);
});

test("requests never replace each other: two actions, two requests", () => {
  const tools = validateManifest({
    schema: 2, id: "tools", name: "Tools", version: "1", summary: "s", build: { bins: { tool: { src: ["t.c"] } } },
    menu: [{ label: "Sync", run: "tool", kind: "action" }, { label: "Clean", run: "tool", kind: "action" }],
  });
  const r = withMenu(tools);
  const s = screens(r, `${MODS_LIST},OK,OK,DOWN,OK,BACK,BACK`);
  assert.equal(launched(r), "tools.0\ntools.1\n");
  assert.deepEqual(s.map((x) => x.note).filter(Boolean), []);
  assert.ok(readdirSync(menuDir(r)).every((f) => f.startsWith("launch-settings-")), "nothing half-written left");
});

test("an app whose request cannot be written keeps the console open, to try again", () => {
  const r = withMenu();
  rmSync(menuDir(r), { recursive: true });
  const s = screens(r, `${MODS_LIST},DOWN,OK,OK,BACK,BACK`);
  assert.deepEqual(s.map((x) => x.note).filter(Boolean), ["Not started"]);
  assert.deepEqual([s.at(-1)!.title, s.at(-1)!.content], ["Mods", false], "still open: Back left the page, then the list");
  mkdirSync(menuDir(r));
  run(r, `${MODS_LIST},DOWN,OK,OK`);
  assert.equal(launched(r), "pcdisplay.0\n", "OK again starts it");
});

// Background's page (the first), a new picture, Back applies it (the reload comes at closing), then
// Stream's page (after PC Display), its switch focused
const APPLIED = "DOWN,OK,OK,RIGHT,BACK,DOWN,DOWN,OK";

test("after a change that needs a reload, what a page starts goes to the next UI, with the reload", () => {
  const r = withMenu();
  const s = screens(r, `${APPLIED},OK,BACK,UP,OK,OK`);   // Stream's switch, then PC Display
  assert.equal(conf(r), "picture=Aurora\n");
  assert.ok(s.some((x) => x.title === "Stream" && of(x, K.TOGGLE)[0]?.detail === "After applying"), "the switch says when");
  const runRoot = join(r, "data/tinkerglass/run");
  assert.equal(readFileSync(join(runRoot, "reload.req"), "utf8"), "settings\n");
  const after = readdirSync(runRoot).filter((f) => f.startsWith("launch.after-"));
  assert.equal(after.length, 1);
  assert.equal(readFileSync(join(runRoot, after[0]), "utf8"), "stream.0\npcdisplay.0\n");
  assert.equal(launched(r), "", "nothing to the menu of the UI the reload stops");
});

test("a running toggle switched off with a reload pending is switched off at once, not handed on", () => {
  const r = withMenu();
  writeFileSync(join(runDir(r, "stream"), "bridge.pid"), `${process.pid}\n`);
  const s = screens(r, `${APPLIED},OK`);
  assert.deepEqual([of(s.at(-1)!, K.TOGGLE)[0].value, of(s.at(-1)!, K.TOGGLE)[0].detail], ["0", "Stopping…"]);
  const runRoot = join(r, "data/tinkerglass/run");
  assert.ok(existsSync(join(runRoot, "reload.req")));
  assert.deepEqual(readdirSync(runRoot).filter((f) => f.includes("launch.after-")), [], "nothing for the next UI to switch on again");
  assert.equal(launched(r), "stream.0\n", "its program, now, to stop it");
});

test("a reload that cannot be prepared keeps the console open and hands nothing on", () => {
  const r = withMenu();
  const runRoot = join(r, "data/tinkerglass/run");
  mkdirSync(join(runRoot, ".reload.req"));   // a directory where the request is prepared: the write fails
  const s = screens(r, "DOWN,OK,OK,RIGHT,BACK,DOWN,OK,OK,BACK,BACK,BACK");   // Background, then PC Display's app
  assert.deepEqual(s.map((x) => x.note).filter(Boolean), ["Applied", "Not applied", "Not applied"], "for the app, then for Back on the rail");
  assert.ok(!existsSync(join(runRoot, "reload.req")));
  assert.deepEqual(readdirSync(runRoot).filter((f) => f.includes("launch.after-")), [], "nothing for the next UI either");
});

test("a reload that cannot be requested at closing withdraws the apps handed on with it", () => {
  const r = withMenu();
  const runRoot = join(r, "data/tinkerglass/run");
  mkdirSync(join(runRoot, "reload.req", "x"), { recursive: true });   // a non-empty directory: the rename fails
  run(r, `${APPLIED},OK`);
  assert.deepEqual(readdirSync(runRoot).filter((f) => f.includes("launch.after-") || f === ".reload.req"), [],
    "no request left for a later, unrelated reload");
});

test("keys: the rail and the content wrap at their ends; Right or OK enters, Left or Back leaves, Back on the rail closes", () => {
  const r = withMenu();
  assert.deepEqual(screens(r, "UP,DOWN,DOWN,DOWN,DOWN,DOWN,BACK").map((s) => s.title),
    ["Home", "System", "Home", "Mods", "Logs", "System", "Home"], "wraps at both ends of the rail");
  assert.equal(last(r, `${MODS_LIST},LEFT,DOWN,BACK`).title, "Logs", "Left returns to the rail");
  assert.equal(last(r, `${MODS_LIST},BACK,DOWN,BACK`).title, "Logs", "Back in the content returns to the rail");
  const s = last(r, `${MODS_LIST},UP`);
  assert.equal(s.items.find((i) => i.sel)?.label, "Stream", "Up at the first row wraps to the last");
  const down = last(r, `${MODS_LIST},DOWN,DOWN,DOWN`);
  assert.equal(down.items.find((i) => i.sel)?.label, "Background", "Down at the last row wraps to the first");
  assert.equal(last(r, "BACK,OK").title, "Home", "Back on the rail closes: the OK after it is never read");
});

test("wrap-around works in System, Home errors, mod pages (skipping non-selectable rows), and single-item lists", () => {
  const r = withMenu();
  // System: Reboot <-> Turn off permanently, skipping TINKERGLASS header
  assert.equal(last(r, `${SYSTEM},UP`).items.find((i) => i.sel)?.label, "Turn off permanently");
  assert.equal(last(r, `${SYSTEM},UP,DOWN`).items.find((i) => i.sel)?.label, "Reboot");
  // Home recent errors: two alerts wrap between each other
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"),
    "2026-12-06T05:30:02.000Z E menu[9] first error\n2026-12-06T05:30:05.000Z E settings[9] second error\n");
  assert.equal(last(r, "RIGHT,UP").items.find((i) => i.sel)?.label, "menu  ·  first error");
  assert.equal(last(r, "RIGHT,DOWN,DOWN").items.find((i) => i.sel)?.label, "settings  ·  second error");
  // Stream page has [TOGGLE Stream, HERO Status, SLIDER Bitrate]: wraps skipping HERO
  assert.equal(last(r, `${STREAM},OK,UP`).items.find((i) => i.sel)?.label, "Bitrate");
  assert.equal(last(r, `${STREAM},OK,UP,DOWN`).items.find((i) => i.sel)?.label, "Stream");
  // Background page has [CHOICE Background, CHOICE Screensaver, BAR No unsaved changes]: wraps across Apply bar
  assert.equal(last(r, `${MODS_LIST},OK,UP`).items.find((i) => i.sel)?.label, "No unsaved changes");
  assert.equal(last(r, `${MODS_LIST},OK,UP,DOWN`).items.find((i) => i.sel)?.label, "Background");
  // Scrollable mod page (12 fields): Up from first wraps to last, Down wraps back to first
  const twelve = validateManifest({
    schema: 2, id: "twelve", name: "Twelve", version: "1", summary: "s", build: { preload: { src: ["t.c"] } },
    config: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`on${i}`, { type: "bool", label: `Switch ${i}`, default: false, live: true }])),
  });
  const r12 = root(undefined, bundle(twelve));
  assert.equal(last(r12, `${RAIL},OK,UP`).items.find((i) => i.sel)?.label, "Switch 11");
  assert.equal(last(r12, `${RAIL},OK,UP,DOWN`).items.find((i) => i.sel)?.label, "Switch 0");
  // Single-item Mods list stays on that item safely
  const r1 = root(undefined, bundle(tones));
  assert.equal(last(r1, `${RAIL},UP`).items.find((i) => i.sel)?.label, "Tones");
  assert.equal(last(r1, `${RAIL},DOWN`).items.find((i) => i.sel)?.label, "Tones");
});

test("a category with nothing to select is not entered: Home without errors, an empty Mods", () => {
  const r = withMenu();
  assert.deepEqual(screens(r, "OK,RIGHT,DOWN").map((s) => [s.title, s.content]),
    [["Home", false], ["Home", false], ["Home", false], ["Mods", false]], "OK and Right do nothing on Home");
  const none = withMenu(radar);
  assert.deepEqual(screens(none, "DOWN,OK").map((s) => [s.title, s.content]), [["Home", false], ["Mods", false], ["Mods", false]], "an empty Mods stays on the rail");
  const log = join(r, "data/tinkerglass/log/tinkerglass.log");
  writeFileSync(log, "2026-12-06T05:30:02.000Z E menu[9] broke\n");
  assert.deepEqual(screens(r, "OK,BACK").map((s) => [s.title, s.content]),
    [["Home", false], ["Home", true], ["Home", false]], "with an error to open Home is entered");
});

test("a live setting is saved as it changes, before the page is left", () => {
  const r = root();
  run(r, `${RAIL},OK,DOWN,RIGHT,EXIT`);
  assert.equal(conf(r), "screensaver=Background\n");
  const r2 = root();
  run(r2, `${RAIL},OK,RIGHT,EXIT`);
  assert.ok(!existsSync(join(r2, "data/tinkerglass/config/background.conf")), "a normal setting waits for Apply");
});

// a mod whose page starts its own app: the first row, labelled by page_label
const tuner = validateManifest({
  schema: 2, id: "tuner", name: "Tuner", version: "1", summary: "s", build: { bins: { tuner: { src: ["t.c"] } } },
  menu: [{ label: "Tuner", run: "tuner", kind: "hidden" }, { label: "Tuner", run: "tuner", page_label: "Channels" }],
  config: {
    band: { type: "enum", label: "Band", default: "A", options: ["A", "B"] },
    auto: { type: "bool", label: "Auto", default: true, live: true },
  },
});
const tunerRoot = () => withMenu(tuner);

test("a page starts the mod's app from a first row: the schema line, the row, one launch request, the console closes", () => {
  assert.match(settingsText(bundle(tuner)), /^open\ttuner\ttuner\.1\tChannels$/m);
  assert.doesNotMatch(settingsText(bundle(background)), /^open\t/m);
  const r = tunerRoot();
  const page = last(r, `${RAIL},OK`);
  assert.deepEqual(page.items.map((i) => [i.label, i.kind, i.sel]), [["Channels", K.SUBMENU, true], ["Band", 2, false], ["Auto", K.TOGGLE, false], ["No unsaved changes", K.BAR, false]]);
  run(r, `${RAIL},OK,OK`);
  assert.equal(launched(r), "tuner.1\n");
  const right = tunerRoot();
  run(right, `${RAIL},OK,RIGHT`);
  assert.equal(launched(right), "tuner.1\n");
});

test("the fields below the app row keep their keys: left/right change them, Back applies, Apply is the last row", () => {
  const r = tunerRoot();
  run(r, `${RAIL},OK,DOWN,RIGHT,DOWN,RIGHT,BACK,BACK`);
  assert.equal(conf(r, "tuner"), "auto=0\nband=B\n");
  assert.equal(launched(r), "");
  const apply = tunerRoot();
  run(apply, `${RAIL},OK,DOWN,RIGHT,DOWN,DOWN,OK,BACK`);
  assert.equal(conf(apply, "tuner"), "band=B\n", "OK on the Apply bar saves it");
});

test("opening the app with an unsaved change saves it first; a failed save keeps the page", () => {
  const r = tunerRoot();
  run(r, `${RAIL},OK,DOWN,RIGHT,UP,OK`);
  assert.equal(conf(r, "tuner"), "band=B\n");
  assert.ok(reload(r), "the change is for the next UI, like any other");
  assert.equal(launched(r), "", "so the app goes to it, not to the menu of the UI the reload stops");
  const runRoot = join(r, "data/tinkerglass/run");
  const after = readdirSync(runRoot).filter((f) => f.startsWith("launch.after-"));
  assert.equal(readFileSync(join(runRoot, after[0]), "utf8"), "tuner.1\n");
  const bad = tunerRoot();
  mkdirSync(join(bad, "data/tinkerglass/config/tuner.conf"));   // a directory where the file goes
  const s = screens(bad, `${RAIL},OK,DOWN,RIGHT,UP,OK,EXIT`);
  assert.deepEqual(s.map((x) => x.note).filter(Boolean), ["Not applied"]);
  assert.equal(launched(bad), "");
});

test("without the app in this install's menu the page has no row", () => {
  const r = root(undefined, bundle(tuner));   // no menu file
  assert.deepEqual(last(r, `${RAIL},OK`).items.map((i) => i.label), ["Band", "Auto", "No unsaved changes"]);
});

// tg_ui's colours in a box of a dumped frame
function count(ppm: string, x0: number, y0: number, x1: number, y1: number, rgb: number[]) {
  const at = pixels(ppm);
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (at(x, y).join() === rgb.join()) n++;
  return n;
}
const lastFrame = (dir: string, prefix: string) => {
  const names = readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
  return join(dir, names[names.length - 1]);
};

test("navigation hints render keycaps on the rail, settings page and dropdown", () => {
  const dir = mkdtempSync(join(TMP, "hints-"));
  const picker = validateManifest({
    ...background, config: { picture: { type: "enum", label: "Picture", default: "a", options: ["a", "b", "c", "d", "e", "f", "g"] } },
  });
  run(root(undefined, bundle(picker)), `${RAIL},OK,OK,BACK,BACK,BACK,BACK`, join(dir, "f-%02d.ppm"));
  const chip = [0x1c, 0x2d, 0x30];
  assert.ok(count(join(dir, "f-01.ppm"), 690, 947, 800, 984, chip) > 500, "rail arrow keycaps");
  assert.ok(count(join(dir, "f-04.ppm"), 690, 947, 800, 984, chip) > 500, "settings arrow keycaps");
  assert.ok(count(join(dir, "f-05.ppm"), 1056, 851, 1119, 881, chip) > 500, "dropdown arrow keycaps");
  const muted = [0xa3, 0xb5, 0xb7];
  assert.ok(count(join(dir, "f-01.ppm"), 760, 955, 778, 959, muted) > 0, "Categories begins with a capital");
  assert.ok(count(join(dir, "f-04.ppm"), 760, 955, 778, 959, muted) > 0, "Change begins with a capital");
});

test("the rail's mark is the SVG's: two lenses, the front one with a dot, a teal to blue gradient, the back one faded", () => {
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(root(), "", join(dir, "f-%02d.ppm"));
  const at = pixels(lastFrame(dir, "f-"));
  assert.deepEqual(at(405, 132), [0x5f, 0xd4, 0xc4], "the dot sits in the front lens's centre");
  const [, topG] = at(394, 122), [, , lowB] = at(416, 143);
  assert.ok(topG >= 0xc8, "the ring starts teal at its top left");
  assert.ok(lowB >= 0xe0, "and ends blue at its bottom right");
  const [, backG] = at(437, 132), [, frontG] = at(391, 132);
  assert.ok(backG > 0x40 && backG < frontG - 40, "the back ring is the same colour at 45 %");
});

test("the rail previews a category while it has the keys, and Right opens it", () => {
  const r = withMenu();
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(r, "DOWN,DOWN,BACK", join(dir, "f-%02d.ppm"));
  // f-1 is the rail on Home, f-2 the rail on Mods: the title follows the rail
  const TITLE = [0xe8, 0xf1, 0xf1];
  const home = count(join(dir, "f-01.ppm"), 690, 130, 1300, 205, TITLE);
  const apps = count(join(dir, "f-02.ppm"), 690, 130, 1300, 205, TITLE);
  assert.notEqual(home, apps, "the title follows the rail");
  assert.ok(home > 100 && apps > 100);
});

const LOGS = "DOWN,DOWN,OK";
const APP_LOG =
  "2026-12-06T05:30:00.000Z I stream[12] first line\n" +
  "2026-12-06T05:30:01.000Z W stream[12] second line\n" +
  "2026-12-06T05:30:02.000Z E menu[9] third line\n";
// by message: the console logs lines of its own, and their time can be any
const fromAppLog = (i: { label: string }) => /: (first|second|third) line$/.test(i.label);

test("a palette with light accent ink keeps warning and error tags in their original dark ink", () => {
  const r = withMenu();
  const joshua = [...PALETTE_ORIGINAL];
  joshua[4] = 0xff8a2be2;
  joshua[5] = 0xffffffff;
  writePalette(r, joshua);
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"), APP_LOG);
  const dir = mkdtempSync(join(TMP, "theme-logs-"));
  run(r, LOGS, join(dir, "f-%02d.ppm"));
  assert.ok(count(lastFrame(dir, "f-"), 700, 300, 1560, 900, [0x06, 0x23, 0x20]) > 50,
    "semantic badges keep dark, readable text instead of the palette's white accent ink");
});

test("a styled palette file changes the console's shapes; an empty style and a cut file do not", () => {
  const frame = (colors?: number[], style?: number[]) => {
    const r = root(), dir = mkdtempSync(join(TMP, "style-"));
    if (colors) writePalette(r, colors, style);
    run(r, "DOWN", join(dir, "f-%02d.ppm"));
    return lastFrame(dir, "f-");
  };
  const stock = readFileSync(frame());
  assert.ok(readFileSync(frame(PALETTE_ORIGINAL, new Array(STYLE_FIELDS).fill(0))).equals(stock),
    "a style of zeros is the console's own look");
  assert.deepEqual(pixels(frame(PALETTE_EMBER, new Array(STYLE_FIELDS - 1).fill(0)))(1500, 800), [0x0b, 0x13, 0x15],
    "a style of the wrong size is an invalid file: the original colors stay");

  const MAGENTA = 0xffff00ff, LIME = 0xff00ff00;
  const bevel = frame(PALETTE_EMBER, [1, 100, LIME, 0xff000000, MAGENTA, MAGENTA, 0xffffffff, 0, 0, 0, 0, 0]);
  assert.deepEqual(pixels(bevel)(1500, 800), [0x14, 0x0b, 0x09], "the palette of a styled file applies");
  assert.ok(count(bevel, 700, 60, 1580, 200, [0xff, 0x00, 0xff]) > 20000, "the heading has the title band");
  assert.ok(count(bevel, 320, 40, 1600, 1040, [0x00, 0xff, 0x00]) > 2000, "panels have the light side of a bevel");
  const plain = frame(PALETTE_EMBER);
  assert.equal(count(plain, 320, 40, 1600, 1040, [0x00, 0xff, 0x00]), 0);
});

test("a theme's title band stays out of a danger question", () => {
  const MAGENTA = 0xffff00ff, BAND = [1, 100, 0xff00ff00, 0xff000000, MAGENTA, MAGENTA, 0xffffffff, 0, 0, 0, 0, 0];
  const r = root(), dir = mkdtempSync(join(TMP, "style-danger-"));
  writePalette(r, PALETTE_EMBER, BAND);
  run(r, `${SYSTEM},DOWN,OK`, join(dir, "f-%02d.ppm"));   // Power off: a danger dialog
  assert.equal(count(lastFrame(dir, "f-"), 0, 0, 1920, 1080, [0xff, 0x00, 0xff]), 0, "no band in the dialog; the scrim dims the heading's");
});

test("Custom cannot hide error alerts or detail text behind matching palette colors", () => {
  const r = withMenu();
  writePalette(r, PALETTE_ORIGINAL.map(() => 0xffff6b6b));
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"), "2026-12-06T05:30:02.000Z E menu[9] error detail\n");
  const homeDir = mkdtempSync(join(TMP, "custom-error-home-"));
  run(r, "", join(homeDir, "f-%02d.ppm"));
  const home = lastFrame(homeDir, "f-");
  assert.ok(count(home, 300, 350, 1600, 1000, [0x0c, 0x14, 0x16]) > 1000, "error row uses a protected dark surface");
  assert.ok(count(home, 300, 350, 1600, 1000, [0xff, 0x6b, 0x6b]) > 0, "error badge ink stays visible");

  const logsDir = mkdtempSync(join(TMP, "custom-error-detail-"));
  run(r, `${LOGS},DOWN,OK`, join(logsDir, "f-%02d.ppm"));
  const detail = lastFrame(logsDir, "f-");
  assert.ok(count(detail, 350, 180, 1570, 920, [0x0c, 0x14, 0x16]) > 10000, "diagnostic modal uses a protected dark surface");
  assert.ok(count(detail, 350, 180, 1570, 920, [0xe8, 0xf1, 0xf1]) > 20, "diagnostic body uses protected readable text");
});

test("Logs: warnings and errors by default, each level in its own colour", () => {
  const r = withMenu();
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"), APP_LOG);
  const s = last(r, LOGS);
  assert.deepEqual(of(s, K.FILTER).map((i) => i.label), ["All logs", "Warnings + errors", "All mods"]);
  assert.deepEqual(of(s, K.LOG).filter(fromAppLog).map((i) => i.label), ["menu: third line", "stream: second line"]);
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(r, `${LOGS},BACK,BACK`, join(dir, "logs-%02d.ppm"));
  const frame = lastFrame(dir, "logs-");
  const RED = [0xff, 0x6b, 0x6b], AMBER = [0xff, 0xb0, 0x20];
  assert.ok(count(frame, 700, 300, 1560, 900, RED) > 50, "the error's badge is red");
  assert.ok(count(frame, 700, 300, 1560, 900, AMBER) > 50, "the warning's badge is amber");
});

test("Logs filters: level steps, the mod filter lists the components, sources switch", () => {
  const r = withMenu();
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"), APP_LOG);
  writeFileSync(join(runDir(r, "stream"), "bridge.log"), "1700000000 listening on 47800\n");
  const all = last(r, `${LOGS},RIGHT,OK,UP,OK`);
  assert.deepEqual(of(all, K.FILTER).map((i) => i.label), ["All logs", "All levels", "All mods"]);
  assert.deepEqual(of(all, K.LOG).filter(fromAppLog).map((i) => [i.label, i.value]),
    [["menu: third line", "05:30:02"], ["stream: second line", "05:30:01"], ["stream: first line", "05:30:00"]], "newest first");
  assert.deepEqual(of(last(r, `${LOGS},RIGHT,OK,DOWN,OK`), K.LOG).map((i) => i.label), ["menu: third line"], "Errors only");
  // the mod dropdown lists the components seen, stream first; its lines lose the prefix
  const mod = last(r, `${LOGS},RIGHT,RIGHT,OK,DOWN,OK`);
  assert.equal(of(mod, K.FILTER)[2].label, "stream");
  assert.deepEqual(of(mod, K.LOG).map((i) => i.label), ["second line"]);
  // the source dropdown: All logs, then each mod's own log, its number prefix dropped, no mod filter
  const own = last(r, `${LOGS},OK,DOWN,OK,RIGHT,OK,UP,OK`);
  assert.deepEqual(of(own, K.FILTER).map((i) => i.label), ["Bridge", "All levels"]);
  assert.deepEqual(of(own, K.LOG).map((i) => i.label), ["listening on 47800"]);
  const away = last(r, `${LOGS},RIGHT,LEFT,LEFT,DOWN`);
  assert.deepEqual([away.title, away.content], ["System", false], "Left on the first filter returns to the rail");
});

test("Logs keys: Left and Right walk the filters, Down enters the lines, Up wraps to the last line and leaving returns to the filter last used", () => {
  const r = withMenu();
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"), APP_LOG);
  const filter = (keys: string) => last(r, `${LOGS},${keys}`).items.findIndex((i) => i.sel);
  assert.equal(filter(""), 0, "the source");
  assert.equal(filter("RIGHT"), 1, "the level: Right reaches it");
  assert.equal(filter("RIGHT,RIGHT"), 2, "the mod");
  assert.equal(filter("RIGHT,RIGHT,RIGHT"), 2, "Right stops at the last");
  assert.equal(filter("RIGHT,RIGHT,LEFT"), 1);
  const first = filter("DOWN");
  assert.ok(first > 2, "Down goes to the lines");
  const bottom = filter("UP");
  assert.ok(bottom > first, "Up on a filter wraps to the last line");
  assert.equal(filter("RIGHT,UP,DOWN"), 1, "Down from the last line wraps back to the filter last used");
  assert.equal(filter("RIGHT,DOWN,UP"), 1, "Up comes back to the level");
  assert.equal(filter("RIGHT,RIGHT,DOWN,DOWN,UP,UP"), 2, "from the second line, through the first, to the mod");
  assert.equal(filter("RIGHT,DOWN,RIGHT"), first, "Right on a line does nothing");
  rmSync(join(r, "data/tinkerglass/log/tinkerglass.log"));
  assert.equal(filter("RIGHT,DOWN"), 1, "no lines: Down stays on the filter");
  assert.equal(filter("RIGHT,UP"), 1, "no lines: Up stays on the filter");
});

test("Logs: OK on a line shows it in full, wrapped; OK or Back closes it and the console stays in Logs", () => {
  const r = withMenu();
  const message = "alpha beta gamma delta ".repeat(20) + "x".repeat(300);
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"),
    APP_LOG + `2026-12-06T05:30:09.000Z E menu[9] ${message}\n`);
  const file = join(mkdtempSync(join(TMP, "text-")), "detail.txt");
  run(r, `${LOGS},DOWN,OK,OK`, undefined, false, file);
  const rows = readFileSync(file, "utf8").split("\n");
  assert.ok(rows.includes("detail\tError  ·  2026-12-06 05:30:09  ·  menu"));
  const wrapped = rows.filter((l) => l.startsWith("wrap\t")).map((l) => l.slice(5));
  assert.ok(wrapped.length > 5, "a long line takes several rows");
  assert.ok(wrapped.every((l) => l.length > 0 && l.length < 80), "each row fits the box");
  assert.equal(wrapped.join("").replaceAll(" ", ""), message.replaceAll(" ", ""), "nothing is lost, an unbroken run is cut");
  assert.ok(wrapped.slice(0, 6).every((l) => /^(alpha|beta|gamma|delta)( .*)? (alpha|beta|gamma|delta)$/.test(l)), "it breaks at spaces");
  const after = last(r, `${LOGS},DOWN,OK,OK,DOWN`);
  assert.equal(after.items.find((i) => i.sel)?.label, "menu: third line", "the next line, so the first was only shown");
  assert.ok(last(r, `${LOGS},DOWN,OK,BACK`).content, "Back closes the line, not Logs");
  const dir = mkdtempSync(join(TMP, "frames-"));
  run(r, `${LOGS},DOWN,OK,DOWN,DOWN,OK,BACK,BACK`, join(dir, "d-%02d.ppm"));
  const names = readdirSync(dir).sort();
  assert.notDeepEqual(readFileSync(join(dir, names[7])), readFileSync(join(dir, names[8])), "Down scrolls a long line");
});

test("recent errors: the two newest across sources; OK opens Logs at that error", () => {
  const r = withMenu();
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"),
    "2026-12-06T05:30:02.000Z E menu[9] first error\n" +
    "2026-12-06T05:30:05.000Z E settings[9] newest error\n");
  writeFileSync(join(runDir(r, "stream"), "bridge.log"), "2026-12-06T05:30:04.000Z E stream[9] middle error\n");
  const home = last(r, "BACK");
  assert.deepEqual(of(home, K.ALERT).map((i) => [i.label, i.value]),
    [["settings  ·  newest error", "05:30:05"], ["stream  ·  middle error", "05:30:04"]]);
  const jump = last(r, "RIGHT,OK");
  assert.equal(jump.title, "Logs");
  assert.equal(of(jump, K.FILTER)[1].label, "Warnings + errors", "the jump keeps the level");
  assert.deepEqual(of(jump, K.LOG).map((i) => i.label), ["settings: newest error", "menu: first error"]);
  assert.equal(jump.items.find((i) => i.sel)?.label, "settings: newest error");
  const second = last(r, "RIGHT,DOWN,OK");
  assert.equal(of(second, K.FILTER)[0].label, "Bridge", "the mod's error opens its source");
  assert.equal(second.items.find((i) => i.sel)?.label, "stream: middle error");
});

test("a mod log's undated error keeps a Home row next to dated ones", () => {
  const r = withMenu(radar, ...MODS);
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"),
    "2026-12-06T05:30:02.000Z E menu[9] first error\n2026-12-06T05:30:05.000Z E settings[9] newest error\n");
  writeFileSync(join(runDir(r, "radar"), "radar.log"), "1700000000 cannot reach the receiver\n");
  const home = last(r, "BACK");
  assert.deepEqual(of(home, K.ALERT).map((i) => [i.label, i.value]),
    [["settings  ·  newest error", "05:30:05"], ["cannot reach the receiver", "Radar"]], "its source instead of a time");
  const jump = last(r, "RIGHT,DOWN,OK");
  assert.equal(jump.items.find((i) => i.sel)?.label, "cannot reach the receiver");
  rmSync(join(r, "data/tinkerglass/log/tinkerglass.log"));
  writeFileSync(join(runDir(r, "stream"), "bridge.log"), "1700000000 bridge failed\n");
  assert.deepEqual(of(last(r, "BACK"), K.ALERT).map((i) => i.label), ["cannot reach the receiver", "bridge failed"],
    "without dated errors, undated ones fill the rows");
});

test("OK on a Home error opens Logs at it, even behind more than a screen of newer lines", () => {
  const r = withMenu();
  const later = Array.from({ length: 70 }, (_, i) => `2026-12-06T05:00:${String(i % 60).padStart(2, "0")}.000Z E menu[9] later ${i}\n`);
  // the clock went back after the first error: it is the newest by time, 70 lines up the file
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"), "2026-12-06T06:00:00.000Z E menu[9] target\n" + later.join(""));
  const home = last(r, "BACK");
  assert.equal(of(home, K.ALERT)[0].label, "menu  ·  target");
  const jump = last(r, "RIGHT,OK");
  const logs = of(jump, K.LOG);
  assert.equal(logs.length, 64, "still one screenful of lines");
  assert.equal(jump.items.find((i) => i.sel)?.label, "menu: target");
  const browse = last(r, "RIGHT,OK,LEFT,UP,DOWN,RIGHT");
  assert.equal(of(browse, K.LOG)[0].label, "menu: later 69", "back from the rail: the newest lines again");
});

test("unchanged tails are cached; appends keep the selected line and rotation clears a missing component", async () => {
  const path = join(mkdtempSync(join(TMP, "tail-")), "app.log");
  writeFileSync(path, APP_LOG);
  const p = spawn(join(TMP, "refresh"), [path]);
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  async function step(cmd: string) {
    p.stdin.write(`${cmd}\n`);
    return (await lines.next()).value;
  }
  try {
    assert.equal(await step("poll"), "1\t*\tAll logs");
    assert.equal(await step("poll"), "0\t*\tAll logs");
    assert.equal(await step("mod"), "0\tstream\tAll logs");
    assert.equal(await step("down"), "0\tstream\tsecond line");
    writeFileSync(path, APP_LOG + "2026-12-07T00:00:00.000Z W stream[12] newer warning\n");
    const T = new Date("2026-12-07T00:00:00Z");
    utimesSync(path, T, T);
    assert.equal(await step("poll"), "1\tstream\tsecond line");
    // rotation: another file of the same size and time renamed over it; only the inode differs
    const rotated = "2026-12-07T00:00:01.000Z E menu[3] rotated\n";
    writeFileSync(`${path}.1`, "#".repeat(statSync(path).size - rotated.length - 1) + "\n" + rotated);
    utimesSync(`${path}.1`, T, T);
    renameSync(`${path}.1`, path);
    assert.equal(await step("poll"), "1\t*\tmenu: rotated");
    writeFileSync(path, "2026-12-07T00:00:02.000Z W menu[3] rewritten\n");
    assert.equal(await step("poll"), "1\t*\tmenu: rewritten", "a rewrite in place");
    rmSync(path);
    assert.equal(await step("poll"), "1\t*\tAll mods");
  } finally {
    const exited = new Promise((done) => p.once("exit", done));
    p.stdin.end();
    if (p.exitCode === null && p.signalCode === null) await exited;
  }
});

test("a refresh draws only when the screen changes: an info line on Home is not drawn, an error or a warning on Logs is", async () => {
  const r = root();
  const log = join(r, "data/tinkerglass/log/tinkerglass.log");
  writeFileSync(log, "2026-12-07T00:00:00.000Z I menu[3] first\n");
  const text = join(mkdtempSync(join(TMP, "text-")), "screens.txt");
  const p = spawn(join(TMP, "render"), [], {
    env: { ...process.env, TG_ROOT: r, TG_UI_FONTS: join(REPO, "device/lib/ui/font"), TG_UI_TEXT: text },
  });
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  const drawn = () => readFileSync(text, "utf8").split("\n").filter((l) => l.startsWith("screen\t")).length;
  async function step(cmd: string, append?: string) {
    if (append) appendFileSync(log, append);
    p.stdin.write(`${cmd}\n`);
    await lines.next();
    return drawn();
  }
  try {
    assert.equal(await step("poll"), 1, "idle: the first frame only");
    assert.equal(await step("poll", "2026-12-07T00:00:01.000Z I menu[3] info\n"), 1, "an info line does not show on Home");
    assert.equal(await step("poll", "2026-12-07T00:00:02.000Z E menu[3] broke\n"), 2, "an error shows in RECENT ERRORS");
    assert.equal(await step("poll"), 2);
    assert.equal(await step("down"), 3, "a key draws");
    assert.equal(await step("down"), 4, "on Logs");
    assert.equal(await step("poll"), 4);
    assert.equal(await step("poll", "2026-12-07T00:00:03.000Z I menu[3] another\n"), 4, "Logs starts at warnings + errors");
    assert.equal(await step("poll", "2026-12-07T00:00:04.000Z W menu[3] careful\n"), 5, "Logs shows the warning");
  } finally {
    const exited = new Promise((done) => p.once("exit", done));
    p.stdin.end();
    if (p.exitCode === null && p.signalCode === null) await exited;
  }
});

test("the last category and its row come back on the next open", () => {
  const r = withMenu();
  run(r, `${RAIL},DOWN,DOWN,BACK,BACK`);
  assert.match(readFileSync(remember(r), "utf8"), /^1 1 /, "Mods, on the rail, in this layout");
  const again = screens(r, "OK", true);
  assert.deepEqual([again[0].title, again[0].content], ["Mods", false]);
  assert.equal(again[1].items.find((i) => i.sel)?.label, "Stream");
  writeFileSync(remember(r), "1 1 0 99999 0 0\n");
  const far = screens(r, "OK,LEFT,BACK", true);
  assert.ok(!far[0].content, "it opens on the rail");
  assert.equal(far[1].items.find((i) => i.sel)?.label, "Stream", "an out-of-range cursor clamps to the last row");
  writeFileSync(remember(r), "2 0 0 0 1 0 0\n");
  assert.equal(screens(r, "", true)[0].title, "Home", "the layout with Apps and Settings is not restored: its tabs moved");
});

test("only pages with staged fields have an Apply bar", () => {
  assert.equal(of(last(root(undefined, bundle(tones)), `${RAIL},OK`), K.BAR).length, 0);
  assert.deepEqual(of(last(root(), `${RAIL},OK,RIGHT`), K.BAR).map((i) => [i.label, i.value]), [["Apply changes", "1"]]);
});

test("a crowded tail keeps the latest errors, across midnight and source boundaries", () => {
  const r = withMenu();
  const old = "2026-12-06T23:59:59.900Z E old[1] yesterday\n";
  writeFileSync(join(r, "data/tinkerglass/log/tinkerglass.log"), old.repeat(20));
  writeFileSync(join(runDir(r, "stream"), "bridge.log"), "ok\n".repeat(15000) +
    "2026-12-07T00:00:00.100Z E bridge[2] first today\n2026-12-07T00:00:00.900Z E bridge[2] second today\n");
  const home = last(r, "OK");
  assert.deepEqual(of(home, K.ALERT).map((i) => i.label), ["bridge  ·  second today", "bridge  ·  first today"]);
  const logs = last(r, "OK,DOWN,OK");
  assert.equal(logs.items.find((i) => i.sel)?.label, "bridge: first today", "the second error opens its own row, not just its source");
});

test("a slider can cross zero and saturate at either 32-bit bound", () => {
  const wide = validateManifest({ ...level, config: {
    volume: { ...level.config!.volume, default: 2147483640, min: -2147483648, max: 2147483647, step: 2147483647 },
  } });
  const r = root(undefined, bundle(wide));
  run(r, `${RAIL},OK,RIGHT,EXIT`);
  assert.equal(conf(r, "level"), "volume=2147483647\n");
  run(r, `${RAIL},OK,LEFT,LEFT,LEFT,EXIT`);
  assert.equal(conf(r, "level"), "volume=-2147483648\n");
});
