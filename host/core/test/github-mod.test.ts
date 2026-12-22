import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { sha256Hex, type Bundle } from "../src/bundle.ts";
import { device } from "../src/contract.ts";
import { fetchPublicMod } from "../src/github-mod.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { composeMods } from "../src/mod/compose.ts";
import { MOD_RELEASE_ASSET, modReleaseAsset, platformManifests, readModRelease, writeModRelease, type ModReleaseMeta } from "../src/mod/release.ts";
import { githubModSource } from "../src/mod/source.ts";
import { makePlan } from "../src/plan.ts";

test("downloads and verifies the latest public GitHub release", async () => {
  const file = new TextEncoder().encode("library");
  const path = "mods/alpha/alpha.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: "1.0.0",
    manifest: validateManifest({
      schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
      platforms: { zv902: "1.0.1600" },
      sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
    }),
    files: [{ path, size: file.length, sha256: await sha256Hex(file), mode: "0644", label: "lib" }],
  };
  const archive = writeModRelease(meta, new Map([[path, file]]));
  const release = {
    id: 21, url: "https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/21",
    tag_name: "v1.0.0", draft: false, prerelease: false,
    assets: [
      { id: 42, name: MOD_RELEASE_ASSET, state: "uploaded", size: archive.length, digest: `sha256:${await sha256Hex(archive)}` },
    ],
  };
  const source = githubModSource("https://github.com/owner/tinkerglass-mod-alpha");
  let topics = ["tinkerglass-mod"];
  let requests: string[] = [];
  const mock: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    assert.equal(init?.credentials, "omit");
    if (url === "https://api.github.com/repos/owner/tinkerglass-mod-alpha")
      return Response.json({ topics });
    if (url.startsWith("https://api.github.com/")) return Response.json(release);
    return new Response(archive);
  };
  const result = await fetchPublicMod(source, mock);
  assert.equal(result.assetId, 42);
  assert.equal(result.mod.meta.manifest.id, "alpha");
  const platform: Bundle = {
    meta: { schema: 1, name: "tinkerglass", version: "0.1.1", sdk: device.sdk, runtime: { files: [] }, mods: [] },
    files: new Map(), source: "official",
  };
  const composed = await composeMods(platform, [result]);
  const plan = await makePlan(composed, { mods: ["alpha"], bootStart: false }, null);
  const provenance = plan.files.find((f) => f.path === "mods/alpha/release.json");
  assert.ok(provenance);
  assert.match(new TextDecoder().decode(provenance.data), /"source":"https:\/\/github.com\/owner\/tinkerglass-mod-alpha"/);
  assert.match(plan.index, /^file mods\/alpha\/release\.json /m);
  await assert.rejects(composeMods(platform, [result, result]), /duplicate mod id/);
  await assert.rejects(composeMods(platform, [{ ...result, digest: "0".repeat(64) }]), /digest changed/);
  assert.deepEqual(requests, [
    "https://api.github.com/repos/owner/tinkerglass-mod-alpha",
    "https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/latest",
    "https://github.com/owner/tinkerglass-mod-alpha/releases/download/v1.0.0/tinkerglass-mod.zip",
  ]);
  requests = [];
  await fetchPublicMod(source, mock, "v1.0.0");
  assert.equal(requests[1], "https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/tags/v1.0.0");
  for (const missing of [[], ["tinkerglass-mod-example"]]) {
    topics = missing;
    requests = [];
    await assert.rejects(fetchPublicMod(source, mock), /not a tinkerglass mod repository: add the "tinkerglass-mod" topic/);
    assert.deepEqual(requests, ["https://api.github.com/repos/owner/tinkerglass-mod-alpha"]);
  }
  topics = ["tinkerglass-mod"];
  await assert.rejects(fetchPublicMod(source, mock, "v1.0.1"), /tag changed/);
  release.assets[0].digest = `sha256:${"0".repeat(64)}`;
  await assert.rejects(fetchPublicMod(source, mock), /digest mismatch/);
  release.assets[0].digest = `sha256:${await sha256Hex(archive)}`;
  release.prerelease = true;
  await assert.rejects(fetchPublicMod(source, mock), /stable release/);
  release.prerelease = false;
  release.tag_name = "v1.0.0-rc.1";
  await assert.rejects(fetchPublicMod(source, mock), /prerelease SemVer/);
  release.tag_name = "v1.0.0";
  release.url = "https://api.github.com/repos/other/tinkerglass-mod-alpha/releases/21";
  await assert.rejects(fetchPublicMod(source, mock), /confirm the new source/);
  requests = [];
  await assert.rejects(fetchPublicMod(source, async () => new Response("", { status: 404 })), /HTTP 404/);
  assert.deepEqual(requests, []);
});

test("release rejects stored entries with forged unpacked sizes", async () => {
  const data = strToU8("library");
  const path = "mods/alpha/alpha.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk,
    manifest: validateManifest({
      schema: 3, id: "alpha", name: "alpha", version: "1.0.0", summary: "test",
      platforms: { zv902: "1.0.1600" },
      sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
    }),
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  const archive = zipSync({ "release.json": strToU8(JSON.stringify(meta)), [`files/${path}`]: data }, { level: 0 });
  await readModRelease(archive, "v1.0.0");
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const end = archive.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  const central = view.getUint32(end + 16, true);
  assert.equal(view.getUint32(central, true), 0x02014b50);
  view.setUint32(central + 24, 0, true);
  await assert.rejects(readModRelease(archive, "v1.0.0"), /invalid archive entry sizes/);
});

test("release rejects archives claiming more compressed data than they contain", async () => {
  const archive = zipSync({ "release.json": strToU8("{}"), "files/alpha": strToU8("data") }, { level: 0 });
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let central = view.getUint32(archive.length - 22 + 16, true);
  for (let i = 0; i < 2; i++) {
    assert.equal(view.getUint32(central, true), 0x02014b50);
    const claimed = Math.floor(archive.length / 2) + 1;
    view.setUint32(central + 20, claimed, true);
    view.setUint32(central + 24, claimed, true);
    central += 46 + view.getUint16(central + 28, true) + view.getUint16(central + 30, true) + view.getUint16(central + 32, true);
  }
  await assert.rejects(readModRelease(archive, "v1.0.0"), /invalid archive entry sizes/);
});

test("a mod for two goggles models gets two archives, and each names its own model only", () => {
  const manifest = validateManifest({
    schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600", zv300: "1.0.900" }, sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
  });
  const targets = platformManifests(manifest);
  assert.deepEqual(targets.map((target) => [modReleaseAsset(target.platform), target.manifest.schema === 3 && target.manifest.platforms]),
    [["tinkerglass-mod.zip", { zv902: "1.0.1600" }], ["tinkerglass-mod-zv300.zip", { zv300: "1.0.900" }]]);
  assert.deepEqual(platformManifests(manifest, "zv300").map(({ platform }) => platform), ["zv300"]);
  assert.throws(() => platformManifests(manifest, "za530"), /does not list platform za530/);
  assert.throws(() => platformManifests({ ...manifest, platforms: { za530: "1.0.0" } } as never), /cannot build for/);
});

test("a direct download takes the archive for the goggles, or the one with the digest asked for", async () => {
  const archives = new Map<string, { id: number; archive: Uint8Array }>();
  for (const [i, platform] of ["zv902", "zv300"].entries()) {
    const file = new TextEncoder().encode(platform);
    const meta: ModReleaseMeta = {
      schema: 1, sdk: "1.0.0",
      manifest: validateManifest({ schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
        platforms: { [platform]: "1.0.900" }, sdk: "^1.0.0", build: { preload: { src: ["main.c"] } } }),
      files: [{ path: "mods/alpha/alpha.so", size: file.length, sha256: await sha256Hex(file), mode: "0644", label: "lib" }],
    };
    archives.set(modReleaseAsset(platform), { id: 42 + i, archive: writeModRelease(meta, new Map([["mods/alpha/alpha.so", file]])) });
  }
  const assets = await Promise.all([...archives].map(async ([name, { id, archive }]) =>
    ({ id, name, state: "uploaded", size: archive.length, digest: `sha256:${await sha256Hex(archive)}` })));
  let listed = assets;
  const mock: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/tinkerglass-mod-alpha")) return Response.json({ topics: ["tinkerglass-mod"] });
    if (url.startsWith("https://api.github.com/")) return Response.json({ id: 21,
      url: "https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/21", tag_name: "v1.0.0", draft: false, prerelease: false, assets: listed });
    return new Response(archives.get(url.split("/").at(-1)!)!.archive as BodyInit);
  };
  const source = githubModSource("https://github.com/owner/tinkerglass-mod-alpha");
  const took = async (choice?: { platform?: string; sha256?: string }) => (await fetchPublicMod(source, mock, undefined, choice)).assetId;
  assert.equal(await took(), 42);
  assert.equal(await took({ platform: "zv902" }), 42);
  assert.equal(await took({ platform: "zv300" }), 43);
  assert.equal(await took({ platform: "zv902", sha256: assets[1].digest.slice(7) }), 43);
  listed = [assets[0]];
  assert.equal(await took({ platform: "zv300" }), 42, "a release from before: its only archive, which the planner then refuses");
});
