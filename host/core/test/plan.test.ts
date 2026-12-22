// Planner tests, including the round trip TS planner → C index parser (tgd).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../testing.ts";
import { fileURLToPath } from "node:url";
import { buildHostTgd } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { validateManifest, configText, hiddenSettings, needsReload, parseConfig, type Manifest } from "../src/mod/manifest.ts";
import { compareVersions, defaultSelection, downgradeFor, makePlan, menuText, resolveSelection, settingsText, updateFor } from "../src/plan.ts";
import { tmpDir } from "../../leftovers.ts";
import { device } from "../src/contract.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TMP = tmpDir("plan-");
const TGD = join(TMP, "tgd");
before(() => buildHostTgd(REPO, TGD));
after(() => rmSync(TMP, { recursive: true, force: true }));

const enc = (s: string) => new TextEncoder().encode(s);

async function fixture() {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, enc(data));
    return { path, sha256: await sha256Hex(enc(data)), size: enc(data).length, mode, label } satisfies FileEntry;
  };
  const core = (id: string): Manifest => validateManifest({
    schema: 2, id, name: id, version: "1.0.0", summary: "core", build: { preload: { src: ["x.c"] } },
  });
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version: "0.1.0", sdk: device.sdk,
    runtime: {
      files: [await entry("bin/tgd", "tgd", "exec", "0755"), await entry("lib/loader.so", "loader", "lib"),
        await entry("boot.rc", "boot rc", "file")],
    },
    mods: [
      { manifest: core("core.menu"), files: [await entry("core/menu.so", "menu", "lib")] },
      { manifest: core("core.display"), files: [await entry("core/display.so", "display", "lib")] },
      {
        manifest: validateManifest({
          schema: 2, id: "pcdisplay", name: "PC Display", version: "0.4.0", summary: "s", default: true,
          requires: ["core.display"], build: { bins: { bridge: { src: ["b.c"] } } }, assets: ["assets/icon.rgba"],
          menu: [{ label: "PC Display", subtitle: "monitor", icon: "assets/icon.rgba", run: "bridge", args: ["-b"], priority: 200 }],
        }),
        files: [await entry("mods/pcdisplay/bin/bridge", "bridge", "exec", "0755"),
          await entry("mods/pcdisplay/assets/icon.rgba", "icon", "file")],
      },
      {
        manifest: validateManifest({
          schema: 2, id: "background", name: "Background", version: "2.1.0", summary: "s", default: true,
          build: { preload: { src: ["bg.c"] } }, config: { enabled: { type: "bool", label: "on", default: true } },
        }),
        files: [await entry("mods/background/background.so", "bg", "lib")],
      },
      {
        manifest: validateManifest({
          schema: 2, id: "template", name: "T", version: "1", summary: "s", experimental: true,
          build: { preload: { src: ["t.c"] } },
        }),
        files: [await entry("mods/template/template.so", "t", "lib")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "local");
}

test("bundle round trip verifies hashes and rejects tampering", async () => {
  const b = await fixture();
  assert.equal(b.meta.mods.length, 5);
  const invalidSdk = writeBundle({ ...b.meta, sdk: "1" }, b.files);
  await assert.rejects(readBundle(invalidSdk, "local"), /invalid mod SDK version/);
  const zip = writeBundle(b.meta, new Map([...b.files].map(([k, v]) => [k, k === "core/menu.so" ? enc("evil") : v])));
  await assert.rejects(readBundle(zip, "local"), /mismatch/);
});

test("receipt-protocol bundles cannot be mistaken for legacy installs", async () => {
  const b = await fixture();
  const legacy = writeBundle(Object.assign({}, b.meta, { schema: 1 }), b.files);
  await assert.rejects(() => readBundle(legacy, "local"), /unsupported bundle format/);
  assert.equal(b.meta.schema, 2);
});

test("selection adds core modules and requirements; defaults skip alpha mods", async () => {
  const b = await fixture();
  assert.deepEqual(defaultSelection(b).sort(), ["background", "pcdisplay"]);
  const r = resolveSelection(b, ["pcdisplay"], "01.00.1600");
  assert.deepEqual(r.mods.map((m) => m.manifest.id).sort(), ["core.display", "core.menu", "pcdisplay"]);
  assert.throws(() => resolveSelection(b, ["nope"], null), /no mod "nope"/);
});

test("menu file: one line per entry with install-relative paths", async () => {
  const b = await fixture();
  const line = menuText(b.meta.mods).trim();
  assert.equal(line, "pcdisplay.0\t200\tPC Display\tmonitor\tmods/pcdisplay/assets/icon.rgba\tmods/pcdisplay/bin/bridge\t-b");
});

test("menu file: a kind and its state follow the args; validation refuses bad ones", () => {
  const base = { schema: 2, id: "tool", name: "Tool", version: "1", summary: "s", build: { bins: { b: { src: ["b.c"] } } } };
  const m = validateManifest({ ...base, menu: [
    { label: "Tool", run: "b", args: ["toggle"], priority: 1, kind: "toggle", state: "tool/b.pid" },
    { label: "Stop", run: "b", args: ["stop"], priority: 2, kind: "hidden" },
    { label: "Plain", run: "b", priority: 3 },
  ] });
  assert.deepEqual(menuText([{ manifest: m, files: [] }]).split("\n").filter(Boolean).map((l) => l.split("\t").slice(6)), [
    ["toggle", "toggle", "tool/b.pid"], ["stop", "hidden", ""], [""],
  ]);
  assert.throws(() => validateManifest({ ...base, menu: [{ label: "x", run: "b", kind: "toggle" }] }), /needs state/);
  assert.throws(() => validateManifest({ ...base, menu: [{ label: "x", run: "b", kind: "app", state: "a/b" }] }), /only a toggle/);
  assert.throws(() => validateManifest({ ...base, menu: [{ label: "x", run: "b", kind: "toggle", state: "../etc" }] }), /\/menu\/0\/state/);
  assert.throws(() => validateManifest({ ...base, menu: [{ label: "x", run: "b", kind: "menu" }] }), /\/menu\/0\/kind/);
});

test("open: every entry that is not hidden is a first row of the mod's page, by priority, named by page_label", () => {
  const base = { schema: 2, id: "tool", name: "Tool", version: "1", summary: "s", build: { bins: { b: { src: ["b.c"] } } },
    config: { k: { type: "bool", label: "K", default: true } } };
  const m = validateManifest({ ...base, menu: [{ label: "Stop", run: "b", kind: "hidden" }, { label: "Tool", run: "b", page_label: "Open it", priority: 20 },
    { label: "Switch", run: "b", kind: "toggle", state: "tool/b.pid", priority: 10 }] });
  assert.match(settingsText([{ manifest: m, files: [] }]), /^mod\ttool\tTool\nopen\ttool\ttool\.2\tSwitch\nopen\ttool\ttool\.1\tOpen it\nbool\ttool\tk\t1\tK\n$/m);
  const noFields = validateManifest({ ...base, config: undefined, menu: [{ label: "Tool", run: "b" }] });
  assert.equal(settingsText([{ manifest: noFields, files: [] }]), "tinkerglass-settings\t1\nmod\ttool\tTool\nopen\ttool\ttool.0\tTool\n",
    "a mod with entries alone has a page too");
  for (const bad of ["", "a\tb", "a|b", "x".repeat(25)]) {
    assert.throws(() => validateManifest({ ...base, menu: [{ label: "x", run: "b", page_label: bad }] }), /page_label must match pattern/);
  }
  assert.throws(() => validateManifest({ ...base, menu: [{ label: "x", run: "b", kind: "hidden", page_label: "Go" }] }), /hidden entry/);
});

test("home and config text the settings file carries: no tab, line break, | or NUL", () => {
  const base = { schema: 2, id: "tool", name: "Tool", version: "1", summary: "s", build: { bins: { b: { src: ["b.c"] } } } };
  for (const bad of ["a\tb", "a\nb", "a|b", "a\0b"]) {
    assert.throws(() => validateManifest({ ...base, home: { hint: bad } }), /\/home\/hint/);
    assert.throws(() => validateManifest({ ...base, config: { k: { type: "bool", label: bad, default: true } } }), /\/config\/k\/label/);
  }
  validateManifest({ ...base, home: { hint: "Switch it on" } });
});

test("menu file: no more entries than core.menu holds, the core ones counted", () => {
  const base = { schema: 2, version: "1", summary: "s", build: { bins: { b: { src: ["b.c"] } } } };
  const mod = (id: string, n: number) => ({ files: [], manifest: validateManifest({ ...base, id, name: id,
    menu: Array.from({ length: n }, (_, i) => ({ label: `E${i}`, run: "b" })) }) });
  const limit = device.limits.menu_entries;
  assert.equal(menuText([mod("core.settings", 1), mod("many", limit - 1)]).split("\n").filter(Boolean).length, limit);
  assert.throws(() => menuText([mod("core.settings", 1), mod("many", limit)]), /menu holds/);
});

test("plan: loader first, core in fixed order, the boot rc in every version", async () => {
  const b = await fixture();
  const p = await makePlan(b, { mods: ["pcdisplay", "background"], bootStart: false }, "01.00.1600");
  const preload = p.index.split("\n").filter((l) => l.startsWith("preload ")).map((l) => l.slice(8));
  assert.deepEqual(preload, ["lib/loader.so", "core/display.so", "core/menu.so", "mods/background/background.so"]);
  assert.match(p.index, /^boot_rc boot\.rc$/m);
  assert.ok(p.files.some((f) => f.path === "boot.rc"));
  // arming is not part of the plan: the same files, armed or not
  const armed = await makePlan(b, { mods: [], bootStart: true }, null);
  assert.match(armed.index, /^boot_rc boot\.rc$/m);
});

test("plan: every selected mod's mod.json in manifests/, core ones too, compact and in the index", async () => {
  const b = await fixture();
  const p = await makePlan(b, { mods: ["pcdisplay"], bootStart: false }, null);
  const manifests = p.files.filter((f) => f.path.startsWith(`${device.files.manifests}/`));
  assert.deepEqual(manifests.map((f) => f.path).sort(), p.mods.map((m) => `${device.files.manifests}/${m.manifest.id}.json`).sort());
  assert.ok(p.mods.some((m) => m.manifest.id.startsWith("core.")), "the fixture selects core modules");
  for (const f of manifests) {
    const m = p.mods.find((x) => f.path.endsWith(`/${x.manifest.id}.json`))!;
    assert.equal(new TextDecoder().decode(f.data), JSON.stringify(m.manifest));
    assert.match(p.index, new RegExp(`^file ${f.path} 0644 file ${f.entry.sha256} ${f.data.length}$`, "m"));
  }
});

test("a mod.json longer than the goggles keep for get_manifest is refused", () => {
  const base = { schema: 2, id: "xy", name: "x", version: "1", summary: "s", build: { preload: { src: ["a.c"] } } };
  const empty = JSON.stringify({ ...base, description: "" }).length;
  const sized = (n: number) => ({ ...base, description: "d".repeat(n - empty) });
  assert.equal(JSON.stringify(validateManifest(sized(device.limits.mod_manifest_max))).length, device.limits.mod_manifest_max, "exactly the limit");
  assert.throws(() => validateManifest(sized(device.limits.mod_manifest_max + 1)), /bytes as compact JSON, more than the \d+ the goggles keep/);
});

test("tgd accepts the index the planner writes (TS ↔ C contract)", async () => {
  const b = await fixture();
  const p = await makePlan(b, { mods: ["pcdisplay", "background"], bootStart: true }, null);
  const root = mkdtempSync(join(TMP, "root-"));
  const stage = join(root, "data/tinkerglass/stage");
  for (const f of p.files) {
    mkdirSync(dirname(join(stage, "files", f.path)), { recursive: true });
    writeFileSync(join(stage, "files", f.path), f.data);
  }
  writeFileSync(join(stage, "index"), p.index);
  mkdirSync(join(root, "vendor/etc"), { recursive: true });   // stock, like on the goggles
  const r = spawnSync(TGD, ["commit", "/data/tinkerglass/stage"], { env: { ...process.env, TG_ROOT: root }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^installed v/);
  assert.equal(readlinkSync(join(root, "vendor/tinkerglass/current")), p.dir);
});

test("config text round trip", () => {
  const m = validateManifest({
    schema: 2, id: "xy", name: "x", version: "1", summary: "s", build: { preload: { src: ["a.c"] } },
    config: { on: { type: "bool", label: "On", default: true }, mode: { type: "enum", label: "M", default: "a", options: ["a", "b"] } },
  });
  const t = configText(m, { mode: "b" });
  assert.equal(t, "on=1\nmode=b\n");
  assert.deepEqual(parseConfig(m, t), { on: true, mode: "b" });
  assert.throws(() => validateManifest({ ...m, build: {} }), /build/);
  assert.throws(() => validateManifest({ ...m, build: { preload: { src: ["a.c"], use: ["nanopb"] } } }), /preload cannot use SDK libraries/);
});

test("live settings: validated, and only a change of a non-live key needs a reload", () => {
  const m = validateManifest({
    schema: 2, id: "xy", name: "x", version: "1", summary: "s", build: { preload: { src: ["a.c"] } },
    config: { on: { type: "bool", label: "On", default: true }, tone: { type: "enum", label: "T", default: "a", options: ["a", "b"], live: true } },
  });
  assert.equal(needsReload(m, ["tone"]), false);
  assert.equal(needsReload(m, ["tone", "on"]), true);
  assert.equal(needsReload(m, ["gone"]), true, "unknown keys are not live");
  const bad = structuredClone(m) as unknown as { config: Record<string, { live: unknown }> };
  bad.config.tone.live = "yes";
  assert.throws(() => validateManifest(bad), /live/);
});

test("a mod has no more settings than its page on the goggles holds: 32, of which 6 strings", () => {
  const base = { schema: 2, id: "xy", name: "x", version: "1", summary: "s", build: { preload: { src: ["a.c"] } } };
  const many = (bools: number, strings: number) => validateManifest({ ...base, config: Object.fromEntries([
    ...Array.from({ length: bools }, (_, i) => [`b${i}`, { type: "bool", label: `B ${i}`, default: false }]),
    ...Array.from({ length: strings }, (_, i) => [`s${i}`, { type: "string", label: `S ${i}`, default: "" }]),
  ]) });
  assert.equal(Object.keys(many(26, 6).config!).length, 32, "at both limits");
  assert.throws(() => many(27, 6), /config: 33 settings; a mod's page on the goggles holds 32/);
  assert.throws(() => many(0, 7), /config: 7 string settings; a mod's page on the goggles shows 6/);
});

test("secret settings: only on a string, true or false", () => {
  const base = { schema: 2, id: "xy", name: "x", version: "1", summary: "s", build: { preload: { src: ["a.c"] } } };
  const m = validateManifest({ ...base, config: { pw: { type: "string", label: "Password", default: "", secret: true } } });
  assert.equal(m.config!.pw.secret, true);
  assert.throws(() => validateManifest({ ...base, config: { pw: { type: "string", label: "P", default: "", secret: "yes" } } }), /\/config\/pw\/secret must be boolean/);
  assert.throws(() => validateManifest({ ...base, config: { on: { type: "bool", label: "On", default: true, secret: true } } }), /secret must be true or false, on a string/);
});

test("tg config hides secrets, and fails closed on what the local manifest cannot vouch for", () => {
  const base = { schema: 2, id: "xy", name: "x", version: "1", summary: "s", build: { preload: { src: ["a.c"] } } };
  const m = validateManifest({ ...base, config: { pw: { type: "string", label: "P", default: "", secret: true }, name: { type: "string", label: "N", default: "" } } });
  const installed = { pw: "hunter2", name: "goggles", token: "added-by-a-newer-version", constructor: "x" };
  assert.deepEqual(hiddenSettings(m, installed), ["pw", "token", "constructor"]);
  assert.deepEqual(hiddenSettings(undefined, installed), Object.keys(installed));
  assert.deepEqual(hiddenSettings({ ...m, config: undefined }, { name: "goggles" }), ["name"]);
});

test("update: offered for a new tinkerglass version, a changed mod or core, a mod the bundle dropped", async () => {
  const b = await fixture();
  const core = [{ id: "core.menu", version: "1.0.0", kind: "core" as const }, { id: "core.display", version: "1.0.0", kind: "core" as const }];
  const st = (version: string, mods: { id: string; version: string }[], c = core) =>
    ({ version, mods: [...c, ...mods.map((m) => ({ ...m, kind: "mod" as const }))] });
  // the same build: nothing to do
  assert.equal(updateFor(st("0.1.0", [{ id: "pcdisplay", version: "0.4.0" }]), b), null);
  assert.equal(updateFor(null, b), null);
  // only a mod changed (tinkerglass' version is the same)
  const u = updateFor(st("0.1.0", [{ id: "pcdisplay", version: "0.3.0" }, { id: "background", version: "2.1.0" }]), b)!;
  assert.deepEqual(u.changed, [{ id: "pcdisplay", name: "PC Display", from: "0.3.0", to: "0.4.0" }]);
  assert.deepEqual(u.selection, ["pcdisplay", "background"]);
  assert.equal(u.core, false);
  // only the core changed
  assert.equal(updateFor(st("0.1.0", [], [{ ...core[0], version: "0.9.0" }, core[1]]), b)?.core, true);
  // a new version, e.g. a PR build over a release
  assert.deepEqual(updateFor(st("0.1.0-pr-3-abcdef1", []), b), { from: "0.1.0-pr-3-abcdef1", to: "0.1.0", changed: [], core: false, gone: [], selection: [] });
  // a mod this bundle no longer has: the update leaves it out instead of failing
  const g = updateFor(st("0.1.0", [{ id: "old", version: "1" }, { id: "pcdisplay", version: "0.4.0" }]), b)!;
  assert.deepEqual(g.gone, ["old"]);
  assert.deepEqual(g.selection, ["pcdisplay"]);
  // the goggles run something newer than this bundle: no downgrade offered
  assert.equal(updateFor(st("0.1.0", [{ id: "pcdisplay", version: "0.5.0" }]), b), null);
  assert.equal(updateFor(st("0.2.0", [{ id: "pcdisplay", version: "0.4.0" }]), b), null);
  assert.equal(updateFor(st("0.1.0", [], [{ ...core[0], version: "1.1.0" }, core[1]]), b), null);
  assert.equal(updateFor(st("0.1.1-pr-3", []), b), null);
  // successive PR pushes: the hash suffix has no order, so the new build is offered either way
  // while the component versions decide whether it would be a downgrade
  const p = structuredClone(b) as typeof b;
  p.meta.version = "0.1.0-pr-3-aaaaaaa";
  assert.equal(updateFor(st("0.1.0-pr-3-fffffff", [{ id: "pcdisplay", version: "0.4.0" }]), p)?.to, "0.1.0-pr-3-aaaaaaa");
  assert.equal(updateFor(st("0.1.0-pr-3-0000000", [{ id: "pcdisplay", version: "0.3.0" }]), p)?.changed.length, 1);
  assert.equal(updateFor(st("0.1.0-pr-3-fffffff", [{ id: "pcdisplay", version: "0.5.0" }]), p), null);
  assert.equal(updateFor(st("0.1.0-pr-3-aaaaaaa", [{ id: "pcdisplay", version: "0.4.0" }]), p), null);
  // a local or main build (-dev-<commit>) orders like a PR build: below its release (which is
  // offered over it), unordered to the others
  const d = structuredClone(b) as typeof b;
  d.meta.version = "0.1.0-dev-bbbbbbb";
  assert.equal(updateFor(st("0.1.0", [{ id: "pcdisplay", version: "0.3.0" }]), d), null);
  assert.equal(updateFor(st("0.1.0-pr-3-fffffff", [{ id: "pcdisplay", version: "0.4.0" }]), d)?.to, "0.1.0-dev-bbbbbbb");
  assert.equal(updateFor(st("0.1.0-dev-ccccccc", [{ id: "pcdisplay", version: "0.4.0" }]), b)?.to, "0.1.0");
});

test("downgrade: offered only for a bundle older than the goggles, never alongside an update", async () => {
  const b = await fixture();
  const core = [{ id: "core.menu", version: "1.0.0", kind: "core" as const }, { id: "core.display", version: "1.0.0", kind: "core" as const }];
  const st = (version: string, mods: { id: string; version: string }[], c = core) =>
    ({ version, mods: [...c, ...mods.map((m) => ({ ...m, kind: "mod" as const }))] });
  // the same build, an update, a new PR build: no downgrade
  assert.equal(downgradeFor(st("0.1.0", [{ id: "pcdisplay", version: "0.4.0" }]), b), null);
  assert.equal(downgradeFor(st("0.1.0", [{ id: "pcdisplay", version: "0.3.0" }]), b), null);
  assert.equal(downgradeFor(st("0.1.0-pr-3-abcdef1", []), b), null);
  assert.equal(downgradeFor(null, b), null);
  // an older tinkerglass version, an older mod or core under the same version
  const d = downgradeFor(st("0.2.0", [{ id: "pcdisplay", version: "0.5.0" }, { id: "old", version: "1" }]), b)!;
  assert.deepEqual([d.from, d.to, d.gone, d.selection], ["0.2.0", "0.1.0", ["old"], ["pcdisplay"]]);
  assert.deepEqual(d.changed, [{ id: "pcdisplay", name: "PC Display", from: "0.5.0", to: "0.4.0" }]);
  assert.equal(downgradeFor(st("0.1.0", [{ id: "pcdisplay", version: "0.5.0" }]), b)?.changed.length, 1);
  assert.equal(downgradeFor(st("0.1.0", [], [{ ...core[0], version: "1.1.0" }, core[1]]), b)?.core, true);
  // an update and a downgrade exclude each other
  for (const i of [st("0.2.0", []), st("0.1.0", [{ id: "pcdisplay", version: "0.5.0" }]), st("0.0.9", []), st("0.1.0", [{ id: "pcdisplay", version: "0.3.0" }])])
    assert.ok(!(updateFor(i, b) && downgradeFor(i, b)));
});

test("compareVersions: numeric parts, a pre-release below its release", () => {
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.ok(compareVersions("0.3.0", "0.2.0") > 0);
  assert.equal(compareVersions("1.0", "1.0.0"), 0);
  assert.ok(compareVersions("0.1.0-pr-3-abcdef1", "0.1.0") < 0);
  assert.ok(compareVersions("0.1.0", "0.1.0-pr-3") > 0);
  assert.equal(compareVersions("0.1.0-pr-3-aaaaaaa", "0.1.0-pr-3-fffffff"), 0);
  assert.equal(compareVersions("0.1.0-pr-3-fffffff", "0.1.0-pr-3-aaaaaaa"), 0);
});
