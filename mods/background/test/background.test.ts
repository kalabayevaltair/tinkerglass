// The background mod: the shipped preset pictures (assets/*.jpg, checked with an independent
// decoder, jpeg.ts; the web app shows the same files), the choice from the settings (choice.h) and the
// settings schema.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hostC } from "../../../host/testing.ts";
import { fileURLToPath } from "node:url";
import type { BundleMod } from "../../../host/core/src/bundle.ts";
import { validateManifest } from "../../../host/core/src/mod/manifest.ts";
import { settingsText } from "../../../host/core/src/plan.ts";
import { buildDriver } from "./driver.ts";
import { decodeJpeg, type Jpeg } from "./jpeg.ts";
import { tmpDir } from "../../../host/leftovers.ts";

const { after, before, test } = hostC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("background-");
let run: ReturnType<typeof buildDriver>;
before(() => { run = buildDriver(TMP); });
after(() => rmSync(TMP, { recursive: true, force: true }));

const manifest = validateManifest(JSON.parse(readFileSync(resolve(HERE, "../mod.json"), "utf8")));
const W = 1920, H = 1080;
const ASSETS = resolve(HERE, "../assets");

const presets = () => run(["presets"])[0].map((l) => l.split("\t") as [string, string]);
const loaded = new Map<string, { jpeg: Buffer; decoded: Jpeg }>();
function load(slug: string) {
  if (!loaded.has(slug)) {
    const jpeg = readFileSync(join(ASSETS, `${slug}.jpg`));
    loaded.set(slug, { jpeg, decoded: decodeJpeg(jpeg) });
  }
  return loaded.get(slug)!;
}
const luma = (a: Uint8Array, i: number) => 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];

test("the presets are mod.json's choices, tinkerglass first and the default; mine and DJI's last", () => {
  const f = manifest.config!.picture;
  assert.deepEqual(f.options, [...presets().map(([n]) => n), "My picture", "DJI picture"]);
  assert.equal(f.default, "tinkerglass");
  assert.equal(presets()[0][0], "tinkerglass");
  assert.ok(f.live, "the mod shows a new choice at once (the bitmap's Reload on the UI thread): no reload");
  assert.deepEqual(Object.keys(manifest.config!), ["picture"], "DJI's screensaver stays as it is");
});

test("the settings app gets the picture choice", () => {
  assert.equal(settingsText([{ manifest, files: [] } as BundleMod]), [
    "tinkerglass-settings\t1",
    "mod\tbackground\tBackground",
    "enum\tbackground\tpicture\ttinkerglass\tBackground\ttinkerglass|Aurora|Stars|Contours|My picture|DJI picture",
    "live\tbackground\tpicture",
  ].join("\n") + "\n");
});

test("the mod ships its pictures as assets and compiles no generator", () => {
  assert.deepEqual(manifest.build!.preload!.src, ["background.c"]);
  assert.deepEqual(manifest.assets, ["assets/*.jpg"]);
  const files = presets().map(([, slug]) => `${slug}.jpg`).sort();
  assert.deepEqual(readdirSync(ASSETS).sort(), files, "one picture per preset, nothing else");
});

test("every preset is a 1920x1080 baseline JPEG built like DJI's own pictures, and small", () => {
  for (const [name, slug] of presets()) {
    const { jpeg, decoded: j } = load(slug);
    assert.deepEqual([j.width, j.height], [W, H], name);
    assert.deepEqual(j.markers, ["SOI", "APP0", "DQT", "DQT", "SOF0", "DHT", "DHT", "DHT", "DHT", "SOS", "EOI"], name);
    assert.deepEqual(j.components, [{ id: 1, sampling: 0x11, table: 0 }, { id: 2, sampling: 0x11, table: 1 }, { id: 3, sampling: 0x11, table: 1 }]);
    assert.deepEqual(j.tables, { "00": 12, "10": 162, "01": 12, "11": 162 }, `${name}: the standard Huffman tables`);
    assert.ok(jpeg.length > 20_000 && jpeg.length < 200_000, `${name}: ${jpeg.length} bytes`);
  }
});

test("dark and calm: white menu text stays readable on every preset", () => {
  // where DJI's home screen draws text straight on the picture (1920x1080): the menu column
  // on the left, the status at the top right, the status bar along the bottom, notifications
  const REGIONS = { menu: [60, 160, 360, 940], status: [1500, 150, 1880, 260], bar: [1250, 940, 1900, 1050], note: [1300, 700, 1800, 900] };
  for (const [name, slug] of presets()) {
    const raw = load(slug).decoded.rgb;
    let sum = 0;
    for (let i = 0; i < raw.length; i += 3) sum += luma(raw, i);
    assert.ok(sum / (W * H) < 40, `${name}: mean luma ${(sum / (W * H)).toFixed(1)} (dark draws little power)`);
    for (const [where, [x0, y0, x1, y1]] of Object.entries(REGIONS)) {
      const v: number[] = [];
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) v.push(luma(raw, (y * W + x) * 3));
      v.sort((a, b) => a - b);
      const mean = v.reduce((a, b) => a + b, 0) / v.length, p99 = v[Math.floor(v.length * 0.99)];
      assert.ok(mean < 55, `${name} behind the ${where}: mean luma ${mean.toFixed(1)}`);
      assert.ok(p99 < 80, `${name} behind the ${where}: 99th percentile ${p99.toFixed(0)}`);
    }
  }
});

test("choice: a preset, my picture or DJI's; unknown values fall back to the defaults", () => {
  const decide = (picture: string, enabled: string, mine: boolean) => run(["decide", picture, enabled, mine ? "1" : "0"])[0][0];
  for (const [name, slug] of presets()) assert.equal(decide(name, "-", false), slug);
  assert.equal(decide("-", "-", false), "tinkerglass", "nothing set: the tinkerglass default");
  assert.equal(decide("Nebula", "-", true), "tinkerglass", "unknown values");
  assert.equal(decide("aurora", "-", false), "tinkerglass", "names match exactly");
  assert.equal(decide("My picture", "-", true), "mine");
  assert.equal(decide("My picture", "-", false), "stock", "no picture uploaded: DJI's");
  assert.equal(decide("DJI picture", "-", true), "stock");
});

test("choice: settings from mod 2.x keep showing what they showed", () => {
  const decide = (enabled: string, mine: boolean) => run(["decide", "-", enabled, mine ? "1" : "0"])[0][0];
  assert.equal(decide("1", true), "mine", "an uploaded picture");
  assert.equal(decide("-", true), "mine");
  assert.equal(decide("0", true), "stock", "background off");
  assert.equal(decide("1", false), "tinkerglass", "never uploaded: the new default");
});

test("a preset's file is assets/<slug>.jpg below the mod's installed files", () => {
  for (const [name, slug] of presets()) {
    assert.equal(slug, name.toLowerCase(), "the web panel finds the picture by the lower case name");
    assert.equal(run(["path", name, "/vendor/x/mods/background"])[0][0], `/vendor/x/mods/background/assets/${slug}.jpg`);
  }
});

test("the mod looks for the uploaded picture under the name the app stores it, on every platform", () => {
  const source = readFileSync(resolve(HERE, "../background.c"), "utf8");
  assert.equal(/^#define MINE "(.+)"$/m.exec(source)?.[1], manifest.data!.image.file);
});
