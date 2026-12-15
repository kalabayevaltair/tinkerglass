import assert from "node:assert/strict";
import { test } from "node:test";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { modSource } from "../../core/src/mod/source.ts";
import type { Bundle } from "../../core/src/bundle.ts";
import type { InstalledMods } from "../../core/src/mod/installed.ts";
import type { KnownMod } from "../../core/src/mod/proxy.ts";
import { availableUpdates, catalogChoices, catalogReleases, compatibleManifest, compatibleReleases, filterMods, hasLocalUpdate, INSTALLED_LOCAL_VERSION, isInstalledRelease, isLegacyMod, isSameLocalBuild, LOCAL_VERSION, localCheckoutSha256, marketplaceSelection, modSelectionKey, modVariantKey, spdxLicenseUrl, versionOptions, type ListedMod } from "../src/lib/mod-catalog.ts";
import { changeAction, platformAction, reviewWarnings } from "../src/lib/mod-review.ts";
import { loadModDetails, type ModDetailsTarget } from "../src/lib/mod-details.ts";
import { highlightJson } from "../src/lib/json-highlight.ts";

function manifest(id: string, version: string, extra: object = {}) {
  const result = validateManifest({
    schema: 3, id, name: id, summary: "A useful mod", version, sdk: "^1.0.0",
    platforms: { zv902: "^1.0.0" },
    build: { preload: { src: ["main.c"] } }, ...extra,
  });
  if (result.schema !== 3) throw new Error("expected schema 3");
  return result;
}

test("manifest highlighting preserves JSON and classifies escaped values", () => {
  const value = { 'key"': "<script>\"x\"</script>", nested: [true, false, null, -1.5e30, "true"] };
  const tokens = highlightJson(value);
  assert.equal(tokens.map((token) => token.text).join(""), JSON.stringify(value, null, 2));
  assert.ok(tokens.some((token) => token.kind === "key" && token.text === '"key\\""'));
  assert.ok(tokens.some((token) => token.kind === "string" && token.text.includes("<script>")));
  assert.ok(tokens.some((token) => token.kind === "number" && token.text === "-1.5e+30"));
  assert.deepEqual(tokens.filter((token) => token.kind === "literal").map((token) => token.text), ["true", "false", "null"]);
  assert.ok(tokens.some((token) => token.kind === "string" && token.text === '"true"'));
});

test("version options mark the latest and installed releases and append the local checkout", () => {
  const source = modSource("https://github.com/owner/example");
  const release = (version: string, sha: string): KnownMod => {
    const item = manifest("alpha", version);
    return { source, tag: `v${version}`, sha256: sha.repeat(64), id: "alpha", name: "alpha", version, summary: item.summary, manifest: item,
      stars: null, downloads: null, attestations: 0 };
  };
  const [newest, installedRelease, old] = [release("2.0.0", "a"), release("1.5.0", "b"), release("1.0.0", "c")];
  const installed = [{ id: "alpha", version: "1.5.0", release: { identity: { source: source.url, tag: "v1.5.0", sha256: "b".repeat(64) } } }] as never;
  assert.deepEqual(versionOptions([newest, installedRelease, old], (release) => isInstalledRelease({ ...newest, ...release }, installed), { manifest: manifest("alpha", "3.0.0") }).map((o) => o.label),
    ["v2.0.0 (latest)", "v1.5.0 (installed)", "v1.0.0", "v3.0.0 (local)"]);
  assert.deepEqual(versionOptions([newest], () => false).map((o) => o.label), ["v2.0.0 (latest)"]);
  const origin: ListedMod = { kind: "remote", mod: newest, local: { id: "alpha", directory: "alpha" } };
  assert.equal(filterMods([origin], "", "local", "all", "name").length, 1);
  assert.equal(filterMods([origin], "", "remote", "all", "name").length, 1);
});

test("local checkout update detection distinguishes identical, version-bumped, and same-version rebuilt builds", () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const sha = "a".repeat(64);
  const sha2 = "b".repeat(64);
  const bundle: Bundle = {
    source: "local",
    files: new Map([
      ["mods/alpha/release.json", encode({ schema: 1, local: true, sha256: sha, mod: {} })],
      ["mods/nonlocal/release.json", encode({ schema: 1, local: false, sha256: sha, mod: {} })],
      ["mods/badjson/release.json", new TextEncoder().encode("{not-json")],
    ]),
    meta: { schema: 1, name: "tinkerglass", version: "0.1.0", sdk: "1.0.0", runtime: { files: [] }, mods: [] },
  };
  assert.equal(localCheckoutSha256(bundle, "alpha"), sha);
  assert.equal(localCheckoutSha256(bundle, "nonlocal"), undefined);
  assert.equal(localCheckoutSha256(bundle, "missing"), undefined);
  assert.equal(localCheckoutSha256(bundle, "badjson"), undefined);
  assert.equal(localCheckoutSha256(null, "alpha"), undefined);

  const installedSame = { id: "alpha", version: "0.3.0", local: { sha256: sha, meta: { schema: 1 as const, sdk: "1.0.0", manifest: manifest("alpha", "0.3.0"), files: [] } } };
  const installedOld = { id: "alpha", version: "0.2.1", local: { sha256: sha, meta: { schema: 1 as const, sdk: "1.0.0", manifest: manifest("alpha", "0.2.1"), files: [] } } };
  const installedRemote = { id: "alpha", version: "0.2.1", release: { identity: { schema: 1 as const, source: "https://github.com/owner/example", tag: "v0.2.1", sha256: sha, releaseId: 1, assetId: 2 }, manifest: manifest("alpha", "0.2.1"), files: [] } };

  const checkout030 = { manifest: manifest("alpha", "0.3.0"), sha256: sha2 };
  const checkoutSame = { manifest: manifest("alpha", "0.3.0"), sha256: sha };

  assert.equal(isSameLocalBuild(installedSame, checkoutSame), true);
  assert.equal(isSameLocalBuild(installedSame, checkout030), false);
  assert.equal(isSameLocalBuild(installedRemote, checkoutSame), false);

  assert.equal(hasLocalUpdate(installedSame, checkoutSame), false);
  assert.equal(hasLocalUpdate(installedOld, checkout030), true);
  assert.equal(hasLocalUpdate(installedSame, checkout030), true);
  assert.equal(hasLocalUpdate(installedRemote, checkout030), false);
  assert.equal(hasLocalUpdate(installedOld, { manifest: manifest("alpha", "0.3.0") }), true);
  assert.equal(hasLocalUpdate(installedSame, { manifest: manifest("alpha", "0.3.0") }), false);

  assert.deepEqual(
    versionOptions([], () => false, checkoutSame, installedSame),
    [{ value: LOCAL_VERSION, label: "v0.3.0 (local, installed)" }],
  );
  assert.deepEqual(
    versionOptions([], () => false, checkout030, installedOld),
    [
      { value: LOCAL_VERSION, label: "v0.3.0 (local)" },
      { value: INSTALLED_LOCAL_VERSION, label: "v0.2.1 (installed, local)" },
    ],
  );
  assert.deepEqual(
    versionOptions([], () => false, checkout030, installedSame),
    [
      { value: LOCAL_VERSION, label: "v0.3.0 (local, rebuilt)" },
      { value: INSTALLED_LOCAL_VERSION, label: "v0.3.0 (installed, local)" },
    ],
  );
});

test("catalog filters and sorts metadata without treating missing stars as zero", () => {
  const alpha = manifest("alpha", "1.10.0", { authors: [{ name: "Ada" }], description: "Track the horizon", maturity: "alpha" });
  const beta = manifest("beta", "1.2.0", { authors: [{ name: "Zoe" }], license: "MIT", maturity: "eol" });
  const source = modSource("https://github.com/owner/example");
  const mods: ListedMod[] = [
    { kind: "local", mod: { id: alpha.id, directory: "alpha", manifest: alpha } },
    { kind: "remote", mod: { source, tag: "v1.2.0", sha256: "a".repeat(64), id: beta.id, name: beta.name, version: beta.version, summary: beta.summary, manifest: beta, stars: 0, downloads: 0, attestations: 0 } },
    { kind: "local", mod: { id: "missing", directory: "missing" } },
  ];
  assert.deepEqual(filterMods(mods, "ADA horizon", "all", "all", "name").map((item) => item.mod.id), ["alpha"]);
  assert.deepEqual(filterMods(mods, "zv902 ^1.0.0", "local", "all", "name").map((item) => item.mod.id), ["alpha"]);
  assert.deepEqual(filterMods(mods, "MIT", "remote", "all", "name").map((item) => item.mod.id), ["beta"]);
  assert.deepEqual(filterMods(mods, "", "all", "eol", "name").map((item) => item.mod.id), ["beta"]);
  assert.deepEqual(filterMods(mods, "", "all", "alpha", "name").map((item) => item.mod.id), ["alpha"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "stars").map((item) => item.mod.id), ["beta", "alpha", "missing"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "downloads").map((item) => item.mod.id), ["beta", "alpha", "missing"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "author").map((item) => item.mod.id), ["alpha", "beta", "missing"]);
  assert.equal(mods[0].mod.id, "alpha");
});

test("catalog sorts proxy downloads and stars independently, including zero and unknown", () => {
  const m = manifest("alpha", "1.0.0");
  const remote = (id: string, downloads: number, stars: number | null): ListedMod => ({
    kind: "remote", mod: { id, name: id, summary: m.summary, version: m.version, manifest: { ...m, id, name: id },
      source: modSource(`https://github.com/owner/${id}`), tag: "v1.0.0", sha256: "a".repeat(64),
      downloads, stars, attestations: id === "alpha" ? 2 : id === "gamma" ? 1 : 0 },
  });
  const mods: ListedMod[] = [remote("alpha", 1, 9), remote("beta", 3, 0), remote("gamma", 0, null)];
  assert.deepEqual(filterMods(mods, "", "all", "all", "attestations").map((item) => item.mod.id), ["alpha", "gamma", "beta"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "name", "yes").map((item) => item.mod.id), ["alpha", "gamma"]);
  const withTrust: ListedMod[] = mods.map((item, i) => item.kind === "remote"
    ? { ...item, mod: { ...item.mod, trust: [
      { provenance: true, org: true, maintainer: false }, { provenance: false, org: false, maintainer: false },
      { provenance: true, org: false, maintainer: true }][i] } } : item);
  const ids = (trust: "all" | "provenance" | "org" | "maintainer") =>
    filterMods(withTrust, "", "all", "all", "name", "all", trust).map((item) => item.mod.id);
  assert.deepEqual(ids("all"), ["alpha", "beta", "gamma"]);
  assert.deepEqual(ids("provenance"), ["alpha", "gamma"]);
  assert.deepEqual(ids("org"), ["alpha"]);
  assert.deepEqual(ids("maintainer"), ["gamma"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "name", "all", "org"), [], "mods without verified trust never match a trust filter");
  assert.deepEqual(filterMods(mods, "", "all", "all", "downloads").map((item) => item.mod.id), ["beta", "alpha", "gamma"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "stars").map((item) => item.mod.id), ["alpha", "beta", "gamma"]);
});

test("catalog groups cached releases by source and selects compatible non-yanked versions", () => {
  const source = modSource("https://github.com/owner/example");
  const version = (tag: string, range: string, yanked?: string): KnownMod => {
    const m = manifest("alpha", tag.slice(1), { platforms: { zv902: range } });
    return { source, tag, sha256: "a".repeat(64), attestations: 0, id: m.id, name: m.name,
      summary: m.summary, version: m.version, manifest: m, downloads: 0, stars: null, ...(yanked !== undefined ? { yanked } : {}) };
  };
  const versions = [version("v1.0.0", "^1.0.0"), version("v2.0.0", "^2.0.0"),
    version("v1.1.0", "^1.0.0"), version("v1.2.0", "^1.0.0", "unsafe"), version("v1.3.0", "^1.0.0", "")];
  assert.deepEqual(compatibleReleases(versions, "zv902", "1.0.1600").map((mod) => mod.tag), ["v1.1.0", "v1.0.0"]);
  const compatible = compatibleReleases(versions, "zv902", "1.0.1600");
  assert.deepEqual(catalogReleases(compatible, {}).map((mod) => mod.tag), ["v1.1.0"]);
  assert.deepEqual(catalogReleases(compatible, { [modSelectionKey(versions[0])]: modVariantKey(versions[0]) }).map((mod) => mod.tag), ["v1.0.0"]);
  assert.deepEqual(catalogReleases(compatibleReleases(versions, "zv902", "3.0.0"), {}), []);
  assert.deepEqual(catalogReleases(compatibleReleases(versions, "zv902", ""), {}), []);
  assert.deepEqual(catalogReleases(compatibleReleases(versions, "zv902", "", true), {}).map((mod) => mod.tag), ["v2.0.0"]);
  assert.equal(compatibleManifest(versions[0].manifest, "zv902", "2.0.0"), false);
  const sdk2 = { ...versions[2], manifest: { ...versions[2].manifest, sdk: "^2.0.0" } };
  assert.deepEqual(catalogReleases(compatibleReleases([sdk2, versions[0]], "zv902", "1.0.1600", false, "1.0.0"), {})
    .map((mod) => mod.tag), ["v1.0.0"]);
  assert.deepEqual(catalogReleases(compatibleReleases([sdk2, versions[0]], "zv902", "1.0.1600", false, "2.0.0"), {})
    .map((mod) => mod.tag), ["v1.1.0"]);
  assert.equal(compatibleManifest(sdk2.manifest, "zv902", "1.0.1600", false, "1.0.0"), false);
  assert.equal(compatibleManifest(validateManifest({ schema: 2, id: "legacy", name: "Legacy", version: "1",
    summary: "test", build: { preload: { src: ["main.c"] } } }), "zv902", "invalid"), true);
  assert.throws(() => compatibleReleases(versions, "zv902", "invalid"), /invalid firmware version/);
});

test("installed versions stay selected, can be removed, and untrusted variants stay hidden", () => {
  const source = modSource("https://github.com/tinkerglass-org/example");
  const m = manifest("alpha", "1.0.0");
  const old = { source, tag: "v1.0.0", sha256: "a".repeat(64), id: m.id, name: m.name,
    summary: m.summary, version: m.version, manifest: m, downloads: 0, stars: null, attestations: 1, trusted: true };
  const newer = { ...old, tag: "v1.1.0", version: "1.1.0", manifest: manifest("alpha", "1.1.0"), sha256: "b".repeat(64) };
  const untrusted = { ...newer, tag: "v1.2.0", version: "1.2.0", trusted: false };
  const installed: InstalledMods["mods"] = [{ id: "alpha", version: old.version, release: {
    identity: { schema: 1, source: source.url, tag: old.tag, sha256: old.sha256, releaseId: 1, assetId: 2 },
    manifest: m, files: [],
  } }];
  const choices = catalogChoices([old, newer, untrusted], installed, false, "zv902", "1.0.1600");
  assert.deepEqual(choices.map((mod) => mod.tag), ["v1.1.0", "v1.0.0"]);
  assert.ok(isInstalledRelease(old, installed));
  assert.equal(isInstalledRelease(newer, installed), false);
  assert.equal(catalogReleases(choices, { [modSelectionKey(old)]: modVariantKey(old) })[0].tag, old.tag);
  assert.deepEqual(marketplaceSelection(old, true, installed, [], []), { requests: [], removed: ["alpha"] });
  assert.deepEqual(marketplaceSelection(old, false, installed, [], ["alpha"]), { requests: [], removed: [] });
  assert.deepEqual(marketplaceSelection(newer, false, installed, [], ["alpha"]), { requests: [newer], removed: [] });
  assert.deepEqual(marketplaceSelection(newer, true, installed, [newer], []), { requests: [], removed: ["alpha"] });
  const legacy = [{ id: "alpha", version: "0.9.0" }] as InstalledMods["mods"];
  assert.equal(isLegacyMod(legacy[0]), true);
  assert.equal(isLegacyMod(installed[0]), false);
  assert.deepEqual(marketplaceSelection(newer, false, legacy, [], []), { requests: [newer], removed: [] }, "selecting a legacy mod's release migrates it");
  assert.deepEqual(marketplaceSelection(newer, true, legacy, [newer], []), { requests: [], removed: ["alpha"] }, "unselecting it removes the legacy mod");
  const localInstalled = [{
    id: "alpha", version: "0.9.0", release: null,
    local: { sha256: "f".repeat(64), meta: { schema: 1, sdk: "1.0.0", manifest: m, files: [] } },
  }] as InstalledMods["mods"];
  assert.deepEqual(marketplaceSelection(newer, false, localInstalled, [], []), { requests: [newer], removed: [] }, "selecting a release replaces a locally-installed mod");
  assert.deepEqual(marketplaceSelection(newer, true, localInstalled, [newer], []), { requests: [], removed: ["alpha"] }, "unselecting it removes the locally-installed mod");
  assert.equal(catalogChoices([untrusted], installed, false, "zv902", "1.0.1600").length, 0);
  assert.equal(catalogChoices([untrusted], installed, true, "zv902", "1.0.1600").length, 1);
  assert.equal(catalogChoices([{ ...old, yanked: "unsafe" }], installed, false, "zv902", "2.0.0").length, 1);
});

test("available updates use the newest compatible non-yanked release from the installed source", () => {
  const source = modSource("https://github.com/tinkerglass-org/example");
  const base = manifest("alpha", "1.0.0");
  const mod = (version: string, extra: Partial<KnownMod> = {}): KnownMod => ({
    source, id: "alpha", name: "Alpha", summary: base.summary, tag: `v${version}`, version,
    manifest: manifest("alpha", version), sha256: "a".repeat(64), downloads: 0, stars: null, attestations: 1, ...extra,
  });
  const installed: InstalledMods["mods"][number] = { id: "alpha", version: "1.0.0", release: {
    identity: { schema: 1, source: source.url, tag: "v1.0.0", sha256: "a".repeat(64), releaseId: 1, assetId: 2 },
    manifest: base, files: [],
  } };
  const newer = mod("1.2.0"), variant = mod("1.2.0", { sha256: "b".repeat(64) });
  const choices = catalogChoices([
    { ...mod("1.1.0"), trusted: true }, { ...newer, trusted: true }, { ...variant, trusted: true },
    { ...mod("1.3.0", { yanked: "unsafe" }), trusted: true },
    { ...mod("2.0.0", { manifest: manifest("alpha", "2.0.0", { platforms: { zv902: "^2.0.0" } }) }), trusted: true },
    { ...mod("3.0.0", { source: modSource("https://github.com/other/example") }), trusted: true },
    { ...mod("4.0.0"), trusted: false },
  ], [installed], false, "zv902", "1.0.1600");
  assert.deepEqual(availableUpdates(installed, choices).map(({ sha256 }) => sha256), [newer.sha256, variant.sha256]);
  assert.deepEqual(availableUpdates({ ...installed, release: null }, choices), []);
  assert.deepEqual(availableUpdates(installed, [mod("2.0.0-rc.1")]), []);
});

test("license links use SPDX license pages only for single identifiers", () => {
  assert.equal(spdxLicenseUrl("AGPL-3.0-or-later"), "https://spdx.org/licenses/AGPL-3.0-or-later.html");
  assert.equal(spdxLicenseUrl("MIT"), "https://spdx.org/licenses/MIT.html");
  for (const license of ["MIT OR Apache-2.0", "LicenseRef-custom", "NONE", "../MIT", "MIT?x=1"])
    assert.equal(spdxLicenseUrl(license), null);
});

test("mod details reject route parameters no link produces", async () => {
  const deps = { locals: [], listKnownMods: async () => [], currentBundle: () => null, installedSnapshot: async () => null,
    platform: "zv902", firmware: "1.0.1600",
    loadBundle: async (): Promise<Bundle> => { throw new Error("unreachable"); } };
  const targets: ModDetailsTarget[] = [
    { kind: "local", directory: "." }, { kind: "local", directory: ".." }, { kind: "local", directory: "../example" },
    { kind: "installed", id: "x" }, { kind: "installed", id: "" },
    { kind: "remote", source: "https://github.com/a/b/c" }, { kind: "remote", source: "https://user@github.com/a/b" },
    { kind: "remote", source: "https://github.com/a/b?x=1" }, { kind: "remote", source: "https://GitHub.com/a/b" },
    { kind: "remote", source: "https://github.com/a/b", tag: "v1/escape" },
    { kind: "remote", source: "https://github.com/a/b", sha256: "invalid" },
  ];
  for (const target of targets) await assert.rejects(loadModDetails(target, deps), /Invalid|expected/, JSON.stringify(target));
});

test("catalog and details preserve same-tag variant digests", async () => {
  const source = modSource("https://github.com/owner/example");
  const base = manifest("alpha", "1.0.0");
  const first: KnownMod = { source, tag: "v1.0.0", sha256: "a".repeat(64), id: "alpha",
    name: base.name, version: base.version, summary: base.summary, manifest: base, stars: null, downloads: 0, attestations: 0 };
  const second: KnownMod = { ...first, sha256: "b".repeat(64), manifest: { ...base, summary: "Second" } };
  const key = modSelectionKey(first);
  assert.equal(catalogReleases(compatibleReleases([first, second], "zv902", "1.0.1600"), { [key]: modVariantKey(second) })[0].sha256, second.sha256);
  const incompatible = { ...first, manifest: { ...base, platforms: { zv902: "^2.0.0" } } };
  const deps = { locals: [], platform: "zv902", firmware: "1.0.1600", listKnownMods: async () => [incompatible, second],
    currentBundle: () => null, installedSnapshot: async () => null,
    loadBundle: async (): Promise<Bundle> => ({ source: "local", files: new Map(), meta: {
      schema: 1, name: "tinkerglass", version: "0.1.0", sdk: "1.0.0", runtime: { files: [] }, mods: [],
    } }) };
  const target = { kind: "remote" as const, source: source.url, tag: first.tag, id: first.id };
  assert.equal((await loadModDetails(target, deps)).digest, second.sha256);
  const withInstalled = { ...deps, installedSnapshot: async () => ({ mods: [{ id: "alpha", version: "1.0.0",
    release: { identity: { source: source.url, tag: second.tag, sha256: second.sha256 } } }] }) as never };
  assert.deepEqual((await loadModDetails(target, withInstalled)).installedVariants, [modVariantKey(second)]);
  assert.deepEqual((await loadModDetails(target, { ...deps, installedSnapshot: async () => { throw new Error("offline"); } })).installedVariants, []);
  assert.equal((await loadModDetails({ ...target, sha256: first.sha256 }, deps)).digest, first.sha256);
  const all = await loadModDetails({ ...target, sha256: second.sha256 }, { ...deps, listKnownMods: async () => [first, second] });
  assert.deepEqual(all.versions?.map((version) => version.sha256), [first.sha256, second.sha256]);
  await assert.rejects(loadModDetails({ ...target, sha256: "c".repeat(64) }, deps), /not in the marketplace/);
  const other = { ...second, id: "beta", manifest: manifest("beta", second.version), sha256: "c".repeat(64) };
  const multi = { ...deps, listKnownMods: async () => [first, second, other] };
  const unqualified = await loadModDetails({ kind: "remote", source: source.url, tag: first.tag }, multi);
  assert.equal(unqualified.id, "alpha");
  assert.deepEqual(unqualified.versions?.map((version) => version.sha256), [first.sha256, second.sha256]);
  const otherDetails = await loadModDetails({ kind: "remote", source: source.url, tag: first.tag, sha256: other.sha256 }, multi);
  assert.equal(otherDetails.id, "beta");
  assert.deepEqual(otherDetails.versions?.map((version) => version.sha256), [other.sha256]);
});

test("mod details resolve the exact source, checkout, or installed version", async () => {
  const local = manifest("alpha", "1.0.0");
  const released = manifest("alpha", "2.0.0", { description: "Released" });
  const source = modSource("https://github.com/owner/example");
  const mod: KnownMod = { source, tag: "v2.0.0", sha256: "a".repeat(64), id: "alpha",
    name: released.name, version: released.version, summary: released.summary, manifest: released, stars: 4, downloads: 3, attestations: 0 };
  const older: KnownMod = { ...mod, tag: "v1.0.0", version: local.version, manifest: local };
  const incompatible: KnownMod = { ...mod, tag: "v3.0.0", version: "3.0.0",
    manifest: manifest("alpha", "3.0.0", { platforms: { zv902: "^2.0.0" } }) };
  const bundle: Bundle = { source: "local", files: new Map(), meta: {
    schema: 1, name: "tinkerglass", version: "0.1.0", sdk: "1.0.0", runtime: { files: [] }, mods: [{ manifest: local, files: [] }],
  } };
  let snapshot: InstalledMods | null = { dir: "test", version: "1.0.0", mods: [
    { id: "alpha", version: "1.0.0", release: null },
  ] };
  const deps = { locals: [{ id: "alpha", directory: "checkout-name" }], platform: "zv902", firmware: "1.0.1600",
    listKnownMods: async () => [incompatible, mod, older], loadBundle: async () => bundle,
    currentBundle: () => bundle, installedSnapshot: async () => snapshot };
  assert.equal((await loadModDetails({ kind: "remote", source: source.url }, deps)).manifest.version, "2.0.0");
  const noBundle = { ...deps, loadBundle: async (): Promise<Bundle> => { throw new Error("bundle unavailable"); } };
  assert.equal((await loadModDetails({ kind: "remote", source: source.url }, noBundle)).manifest.version, "2.0.0");
  await assert.rejects(loadModDetails({ kind: "local", directory: "checkout-name" }, noBundle), /bundle unavailable/);
  assert.equal((await loadModDetails({ kind: "remote", source: source.url }, { ...deps, firmware: "" })).manifest.version, "3.0.0");
  assert.equal((await loadModDetails({ kind: "remote", source: source.url, tag: "v2.0.0" }, deps)).tag, "v2.0.0");
  const oldDetails = await loadModDetails({ kind: "remote", source: source.url, tag: "v1.0.0" }, deps);
  assert.equal(oldDetails.manifest.version, "1.0.0");
  assert.deepEqual(oldDetails.versions?.map(({ tag }) => tag), ["v2.0.0", "v1.0.0"]);
  const otherDetails = await loadModDetails({ kind: "remote", source: source.url, tag: "v3.0.0" }, deps);
  assert.equal(otherDetails.manifest.version, "3.0.0");
  assert.deepEqual(otherDetails.versions?.map(({ tag }) => tag), ["v2.0.0", "v1.0.0"]);
  await assert.rejects(loadModDetails({ kind: "remote", source: source.url, tag: "v4.0.0" }, deps), /not in the marketplace/);
  assert.equal((await loadModDetails({ kind: "local", directory: "checkout-name" }, deps)).manifest.version, "1.0.0");
  assert.equal((await loadModDetails({ kind: "installed", id: "alpha" }, deps)).manifest.version, "1.0.0");
  await assert.rejects(loadModDetails({ kind: "remote", source: "https://github.com/other/example" }, deps), /not in the marketplace/);
  await assert.rejects(loadModDetails({ kind: "local", directory: "alpha" }, deps), /not available/);
  const rootDeps = { ...deps, locals: [{ id: "alpha", directory: "" }] };
  assert.equal((await loadModDetails({ kind: "local", directory: "" }, rootDeps)).manifest.version, "1.0.0");
  snapshot = { ...snapshot, mods: [{ id: "alpha", version: "2.0.0", release: {
    manifest: released, files: [], identity: { schema: 1, source: source.url, tag: "v2.0.0",
      releaseId: 1, assetId: 2, sha256: mod.sha256 },
  } }] };
  const installed = await loadModDetails({ kind: "installed", id: "alpha" }, deps);
  assert.equal(installed.manifest.version, "2.0.0");
  assert.equal(installed.tag, "v2.0.0");
  snapshot = { ...snapshot, mods: [{ id: "alpha", version: "2.0.0", release: null }] };
  await assert.rejects(loadModDetails({ kind: "installed", id: "alpha" }, deps), /No metadata/);
  snapshot = null;
  await assert.rejects(loadModDetails({ kind: "installed", id: "alpha" }, deps), /not installed/);
});

test("review warns for unverified releases and local archives, not verified releases or removals", () => {
  const local = manifest("alpha", "1.0.0", { maturity: "alpha" });
  const remote = manifest("beta", "1.0.0");
  const zip = manifest("gamma", "1.0.0", { maturity: "beta" });
  const identity = { schema: 1 as const, source: "https://github.com/owner/example", tag: "v1.0.0", releaseId: 1, assetId: 2, sha256: "a".repeat(64) };
  const prepared = {
    plan: { mods: [local, remote, zip].map((item) => ({ manifest: item, files: [] })) },
    changes: [
      { id: "alpha", action: "add-local", from: null, to: { version: "1.0.0", identity: null, capabilities: [] } },
      { id: "beta", action: "keep", from: null, to: { version: "1.0.0", identity, capabilities: [] } },
      { id: "gamma", action: "add", from: null, to: { version: "1.0.0", identity: null, localSha256: "b".repeat(64), capabilities: [], panel: false } },
      { id: "removed", action: "remove", from: { version: "1.0.0", identity }, to: null },
    ],
  } satisfies Parameters<typeof reviewWarnings>[0];
  assert.deepEqual(reviewWarnings(prepared).untrusted, ["beta", "gamma"]);
  const result = reviewWarnings(prepared, ["beta", "gamma"]);
  assert.deepEqual(result.untrusted, ["gamma"]);
  assert.deepEqual(result.experimental, ["alpha", "gamma"]);
});

test("the plan says what happens to tinkerglass itself", () => {
  assert.equal(platformAction(null, "0.3.0"), "install");
  assert.equal(platformAction("0.3.0", "0.3.0"), "keep");
  assert.equal(platformAction("0.2.0", "0.3.0"), "update");
  assert.equal(platformAction("0.3.0", "0.2.0", true), "downgrade");
  assert.equal(platformAction("0.3.0-dev-b", "0.3.0-dev-a"), "update", "the install flow decides what a downgrade is");
});

test("a mod update to an older version is shown as a downgrade", () => {
  const side = (version: string) => ({ version, identity: null, capabilities: [] });
  const change = (from: string, to: string) => ({ id: "alpha", action: "update" as const, from: side(from), to: side(to) });
  assert.equal(changeAction(change("1.2.0", "1.1.0")), "downgrade");
  assert.equal(changeAction(change("1.1.0", "1.2.0")), "update");
  assert.equal(changeAction(change("1.1.0", "1.1.0")), "update");
  assert.equal(changeAction({ id: "alpha", action: "keep", from: side("1.2.0"), to: side("1.1.0") }), "keep");
});
