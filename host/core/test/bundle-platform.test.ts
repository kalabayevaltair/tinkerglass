// A bundle is used only for the goggles it was built for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { bundleFileName, readBundle, requireBundleFor, type Bundle } from "../src/bundle.ts";
import { device, firmwareInfo, KNOWN_PLATFORMS, platformName } from "../src/contract.ts";
import { backendOf } from "../src/backend.ts";
import type { Device } from "../src/device.ts";

const bundle = (platform?: string): Bundle => ({ source: "local", files: new Map(),
  meta: { schema: 2, name: "tinkerglass", version: "1.0.0", sdk: device.sdk, ...(platform ? { platform } : {}), runtime: { files: [] }, mods: [] } });

test("each platform's bundle has its own file name; the Goggles 3's is the plain one", () => {
  assert.equal(bundleFileName("zv902"), "tinkerglass.zip");
  assert.equal(bundleFileName("zv300"), "tinkerglass-zv300.zip");
  assert.equal(bundleFileName("zv902", "0.5.0"), "tinkerglass-0.5.0.zip");
  assert.equal(bundleFileName("zv300", "0.5.0"), "tinkerglass-0.5.0-zv300.zip");
  assert.equal(new Set(KNOWN_PLATFORMS.map((p) => bundleFileName(p))).size, KNOWN_PLATFORMS.length);
});

test("a bundle for other goggles is refused by name; one that names none passes", () => {
  requireBundleFor(bundle("zv300"), "zv300");
  requireBundleFor(bundle(), "zv300");
  assert.throws(() => requireBundleFor(bundle("zv902"), "zv300"), new RegExp(`build is for ${platformName("zv902")}, the goggles are ${platformName("zv300")}`));
});

test("a bundle that names unknown goggles is refused: the name becomes part of a file name", async () => {
  const zip = (platform?: string) => zipSync({ "bundle.json": strToU8(JSON.stringify(bundle(platform).meta)) });
  for (const platform of [undefined, ...KNOWN_PLATFORMS]) await readBundle(zip(platform), "local");
  for (const platform of ["../../out/release", "zv999"]) await assert.rejects(readBundle(zip(platform), "local"), /does not know/);
});

test("an install of the wrong model's bundle stops before it touches the goggles", async () => {
  for (const [ours, theirs, version] of [["zv902", "zv300", "01.00.1600"], ["zv300", "zv902", "01.00.0900"]]) {
    const firmware = firmwareInfo(version, ours), touched: string[] = [];
    const dev: Device = { label: "fake", firmware, permissive: true,
      async sh(cmd) { touched.push(cmd); return { out: "", code: 0 }; }, async push(p) { touched.push(p); }, async pull(p) { touched.push(p); return new Uint8Array(); } };
    await assert.rejects(backendOf(firmware).install(dev, bundle(theirs), { mods: [], bootStart: false },
      { firmware, target: "vendor", log: () => {}, service: async () => { throw new Error("opened the service channel"); } }), /this tinkerglass build is for/);
    assert.deepEqual(touched, [], ours);
  }
});
