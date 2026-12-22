// The installed mods, their panels and settings as read back from the flat layout (Goggles N3).
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex, type Bundle, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import type { LinkGoggles } from "../src/goggles.ts";
import { makeFlatPlan, parseFlatIndex, type FlatPlan } from "../src/flat.ts";
import { composeLocalMods, readLocalModRelease, type LocalModRelease } from "../src/mod/compose.ts";
import { installedPath, readInstalledLocalMod, readInstalledMods, readInstalledPanel } from "../src/mod/installed.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { planMarketplace } from "../src/mod/plan.ts";
import { writeModRelease } from "../src/mod/release.ts";
import { makePlan } from "../src/plan.ts";

const fw = firmwareInfo("01.00.0900", "zv300");
const enc = (s: string) => new TextEncoder().encode(s);
const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644"): Promise<FileEntry> =>
  ({ path, size: enc(data).length, sha256: await sha256Hex(enc(data)), mode, label });

async function platformBundle(): Promise<Bundle> {
  const data: [string, FileEntry["label"], FileEntry["mode"]][] = [
    ["bin/tgd", "exec", "0755"], ["bin/tg-usbd", "exec", "0755"], ["lib/loader.so", "lib", "0644"],
    ["lib/bootstrap.so", "lib", "0644"], ["boot.rc", "file", "0644"],
  ];
  const files = await Promise.all(data.map(([path, label, mode]) => entry(path, path, label, mode)));
  return { source: "local", files: new Map(data.map(([path]) => [path, enc(path)])),
    meta: { schema: 2, name: "tinkerglass", version: "0.5.0", sdk: device.sdk, runtime: { files }, mods: [] } };
}

/** A mod with every kind of file: preload, executable, asset and panel. */
async function localMod(): Promise<LocalModRelease> {
  const native: [string, FileEntry["label"], FileEntry["mode"]][] = [
    ["mods/alpha/alpha.so", "lib", "0644"], ["mods/alpha/bin/view", "exec", "0755"], ["mods/alpha/assets/a.jpg", "file", "0644"],
  ];
  const html = "<!doctype html><title>alpha</title>";
  const { sha256, size } = await entry("index.html", html, "file");
  return readLocalModRelease(writeModRelease({
    schema: 1, sdk: device.sdk,
    manifest: validateManifest({
      schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test", sdk: "^1.0.0", platforms: { zv300: "1.0.900" },
      assets: ["assets/*.jpg"], web: { panel: "web/Panel.svelte" },
      build: { preload: { src: ["main.c"] }, bins: { view: { src: ["view.c"] } } },
      config: { picture: { type: "enum", label: "Picture", default: "one", options: ["one", "two"], live: true } },
    }),
    files: await Promise.all(native.map(([path, label, mode]) => entry(path, path, label, mode))),
    panel: { entry: "index.html", files: [{ path: "index.html", size, sha256 }] },
  }, new Map(native.map(([path]) => [path, enc(path)])), new Map([["index.html", enc(html)]])));
}

async function installed(): Promise<{ platform: Bundle; mod: LocalModRelease; flat: FlatPlan; files: Map<string, Uint8Array>; dev: LinkGoggles }> {
  const platform = await platformBundle(), mod = await localMod();
  const bundle = await composeLocalMods(platform, [mod]);
  const flat = await makeFlatPlan(await makePlan(bundle, { mods: ["alpha"], bootStart: false }, fw.version, fw.platform), fw);
  const files = new Map(flat.files.map((f) => [f.dest, f.data]));
  const dev = {
    async status() {
      const index = parseFlatIndex(new TextDecoder().decode(files.get("/data/tinkerglass/current/flat.index") ?? new Uint8Array()));
      return index ? { installed: true, dir: "/data/tinkerglass/current", version: index.version, mods: index.mods, session: { running: false } } : null;
    },
    link: { async readWhole(path: string, limit: number) { return files.get(path)?.subarray(0, limit) ?? null; } },
  } as unknown as LinkGoggles;
  return { platform, mod, flat, files, dev };
}

test("the installed mods, a panel and a whole local mod are read back from the flat layout", async () => {
  const { mod, files, dev } = await installed();
  const snapshot = await readInstalledMods(dev);
  assert.ok(snapshot);
  assert.equal(snapshot.dir, "/data/tinkerglass/current");
  assert.deepEqual(snapshot.mods.map((m) => [m.id, m.version, m.local?.sha256]), [["alpha", "1.0.0", mod.sha256]]);
  assert.equal(installedPath(snapshot, "mods/alpha/alpha.so"), "/vendor/tg_alpha.so");
  assert.equal(installedPath(snapshot, "mods/alpha/bin/view"), "/vendor/tg_alpha_view");
  assert.equal(installedPath(snapshot, "mods/alpha/assets/a.jpg"), "/data/tinkerglass/current/mods/alpha/assets/a.jpg");

  const read = async (path: string) => files.get(path) ?? null;
  const panel = await readInstalledPanel(snapshot, snapshot.mods[0], read);
  assert.match(new TextDecoder().decode(panel.files.get(panel.entry)), /<title>alpha/);
  assert.equal((await readInstalledLocalMod(snapshot, snapshot.mods[0], read)).sha256, mod.sha256);
});

test("an update on the flat layout keeps the installed mods, and a removal is announced", async () => {
  const { platform, files, dev } = await installed();
  const snapshot = (await readInstalledMods(dev))!;
  const unexpected = async () => { throw new Error("unexpected download"); };
  const plan = (remove: string[]) => planMarketplace(platform, snapshot, [], remove, fw.version, unexpected, unexpected, [],
    (mod) => readInstalledLocalMod(snapshot, mod, async (path) => files.get(path) ?? null), fw.platform);
  assert.deepEqual((await plan([])).changes.map((c) => [c.id, c.action]), [["alpha", "keep"]]);
  assert.deepEqual((await plan(["alpha"])).changes.map((c) => [c.id, c.action]), [["alpha", "remove"]]);
});

test("a flat index that does not match the files is refused", async () => {
  const path = "/data/tinkerglass/current/flat.index";
  const edit = async (from: RegExp, to: string) => {
    const { files, dev } = await installed();
    const text = new TextDecoder().decode(files.get(path));
    assert.match(text, from);
    files.set(path, enc(text.replace(from, to)));
    return readInstalledMods(dev);
  };
  await assert.rejects(edit(/\/vendor\/tg_alpha\.so 0644/, "/system/tg_alpha.so 0644"), /invalid installed index file/);
  await assert.rejects(edit(/current\/mods\/alpha\/assets\/a\.jpg/, "current/../a.jpg"), /invalid installed index file/);
  await assert.rejects(edit(/^file vendor \/vendor\/tg_alpha_view .*\n/m, ""), /metadata mismatch for mods\/alpha\/bin\/view/);
  const none = await installed();
  none.files.delete(path);
  assert.equal(await readInstalledMods(none.dev), null);
});
