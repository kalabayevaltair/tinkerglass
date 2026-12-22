import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sha256Hex, type Bundle } from "../src/bundle.ts";
import { device } from "../src/contract.ts";
import type { GitHubRelease } from "../src/github-mod.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { readInstalledModsFrom, type InstalledMods } from "../src/mod/installed.ts";
import { planLocalMods, planMarketplace, planMarketplaceUpdates } from "../src/mod/plan.ts";
import { readModRelease, writeModRelease, type ModReleaseMeta } from "../src/mod/release.ts";
import { releaseIdentity } from "../src/mod/identity.ts";
import { githubModSource } from "../src/mod/source.ts";
import type { TgdStatus } from "../src/tgd.ts";

// PC Display 0.5 and Screen Cast 0.4 as released: their bins `use` "usbvideo", which this host's schema no longer has
const oldManifest = (name: string, version: string) => ({
  ...JSON.parse(readFileSync(new URL(`fixtures/incompatible/${name}`, import.meta.url), "utf8")) as object, version,
});
const PCDISPLAY = githubModSource("https://github.com/tinkerglass-org/tinkerglass-mod-pcdisplay");
const txt = (s: string) => new TextEncoder().encode(s);

/** An installed set as tgd indexes it, with each mod's release.json written as the host that installed it did. */
async function goggles(metadata: Record<string, object>, tamper?: (files: Map<string, Uint8Array>) => void,
  extra: Record<string, Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(Object.entries(extra));
  for (const [id, data] of Object.entries(metadata)) {
    files.set(`mods/${id}/bin/${id}_bridge`, txt(`${id} binary`));
    files.set(`mods/${id}/${device.files.mod_release}`, txt(JSON.stringify(data) + "\n"));
  }
  const lines: string[] = [];
  for (const [path, data] of [...files].sort(([a], [b]) => a.localeCompare(b)))
    lines.push(`file ${path} ${path.endsWith("_bridge") ? "0755 exec" : "0644 file"} ${await sha256Hex(data)} ${data.length}`);
  const id = (await sha256Hex(txt(lines.map((line) => { const f = line.split(" "); return `${f[1]} ${f[4]}\n`; }).join("")))).slice(0, 8);
  const mods = Object.entries(metadata).map(([mod, data]) => ({
    id: mod, version: (data as { mod: { manifest: { version: string } } }).mod.manifest.version, kind: "mod" as const }));
  const index = [`tinkerglass-index ${device.index_format}`, "version 0.6.0", `id ${id}`,
    ...mods.map((mod) => `mod ${mod.id} ${mod.version} mod`), ...lines].join("\n") + "\n";
  tamper?.(files);
  const dir = `v0.6.0-${id}`;
  const root = `${device.paths.vendor_root}/${dir}`;
  const status = { ok: true, installed: true, dir, version: "0.6.0", mods } as unknown as TgdStatus;
  return readInstalledModsFrom(async () => status, async (path) => {
    if (path === `${root}/${device.files.index}`) return index;
    const data = files.get(path.slice(root.length + 1));
    if (!data) throw new Error(`installed file missing: ${path}`);
    return new TextDecoder().decode(data);
  });
}

async function oldRelease(id: string, version: string): Promise<object> {
  const manifest = oldManifest(`${id}-${version.split(".").slice(0, 2).join(".")}.json`, version);
  const bridge = txt(`${id} binary`);
  return { schema: 1, source: `https://github.com/tinkerglass-org/tinkerglass-mod-${id}`, tag: `v${version}`,
    releaseId: 1, assetId: 2, sha256: "a".repeat(64),
    mod: { schema: 1, sdk: "1.1.0", manifest, files: [{ path: `mods/${id}/bin/${id}_bridge`, size: bridge.length,
      sha256: await sha256Hex(bridge), mode: "0755", label: "exec" }] } };
}

async function oldLocal(id: string, version: string): Promise<object> {
  const release = await oldRelease(id, version) as { mod: object };
  return { schema: 1, local: true, sha256: "b".repeat(64), mod: release.mod };
}

async function release(id: string, version: string, source = PCDISPLAY): Promise<GitHubRelease> {
  const path = `mods/${id}/bin/${id}_bridge`;
  const data = txt(`${id} ${version}`);
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk,
    manifest: validateManifest({ schema: 3, id, name: id, version, summary: "test", sdk: "^1.0.0",
      platforms: { zv902: "1.0.1600" }, build: { bins: { [`${id}_bridge`]: { src: ["bridge.c"] } } } }),
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0755", label: "exec" }],
  };
  const archive = writeModRelease(meta, new Map([[path, data]]));
  return { source, archive, tag: `v${version}`, releaseId: 3, assetId: 4, digest: await sha256Hex(archive),
    mod: await readModRelease(archive, `v${version}`) };
}

async function platform(): Promise<Bundle> {
  const data = txt("runtime");
  const sha256 = await sha256Hex(data);
  const files = ([
    [device.files.tgd, "0755", "exec"], [device.files.usbd, "0755", "exec"],
    [device.files.loader, "0644", "lib"], [device.files.boot_rc, "0644", "file"],
  ] as const).map(([path, mode, label]) => ({ path, mode, label, size: data.length, sha256 }));
  return { source: "local", files: new Map(files.map((file) => [file.path, data])),
    meta: { schema: 1, name: "tinkerglass", version: "0.6.0", sdk: device.sdk, runtime: { files }, mods: [] } };
}

const unexpected = async (): Promise<GitHubRelease> => { throw new Error("unexpected read"); };
const DROPPED = "screencast 0.4.1 was built for another tinkerglass version and is removed: install its current release";

test("installed mods whose metadata this host's schema rejects are read as incompatible", async () => {
  const installed = await goggles({ pcdisplay: await oldRelease("pcdisplay", "0.5.3"), screencast: await oldLocal("screencast", "0.4.1") });
  assert.deepEqual(installed?.mods.map(({ id, version, release, incompatible }) => ({ id, version, release, source: incompatible?.source })), [
    { id: "pcdisplay", version: "0.5.3", release: null, source: PCDISPLAY.url },
    { id: "screencast", version: "0.4.1", release: null, source: undefined },
  ]);
  assert.match(installed!.mods[0].incompatible!.reason, /\/build\/bins\/pcdisplay_bridge\/use\/1/);
  assert.match(installed!.mods[1].incompatible!.reason, /\/build\/bins\/screencast_bridge\/use\/0/);
});

test("integrity failures of installed metadata stay hard errors", async () => {
  const metadata = { pcdisplay: await oldRelease("pcdisplay", "0.5.3") };
  await assert.rejects(goggles(metadata, (files) => files.set("mods/pcdisplay/release.json", txt("{}\n"))),
    /installed metadata hash mismatch for pcdisplay/);
});

test("plans replace an incompatible mod they bring and drop the others with a note", async () => {
  const installed = await goggles({ pcdisplay: await oldRelease("pcdisplay", "0.5.3"), screencast: await oldLocal("screencast", "0.4.1") }) as InstalledMods;
  const current = await release("pcdisplay", "0.6.0");
  // tg dev push of the in-tree PC Display
  const local: Bundle = { ...await platform() };
  local.meta = { ...local.meta, mods: [{ manifest: current.mod.meta.manifest, files: current.mod.meta.files }] };
  local.files = new Map([...local.files, ...current.mod.files]);
  const pushed = await planLocalMods(local, installed, ["pcdisplay"], null, unexpected);
  assert.deepEqual(pushed.changes.map(({ id, action }) => [id, action]), [["screencast", "remove"], ["pcdisplay", "replace-with-local"]]);
  assert.deepEqual(pushed.plan.mods.map((mod) => mod.manifest.id), ["pcdisplay"]);
  assert.ok(pushed.plan.warnings.includes(DROPPED));
  // the marketplace with the current release selected
  const selected = await planMarketplace(await platform(), installed, [current.source], [], null, unexpected, async () => current);
  assert.deepEqual(selected.changes.map(({ id, action }) => [id, action]), [["pcdisplay", "update"], ["screencast", "remove"]]);
  assert.ok(selected.plan.warnings.includes(DROPPED));
  // updates offer the current release from the source an incompatible mod came from, whatever its version
  const older = await release("pcdisplay", "0.5.0");
  const updates = await planMarketplaceUpdates(await platform(), installed, [], null, unexpected,
    async (source, selection) => {
      assert.equal(source.url, PCDISPLAY.url);
      assert.deepEqual(selection, { id: "pcdisplay" });
      return older;
    });
  assert.deepEqual(updates.changes.map(({ id, action, to }) => [id, action, to?.version]),
    [["pcdisplay", "update", "0.5.0"], ["screencast", "remove", undefined]]);
  assert.ok(updates.plan.warnings.includes(DROPPED));
  // removed on request: no note, the user chose it
  const removed = await planMarketplace(await platform(), installed, [], ["pcdisplay", "screencast"], null, unexpected, unexpected);
  assert.deepEqual(removed.plan.warnings, []);
});

test("updates take a latest release this host cannot load as no update", async () => {
  const meta = (await oldRelease("pcdisplay", "0.5.3") as { mod: ModReleaseMeta }).mod;
  const unloadable = writeModRelease(meta, new Map([[meta.files[0].path, txt("pcdisplay binary")]]));
  const latest = async (): Promise<GitHubRelease> => { await readModRelease(unloadable); throw new Error("loaded"); };
  // a compatible install stays
  const current = await release("pcdisplay", "0.6.0");
  const kept = await planMarketplaceUpdates(await platform(), { dir: "v0.6.0-00000000", version: "0.6.0", mods: [{
    id: "pcdisplay", version: "0.6.0",
    release: { identity: releaseIdentity(current), manifest: current.mod.meta.manifest, files: current.mod.meta.files },
  }] }, [], null, async () => current, latest);
  assert.deepEqual(kept.changes.map(({ id, action, to }) => [id, action, to?.version]), [["pcdisplay", "keep", "0.6.0"]]);
  assert.ok(!kept.plan.warnings.some((warning) => /another tinkerglass version/.test(warning)));
  // an incompatible install is dropped with its note
  const installed = await goggles({ pcdisplay: await oldRelease("pcdisplay", "0.5.3"), screencast: await oldLocal("screencast", "0.4.1") }) as InstalledMods;
  const dropped = await planMarketplaceUpdates(await platform(), installed, [], null, unexpected, latest);
  assert.deepEqual(dropped.changes.map(({ id, action }) => [id, action]), [["pcdisplay", "remove"], ["screencast", "remove"]]);
  assert.ok(dropped.plan.warnings.includes(DROPPED));
  assert.ok(dropped.plan.warnings.some((warning) => warning.startsWith("pcdisplay 0.5.3 was built for another tinkerglass version")));
  // other failures still fail the preview
  await assert.rejects(planMarketplaceUpdates(await platform(), installed, [], null, unexpected,
    async () => { throw new Error("offline"); }), /cannot resolve.*offline/);
});

test("a panel file that disagrees with the index is an integrity error, even when the manifest is rejected", async () => {
  const listed = txt("<p>as released</p>"), stored = txt("<p>changed</p>");
  const panel = { entry: "index.html", files: [{ path: "index.html", size: listed.length, sha256: await sha256Hex(listed) }] };
  const withPanel = (data: object) => ({ ...data, mod: { ...(data as { mod: object }).mod, panel } });
  const extra = (id: string) => ({ [`mods/${id}/${device.files.mod_panel}/index.html`]: stored });
  await assert.rejects(goggles({ pcdisplay: withPanel(await oldRelease("pcdisplay", "0.5.3")) }, undefined, extra("pcdisplay")),
    /installed panel metadata mismatch for mods\/pcdisplay\/panel\/index.html/);
  await assert.rejects(goggles({ screencast: withPanel(await oldLocal("screencast", "0.4.1")) }, undefined, extra("screencast")),
    /installed file metadata mismatch for mods\/screencast\/panel\/index.html/);
});
