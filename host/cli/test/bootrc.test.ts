// boot.rc repeats the contract's USB mode values; tg dev build refuses a drift.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import device from "../../../contract/device.json" with { type: "json" };
import { firmwareInfo } from "../../core/src/contract.ts";
import { checkBootRc, checkFlatBootRc } from "../src/build.ts";

const rc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../device/runtime/boot/boot.rc"), "utf8");
const flatRc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../device/runtime/boot/boot.flat.rc"), "utf8");

test("boot.rc matches contract usb.*", () => {
  assert.doesNotThrow(() => checkBootRc(rc));
});

test("a renamed function in boot.rc fails the check", () => {
  assert.throws(() => checkBootRc(rc.replaceAll("tgc1", "tgx1")), /tgc1/);
});

const flat = firmwareInfo(null, "zv300").flat!;
test("boot.flat.rc matches the N3 contract boot files and trigger property", () => {
  assert.doesNotThrow(() => checkFlatBootRc(flatRc, flat));
  assert.throws(() => checkFlatBootRc(flatRc.replaceAll("/vendor/tg_bootstrap.so", "/vendor/other.so"), flat), /tg_bootstrap/);
  assert.throws(() => checkFlatBootRc(flatRc.replaceAll("dji.tinkerglass.boot", "dji.other.boot"), flat), /dji\.tinkerglass\.boot/);
});

/** The interface number each linked function gets: links in f-order, interfaces counted per function. */
function interfaces(): Map<string, number> {
  const links = [...rc.matchAll(/functions\/(\S+) \S+\/configs\/c\.1\/f(\d+)/g)].map((m) => [m[1], Number(m[2])] as const);
  const iface = new Map<string, number>(), counts = new Map<string, number>([["rndis.0", 2]]);
  let n = 0;
  for (const [fn] of links.sort((a, b) => a[1] - b[1])) { iface.set(fn, n); n += counts.get(fn) ?? 1; }
  return iface;
}

test("boot.rc keeps interfaces 0-4 as in DJI's stock mode", () => {
  const iface = interfaces();
  assert.deepEqual(["rndis.0", "mass_storage.0", "ffs.bulk", "ffs.bulk4"].map((f) => iface.get(f)), [0, 2, 3, 4]);
});

test("boot.rc never links a function with endpoints onto interfaces 5-7 (DJI Assistant's driver claims them)", () => {
  const iface = interfaces();
  const p = device.usb.placeholders;
  assert.deepEqual([p.if5, p.if6, p.if7].map((f) => iface.get(`ffs.${f}`)), [5, 6, 7]);
  for (const f of Object.values(device.usb.functions)) {
    const i = iface.get(`ffs.${f}`);
    assert.ok(i !== undefined && i > 7, `ffs.${f} is interface ${i}`);
  }
  assert.equal(iface.size, 10);
});

test("the none action removes every link DJI's own none action leaves (f9 and up)", () => {
  const none = rc.slice(rc.indexOf("on property:sys.usb.config=none"));
  const block = none.slice(0, none.indexOf("\n\n"));
  const max = Math.max(...[...rc.matchAll(/configs\/c\.1\/f(\d+)\n/g)].map((m) => Number(m[1])));
  for (let f = 9; f <= max; f++) assert.ok(block.includes(`configs/c.1/f${f}\n`), `f${f} stays linked after none`);
});

test("the mode name contains mass_storage (DJI's vold exports the SD card only then)", () => {
  assert.ok(device.usb.config_mode.includes("mass_storage"));
});
