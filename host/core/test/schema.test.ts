import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";
import { discoverMods } from "../../cli/src/build.ts";
import { generateValidators, VALIDATORS_PATH } from "../../cli/src/genschema.ts";
import { BUNDLE_SCHEMA, readBundle, sha256Hex } from "../src/bundle.ts";
import { device } from "../src/contract.ts";
import { validateMod, validateRelease } from "../src/gen/validators.js";
import { settingShown, validateManifest } from "../src/mod/manifest.ts";
import { readModRelease, sdkCompatible, writeModRelease, type ModReleaseMeta } from "../src/mod/release.ts";
import { validateModSchema, validateReleaseSchema } from "../src/schema.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const manifest = {
  schema: 3, id: "example", name: "Example", version: "1.0.0", summary: "Example",
  sdk: "^1.0.0", platforms: { zv902: "*" }, build: { preload: { src: ["main.c"] } },
};

test("standalone validators match the schemas and contain no dynamic evaluation", () => {
  const generated = readFileSync(join(root, VALIDATORS_PATH), "utf8");
  assert.equal(generated, generateValidators(root), "run tg dev schema");
  assert.doesNotMatch(generated, /\brequire\(|\bnew Function\b/);
});

test("schema rejects malformed manifest fields while preserving semantic checks", () => {
  assert.equal(validateManifest({ ...manifest, extra: true }).id, "example");
  assert.doesNotThrow(() => validateModSchema(manifest));
  for (const [patch, path] of [
    [{ build: { preload: { src: 1 } } }, /\/build\/preload\/src/],
    [{ build: { ...manifest.build, images: { "radio.bin": { src: "a.c", ld: "a.ld", max: 0 } } } }, /\/build\/images\/radio.bin\/max/],
    [{ build: { ...manifest.build, images: { "radio.bin": { src: "../a.c", ld: "a.ld", max: 1 } } } }, /\/build\/images\/radio.bin\/src/],
    [{ build: { ...manifest.build, images: { "../radio": { src: "a.c", ld: "a.ld", max: 1 } } } }, /\/build\/images/],
    [{ images: ["../outside.png"] }, /\/images\/0/],
    [{ images: ["screenshots/one.png", "screenshots/one.png"] }, /images: duplicate path/],
    [{ config: { enabled: { type: "bool", label: "Enabled", default: 0 } } }, /\/config\/enabled\/default/],
    [{ links: { companions: [{ label: "site" }] } }, /\/links\/companions\/0/],
    [{ authors: [{ name: "A", website: "https://example.org/%zz" }] }, /\/authors\/0\/website/],
  ] as const) {
    assert.throws(() => validateManifest({ ...manifest, ...patch }, "example/mod.json"), path);
  }
  assert.throws(() => validateManifest({ ...manifest, images: ["screenshots/readme.txt"] }), /supported image format/);
  assert.throws(() => validateManifest({ ...manifest, images: ["screenshots/file.constructor"] }), /supported image format/);
  const invalidRange = { ...manifest, sdk: "not a range" };
  assert.equal(validateMod(invalidRange), true);
  assert.throws(() => validateManifest(invalidRange), /sdk must be a SemVer range/);
  const missingBin = { ...manifest, menu: [{ label: "Run", run: "missing" }] };
  assert.equal(validateMod(missingBin), true);
  assert.throws(() => validateManifest(missingBin), /unknown binary/);
  const invalidUrl = { ...manifest, authors: [{ name: "A", website: "https://example.org:invalid" }] };
  assert.equal(validateMod(invalidUrl), true);
  assert.throws(() => validateManifest(invalidUrl), /author website/);
  const badDefault = { ...manifest, config: { choice: { type: "enum", label: "Choice", default: "c", options: ["a", "b"] } } };
  assert.equal(validateMod(badDefault), true);
  assert.throws(() => validateManifest(badDefault), /default not in options/);
  const longLabel = { ...manifest, config: { enabled: { type: "bool", label: "\u{1f600}".repeat(31), default: true } } };
  assert.equal(validateMod(longLabel), true);
  assert.throws(() => validateManifest(longLabel), /bad label/);
  const legacy = { schema: 2, id: "legacy", name: "Legacy", version: "old", summary: "s",
    build: { preload: { src: [] } }, conflicts: ["old-name"] };
  assert.throws(() => validateManifest(legacy), /\/conflicts\/0/);
});

test("a setting's when names other bool, enum or int settings of the mod, with values they can hold", () => {
  const config = {
    mode: { type: "enum", label: "Mode", default: "ap", options: ["ap", "join"] },
    fast: { type: "bool", label: "Fast", default: true },
    level: { type: "int", label: "Level", default: 5, min: 1, max: 9 },
    name: { type: "string", label: "Name", default: "" },
  };
  const withWhen = (when: unknown) =>
    ({ ...manifest, config: { ...config, extra: { type: "bool", label: "Extra", default: false, when } } });
  const good = validateManifest(withWhen({ mode: "ap", fast: [true], level: [5, 9] }));
  const extra = good.config!.extra;
  assert.equal(settingShown(good.config!, extra, {}), true, "defaults count");
  assert.equal(settingShown(good.config!, extra, { mode: "join" }), false);
  assert.equal(settingShown(good.config!, extra, { level: 1 }), false);
  for (const [when, error] of [
    [{}, /\/config\/extra\/when/],
    [{ mode: [] }, /\/config\/extra\/when/],
    [{ mode: "ap", fast: true, level: 1, extra: true, name: "x" }, /\/config\/extra\/when/],
    [{ missing: "ap" }, /config extra: when needs .* not missing/],
    [{ extra: true }, /config extra: when needs .* not extra/],
    [{ name: "x" }, /config extra: when needs .* not name/],
    [{ mode: "both" }, /when mode "both" is not a value of mode/],
    [{ fast: "1" }, /when fast "1" is not a value of fast/],
    [{ level: 10 }, /when level 10 is not a value of level/],
    [{ level: [2, 2.5] }, /\/config\/extra\/when\/level/],
  ] as const) assert.throws(() => validateManifest(withWhen(when)), error, JSON.stringify(when));
});

test("build discovery and bundle reader reject schema-invalid manifests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-schema-"));
  try {
    mkdirSync(join(dir, "device/core/example"), { recursive: true });
    const invalid = { ...manifest, build: { preload: { src: 42 } } };
    writeFileSync(join(dir, "device/core/example/mod.json"), JSON.stringify({ ...invalid, schema: 2, id: "core.example" }));
    assert.throws(() => discoverMods(dir), /device\/core\/example\/mod\.json.*\/build\/preload\/src/);
    for (const json of [false, true]) {
      const args = [join(root, "host/cli/src/main.ts"), "dev", "proto-mod",
        `--dir=${join(dir, "device/core/example")}`, ...(json ? ["--json"] : [])];
      const cli = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(cli.status, 1, cli.stderr);
      const message = json ? JSON.parse(cli.stdout).error : cli.stdout;
      assert.match(message, /example.*\/build\/preload\/src.*must be array/);
    }
    const bundle = { schema: BUNDLE_SCHEMA, name: "tinkerglass", sdk: device.sdk, version: "1",
      runtime: { files: [] }, mods: [{ manifest: invalid, files: [] }] };
    const zip = zipSync({ "bundle.json": strToU8(JSON.stringify(bundle)) });
    await assert.rejects(readBundle(zip, "local"), /bundle mod example.*\/build\/preload\/src/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function releaseFixture() {
  const data = strToU8("library");
  const panelData = strToU8("panel");
  const file = { path: "mods/example/example.so", size: data.length, sha256: await sha256Hex(data),
    mode: "0644" as const, label: "lib" as const };
  const panelFile = { path: "index.html", size: panelData.length, sha256: await sha256Hex(panelData) };
  const meta: ModReleaseMeta = { schema: 1, sdk: device.sdk,
    manifest: validateManifest({ ...manifest, web: { panel: "web/Panel.svelte" } }),
    files: [file], panel: { entry: "index.html", files: [panelFile] } };
  return { meta, files: new Map([[file.path, data]]), panel: new Map([[panelFile.path, panelData]]) };
}

test("release schema and semantic archive checks both apply", async () => {
  const { meta, files, panel } = await releaseFixture();
  const read = (value: ModReleaseMeta, contents = files, panelContents = panel) =>
    readModRelease(writeModRelease(value, contents, panelContents), "v1.0.0");
  const result = await read(meta);
  assert.doesNotThrow(() => validateReleaseSchema(meta));
  assert.equal(result.meta.manifest.id, "example");
  assert.equal(result.panel.size, 1);
  for (const invalid of [{ ...meta, schema: 2 }, { ...meta, schema: undefined }]) {
    const zip = zipSync({ "release.json": strToU8(JSON.stringify(invalid)) });
    await assert.rejects(readModRelease(zip), /release\.json:.*schema/);
  }
  const invalidManifest = { ...meta, manifest: { ...manifest, web: { panel: "web/Panel.svelte" },
    build: { preload: { src: 1 } } } };
  assert.equal(validateRelease(invalidManifest), false);
  const malformed = zipSync({ "release.json": strToU8(JSON.stringify(invalidManifest)) });
  await assert.rejects(readModRelease(malformed), /release\.json.*\/manifest\/build\/preload\/src/);
  const invalidMode = { ...meta, files: [{ ...meta.files[0], mode: "0755" as const }] };
  assert.equal(validateRelease(invalidMode), false);
  await assert.rejects(read(invalidMode), /release\.json.*\/files\/0/);
  const wrongSdk = { ...meta, sdk: "99.0.0" };
  assert.equal(validateRelease(wrongSdk), true);
  await assert.rejects(read(wrongSdk), /release\.json: SDK 99\.0\.0 is not compatible/);
  const missingEntry = { ...meta, panel: { ...meta.panel!, entry: "missing.html" } };
  assert.equal(validateRelease(missingEntry), true);
  await assert.rejects(read(missingEntry), /panel entry missing/);
  await assert.rejects(read(meta, new Map([[meta.files[0].path, strToU8("tampered")]])), /hash mismatch/);
  await assert.rejects(readModRelease(writeModRelease(meta, files, panel), "v2.0.0"), /release tag/);
  const noPanel = { ...meta, panel: undefined };
  assert.equal(validateRelease(noPanel), false);
  const unexpectedPanel = { ...meta, manifest };
  assert.throws(() => validateReleaseSchema(unexpectedPanel), /release\.json: \/panel is not allowed/);
});

test("standalone releases package screenshot bytes in manifest order", async () => {
  const imagePaths = ["screenshots/front.png", "screenshots/menu.webp"];
  const imageData = new Map([
    [imagePaths[0], strToU8("front image")],
    [imagePaths[1], strToU8("menu image")],
  ]);
  const library = strToU8("library");
  const libraryPath = "mods/example/example.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk,
    manifest: validateManifest({ ...manifest, images: imagePaths }),
    files: [{ path: libraryPath, size: library.length, sha256: await sha256Hex(library), mode: "0644", label: "lib" }],
  };
  const files = new Map([[libraryPath, library]]);
  const read = (images: Map<string, Uint8Array>) =>
    readModRelease(writeModRelease(meta, files, undefined, images));
  const result = await read(imageData);
  assert.deepEqual([...result.images.keys()], imagePaths);
  assert.deepEqual([...result.images], [...imageData]);
  await assert.rejects(read(new Map([[imagePaths[0], imageData.get(imagePaths[0])!]])), /release image missing/);
  await assert.rejects(read(new Map([...imageData, ["screenshots/extra.png", strToU8("extra")]])), /unlisted archive entry/);
});

test("a release loads with the same SDK major, no newer than the app's", async () => {
  assert.ok(sdkCompatible("1.0.0", "1.1.0"));
  assert.ok(sdkCompatible("1.1.0", "1.1.0"));
  assert.ok(sdkCompatible("1.0.9", "1.1.0"));
  assert.ok(!sdkCompatible("1.2.0", "1.1.0"));
  assert.ok(!sdkCompatible("1.1.1", "1.1.0"));
  assert.ok(sdkCompatible("2.0.0", "2.1.0"));
  assert.ok(!sdkCompatible("1.1.0", "2.1.0"));
  assert.ok(!sdkCompatible("0.9.0", "1.1.0"));
  assert.ok(!sdkCompatible("1.0", "1.1.0"));
  const { meta, files, panel } = await releaseFixture();
  const older = `${device.sdk.split(".")[0]}.0.0`;
  const r = await readModRelease(writeModRelease({ ...meta, sdk: older }, files, panel), "v1.0.0");
  assert.equal(r.meta.sdk, older);
  const [ma, mi] = device.sdk.split(".").map(Number);
  await assert.rejects(readModRelease(writeModRelease({ ...meta, sdk: `${ma}.${mi + 1}.0` }, files, panel)), /is not compatible/);
  await assert.rejects(readModRelease(writeModRelease({ ...meta, sdk: `${ma + 1}.0.0` }, files, panel)), /is not compatible/);
});

test("release inflation enforces decoded size even when ZIP metadata lies", async () => {
  const zip = zipSync({ "release.json": new Uint8Array(device.limits.ram_bytes + 1) });
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let offset = 0; offset <= zip.length - 4; offset++) {
    const signature = view.getUint32(offset, true);
    if (signature === 0x04034b50) view.setUint32(offset + 22, 0, true);
    if (signature === 0x02014b50) view.setUint32(offset + 24, 0, true);
  }
  await assert.rejects(readModRelease(zip), /mod archive exceeds unpacked limits/);
});
