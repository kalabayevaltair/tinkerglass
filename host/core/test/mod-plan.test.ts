import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex, type Bundle } from "../src/bundle.ts";
import { device } from "../src/contract.ts";
import type { GitHubRelease } from "../src/github-mod.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { releaseIdentity } from "../src/mod/identity.ts";
import type { InstalledMods } from "../src/mod/installed.ts";
import { localBuildRelease, localPlatformBundle, planLocalMods, planMarketplace, planMarketplaceUpdates } from "../src/mod/plan.ts";
import { downloadProxiedMod } from "../src/mod/proxy.ts";
import { readModRelease, writeModRelease, type ModReleaseMeta } from "../src/mod/release.ts";
import { githubModSource, modSource } from "../src/mod/source.ts";
import { fitsRamInstall } from "../src/plan.ts";

test("RAM install size limit matches the device boundary", () => {
  const limit = Math.floor(device.limits.ram_bytes / 3);
  const entry = { path: "test", size: limit, sha256: "", mode: "0644" as const, label: "file" as const };
  const file = { path: entry.path, entry, data: new Uint8Array(limit) };
  assert.equal(fitsRamInstall({ files: [file] }), true);
  assert.equal(fitsRamInstall({ files: [file, { ...file, data: new Uint8Array(1) }] }), false);
});

async function fixture(id: string, owner = "owner", version = "1.0.0", extra: Record<string, unknown> = {}): Promise<GitHubRelease> {
  const source = githubModSource(`https://github.com/${owner}/tinkerglass-mod-${id}`);
  const path = `mods/${id}/${id}.so`;
  const data = new TextEncoder().encode(`${id} ${version}`);
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk,
    manifest: validateManifest({
      schema: 3, id, name: id, version, summary: "test", sdk: "^1.0.0",
      platforms: { zv902: "1.0.1600" },
      build: { preload: { src: ["main.c"] } }, ...extra,
    }),
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  const archive = writeModRelease(meta, new Map([[path, data]]));
  const tag = `v${version}`;
  return { source, archive, tag, releaseId: 1, assetId: 2, digest: await sha256Hex(archive),
    mod: await readModRelease(archive, tag) };
}

async function platformFixture(): Promise<Bundle> {
  const data = new TextEncoder().encode("runtime");
  const sha256 = await sha256Hex(data);
  const files = [
    { path: device.files.tgd, mode: "0755" as const, label: "exec" as const },
    { path: device.files.usbd, mode: "0755" as const, label: "exec" as const },
    { path: device.files.loader, mode: "0644" as const, label: "lib" as const },
    { path: device.files.boot_rc, mode: "0644" as const, label: "file" as const },
  ].map((file) => ({ ...file, size: data.length, sha256 }));
  return {
    source: "local", files: new Map(files.map((file) => [file.path, data])),
    meta: { schema: 1, name: "tinkerglass", version: "0.1.1", sdk: device.sdk, runtime: { files }, mods: [] },
  };
}

function snapshot(releases: GitHubRelease[], legacy: string[] = []): InstalledMods {
  return { dir: "v0.1.1-00000000", version: "0.1.1", mods: [
    ...releases.map((release) => ({ id: release.mod.meta.manifest.id, version: release.mod.meta.manifest.version,
      release: { identity: releaseIdentity(release), manifest: release.mod.meta.manifest, files: release.mod.meta.files } })),
    ...legacy.map((id) => ({ id, version: "1.0.0", release: null })),
  ] };
}

test("downgrade plans can remove or replace a newer SDK local mod", async () => {
  const platform = await platformFixture();
  const replacement = await fixture("alpha");
  const installed: InstalledMods = { dir: "v0.2.0-00000000", version: "0.2.0", mods: [{
    id: "alpha", version: "1.0.0", release: null,
    local: { sha256: replacement.digest, meta: { ...replacement.mod.meta, sdk: "999.0.0" } },
  }] };
  const unexpected = async () => { throw new Error("unexpected read"); };
  const removed = await planMarketplace(platform, installed, [], ["alpha"], null, unexpected, unexpected);
  assert.equal(removed.changes[0].action, "remove");
  const replaced = await planMarketplace(platform, installed, [replacement.source], [], null, unexpected, async () => replacement);
  assert.equal(replaced.changes[0].to?.identity?.sha256, replacement.digest);
});

test("marketplace plans from local development bundles exclude local mod files", async () => {
  const platform = await platformFixture();
  const local = await fixture("alpha", "local");
  const remote = await fixture("beta");
  const bundle: Bundle = {
    ...platform,
    meta: { ...platform.meta, mods: [{ manifest: local.mod.meta.manifest, files: local.mod.meta.files }] },
    files: new Map([...platform.files, ...local.mod.files]),
  };
  const extracted = localPlatformBundle(bundle);
  const preview = await planMarketplace(extracted, null, [remote.source], [], null, async () => remote, async () => remote);
  assert.deepEqual(preview.plan.mods.map((mod) => mod.manifest.id), ["beta"]);
  assert.ok(!preview.bundle.files.has("mods/alpha/alpha.so"));
  const missing = { ...bundle, files: new Map() };
  assert.throws(() => localPlatformBundle(missing), /bundle lacks/);
});

test("marketplace plans combine checkout replacements, removals and remote additions", async () => {
  const platform = await platformFixture();
  const installed = await fixture("alpha");
  const removed = await fixture("beta");
  const checkout = await fixture("alpha", "local", "1.1.0");
  const remote = await fixture("gamma");
  const bundle: Bundle = {
    ...platform,
    meta: { ...platform.meta, mods: [{ manifest: checkout.mod.meta.manifest, files: checkout.mod.meta.files }] },
    files: new Map([...platform.files, ...checkout.mod.files]),
  };
  const local = await localBuildRelease(bundle, bundle.meta.mods[0]);
  const unexpected = async () => { throw new Error("unexpected read"); };
  const result = await planMarketplace(localPlatformBundle(bundle), snapshot([installed, removed]),
    [remote.source], ["beta"], null, unexpected, async () => remote, [local]);
  assert.deepEqual(result.changes.map(({ id, action }) => [id, action]),
    [["alpha", "replace-source"], ["beta", "remove"], ["gamma", "add"]]);
  assert.deepEqual(result.plan.mods.map((mod) => mod.manifest.id).sort(), ["alpha", "gamma"]);
  await assert.rejects(planMarketplace(localPlatformBundle(bundle), snapshot([installed]), [installed.source], [],
    null, unexpected, async () => installed, [local]), /duplicate requested mod id alpha/);
});

test("plans check mods against the connected goggles' platform, not the build's default", async () => {
  const platform = await platformFixture();
  const both = await fixture("alpha", "owner", "1.0.0", { platforms: { zv902: "1.0.1600", zv300: "1.0.900" } });
  const g3 = await fixture("beta");
  const read = async () => both;
  const onN3 = [undefined, undefined, "zv300"] as const;
  const plan = await planMarketplace(platform, null, [both.source], [], "01.00.0900", read, read, ...onN3);
  assert.deepEqual(plan.plan.mods.map((mod) => mod.manifest.id), ["alpha"]);
  await planMarketplaceUpdates(platform, snapshot([both]), [], "01.00.0900", read, read, undefined, "zv300");
  await assert.rejects(planMarketplace(platform, null, [g3.source], [], "01.00.0900", read, async () => g3, ...onN3), /not compatible with zv300/);

  const bundle: Bundle = {
    ...platform,
    meta: { ...platform.meta, mods: [{ manifest: both.mod.meta.manifest, files: both.mod.meta.files }] },
    files: new Map([...platform.files, ...both.mod.files]),
  };
  await planLocalMods(bundle, null, ["alpha"], "01.00.0900", read, undefined, undefined, "zv300");
});

test("local RAM preview retains exact releases and explicitly replaces only selected IDs", async () => {
  const platform = await platformFixture();
  const alpha = await fixture("alpha");
  const beta = await fixture("beta");
  const local = await fixture("alpha", "local", "1.1.0");
  const bundle: Bundle = {
    ...platform,
    meta: { ...platform.meta, mods: [{ manifest: local.mod.meta.manifest, files: local.mod.meta.files }] },
    files: new Map([...platform.files, ...local.mod.files]),
  };
  const exact = async (source: typeof beta.source) => {
    assert.equal(source.url, beta.source.url);
    return beta;
  };
  const result = await planLocalMods(bundle, snapshot([alpha, beta]), ["alpha"], null, exact);
  assert.deepEqual(result.changes.map((c) => [c.id, c.action]), [["beta", "keep"], ["alpha", "replace-with-local"]]);
  assert.equal(result.changes[1].from?.identity?.source, alpha.source.url);
  assert.ok(result.plan.files.some((f) => f.path === "mods/beta/release.json"));
  const metadata = result.bundle.files.get("mods/alpha/release.json");
  assert.ok(metadata);
  const saved = JSON.parse(new TextDecoder().decode(metadata)) as { local: boolean; sha256: string; mod: ModReleaseMeta };
  assert.equal(saved.local, true);
  const reconstituted = await readModRelease(writeModRelease(saved.mod, local.mod.files));
  assert.deepEqual(reconstituted.meta, local.mod.meta);
  const retained = snapshot([beta]);
  retained.mods.push({ id: "alpha", version: "1.1.0", release: null,
    local: { sha256: saved.sha256, meta: saved.mod } });
  const gamma = await fixture("gamma", "local");
  const nextBundle: Bundle = { ...platform,
    meta: { ...platform.meta, mods: [{ manifest: gamma.mod.meta.manifest, files: gamma.mod.meta.files }] },
    files: new Map([...platform.files, ...gamma.mod.files]) };
  const next = await planLocalMods(nextBundle, retained, ["gamma"], null, exact,
    async () => ({ sha256: saved.sha256, mod: reconstituted }));
  assert.deepEqual(next.changes.map((change) => [change.id, change.action]),
    [["beta", "keep"], ["alpha", "keep"], ["gamma", "add-local"]]);
  assert.equal(result.plan.mods.find((m) => m.manifest.id === "alpha")?.manifest.version, "1.1.0");
  await assert.rejects(planLocalMods(bundle, snapshot([beta]), ["alpha"], null,
    async () => { throw new Error("cache missing"); }), /cache missing/);
  await assert.rejects(planLocalMods(bundle, snapshot([beta], ["legacy"]), ["alpha"], null, exact), /legacy/);
  await assert.rejects(planLocalMods(bundle, null, ["alpha", "alpha"], null, exact), /distinct/);
  await assert.rejects(planLocalMods(bundle, null, ["missing"], null, exact), /missing/);
  const legacy = await planLocalMods(bundle, snapshot([], ["alpha"]), ["alpha"], null, exact);
  assert.equal(legacy.changes[0].action, "replace-with-local");
  assert.equal(legacy.changes[0].from?.identity, null);
  const incompatible = await fixture("alpha", "local", "2.0.0", { conflicts: { beta: "*" } });
  const conflicted = {
    ...bundle,
    meta: { ...bundle.meta, mods: [{ manifest: incompatible.mod.meta.manifest, files: incompatible.mod.meta.files }] },
    files: new Map([...platform.files, ...incompatible.mod.files]),
  };
  await assert.rejects(planLocalMods(conflicted, snapshot([beta]), ["alpha"], null, exact), /conflicts with beta/);
});

test("local RAM preview retains proxied releases and installed ZIP mods", async () => {
  const platform = await platformFixture();
  const alpha = await fixture("alpha", "local");
  const beta = await fixture("beta");
  const gamma = await fixture("gamma", "owner", "1.0.0", { capabilities: ["controls audio"] });
  const installed = snapshot([beta]);
  installed.mods.push({ id: "gamma", version: "1.0.0", release: null,
    local: { sha256: gamma.digest, meta: gamma.mod.meta } });
  const bundle: Bundle = { ...platform,
    meta: { ...platform.meta, mods: [{ manifest: alpha.mod.meta.manifest, files: alpha.mod.meta.files }] },
    files: new Map([...platform.files, ...alpha.mod.files]) };
  const fetchBefore = globalThis.fetch;
  const requests: string[] = [];
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/mods")) return Response.json({ mods: { beta: [{ sha256: beta.digest }] } });
      requests.push(url);
      return new Response(beta.archive, { headers: {
        "x-mod-tag": beta.tag, "x-mod-sha256": beta.digest,
        "x-mod-release-id": String(beta.releaseId), "x-mod-asset-id": String(beta.assetId),
      } });
    };
    const readExact = (source: typeof beta.source, identity: { tag: string; sha256: string }) =>
      downloadProxiedMod("https://proxy.example", source, identity.tag, { allowUntrusted: true, sha256: identity.sha256 });
    const readLocal = async () => ({ sha256: gamma.digest, mod: gamma.mod });
    const result = await planLocalMods(bundle, installed, ["alpha"], null, readExact, readLocal);
    assert.deepEqual(requests, [
      `https://proxy.example/repos/github.com/owner/tinkerglass-mod-beta/-/releases/v1.0.0/mods/beta/variants/${beta.digest}/archive`,
    ]);
    assert.deepEqual(result.changes.map((change) => [change.id, change.action]), [
      ["beta", "keep"], ["gamma", "keep"], ["alpha", "add-local"],
    ]);
    assert.equal(result.changes[1].to.localSha256, gamma.digest);
    assert.deepEqual(result.changes[1].to.capabilities, ["controls audio"]);
    assert.ok(result.plan.files.some((file) => file.path === "mods/gamma/release.json"));
    await assert.rejects(planLocalMods(bundle, installed, ["alpha"], null, readExact,
      async () => ({ sha256: "0".repeat(64), mod: gamma.mod })), /installed local mod changed/);
    const replacement = { ...bundle,
      meta: { ...bundle.meta, mods: [{ manifest: gamma.mod.meta.manifest, files: gamma.mod.meta.files }] },
      files: new Map([...platform.files, ...gamma.mod.files]) };
    const replaced = await planLocalMods(replacement, installed, ["gamma"], null, readExact);
    assert.equal(replaced.changes[1].action, "replace-with-local");
    assert.equal(replaced.changes[1].from?.localSha256, gamma.digest);
  } finally { globalThis.fetch = fetchBefore; }
});

test("local RAM preview combines selected proxy releases with local mods", async () => {
  const platform = await platformFixture();
  const alpha = await fixture("alpha", "local", "1.0.0", { requires: { beta: "^1.0.0" } });
  const oldBeta = await fixture("beta");
  const beta = await fixture("beta", "owner", "1.1.0", { requires: { alpha: "^1.0.0" }, capabilities: ["controls audio"] });
  const gamma = await fixture("gamma");
  const bundle: Bundle = { ...platform,
    meta: { ...platform.meta, mods: [{ manifest: alpha.mod.meta.manifest, files: alpha.mod.meta.files }] },
    files: new Map([...platform.files, ...alpha.mod.files]) };
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      const release = url.includes("/tinkerglass-mod-beta") ? beta : gamma;
      if (/\/repos\/github\.com\/owner\/[^/]+$/.test(new URL(url).pathname))
        return Response.json({ error: "repository not found" }, { status: 404 });
      if (url.endsWith("/-/latest"))
        return Response.json({ tag: release.tag, repo: { url: release.source.url, releases: [{ tag: release.tag, releaseId: release.releaseId, mods: {
          [release.mod.meta.manifest.id]: [{ assetId: release.assetId, sha256: release.digest,
            size: release.archive.length, manifest: release.mod.meta.manifest }],
        } }] } });
      if (url.endsWith("/mods")) return Response.json({ mods: {
        [release.mod.meta.manifest.id]: [{ sha256: release.digest }],
      } });
      requests.push(url);
      return new Response(release.archive, { headers: {
        "x-mod-tag": release.tag, "x-mod-sha256": release.digest,
        "x-mod-release-id": String(release.releaseId), "x-mod-asset-id": String(release.assetId),
      } });
    };
    const read = (source: typeof beta.source, tag?: string, variant?: { id?: string; sha256?: string }) =>
      downloadProxiedMod("https://proxy.example", source, tag, {
        allowUntrusted: true, ...(variant?.id ? { modId: variant.id } : {}),
        ...(variant?.sha256 ? { sha256: variant.sha256 } : {}),
      });
    const result = await planLocalMods(bundle, snapshot([oldBeta, gamma]), ["alpha"], null,
      (source, identity) => read(source, identity.tag), undefined,
      { sources: [beta.source], readLatest: read });
    assert.deepEqual(requests, [
      `https://proxy.example/repos/github.com/owner/tinkerglass-mod-beta/-/releases/v1.1.0/mods/beta/variants/${beta.digest}/archive`,
      `https://proxy.example/repos/github.com/owner/tinkerglass-mod-gamma/-/releases/v1.0.0/mods/gamma/variants/${gamma.digest}/archive`,
    ]);
    assert.deepEqual(result.changes.map((change) => [change.id, change.action]),
      [["gamma", "keep"], ["beta", "update"], ["alpha", "add-local"]]);
    assert.equal(result.changes[1].from?.identity?.sha256, oldBeta.digest);
    assert.equal(result.changes[1].to.identity?.sha256, beta.digest);
    assert.deepEqual(result.changes[1].to.capabilities, ["controls audio"]);
    assert.ok(result.plan.files.some((file) => file.path === "mods/beta/release.json"));
    assert.ok(result.plan.files.some((file) => file.path === "mods/alpha/alpha.so"));
    const conflict = await fixture("alpha");
    const latest = async () => conflict;
    await assert.rejects(planLocalMods(bundle, null, ["alpha"], null, read, undefined,
      { sources: [conflict.source], readLatest: latest }), /both a local directory and a repository/);
    await assert.rejects(planLocalMods(bundle, null, ["alpha"], null, read, undefined,
      { sources: [beta.source, beta.source], readLatest: read }), /duplicate requested mod/);
    await assert.rejects(planLocalMods(bundle, null, ["alpha"], null, read, undefined,
      { sources: [beta.source], readLatest: async () => { throw new Error("offline"); } }), /cannot resolve.*offline/);
    const older = await planLocalMods(bundle, snapshot([oldBeta, gamma]), ["alpha"], null,
      (source, identity) => read(source, identity.tag), undefined,
      { sources: [oldBeta.source], readLatest: async () => oldBeta });
    assert.notEqual(result.plan.index, older.plan.index);
  } finally { globalThis.fetch = originalFetch; }
});

test("marketplace preview retains exact releases and reports explicit changes", async () => {
  const platform = await platformFixture();
  const alpha = await fixture("alpha");
  const update = await fixture("alpha", "owner", "1.1.0");
  const beta = await fixture("beta", "owner", "1.0.0", { capabilities: ["controls audio"] });
  const installed = snapshot([alpha], ["legacy"]);
  const exact = async () => alpha;
  const latest = async () => update;
  await assert.rejects(planMarketplace(platform, installed, [], [], null, exact, latest), /legacy/);
  const kept = await planMarketplace(platform, installed, [], ["legacy"], null, exact, latest);
  assert.deepEqual(kept.changes.map((c) => [c.id, c.action]), [["alpha", "keep"], ["legacy", "remove"]]);
  assert.equal(kept.changes[0].to?.identity.sha256, alpha.digest);
  const updated = await planMarketplace(platform, installed, [alpha.source, beta.source], ["legacy"], null, exact,
    async (source) => source.url === alpha.source.url ? update : beta);
  assert.deepEqual(updated.changes.map((c) => [c.id, c.action]), [["alpha", "update"], ["legacy", "remove"], ["beta", "add"]]);
  assert.equal(updated.changes[0].to?.identity.sha256, update.digest);
  assert.deepEqual(updated.changes[2].to?.capabilities, ["controls audio"]);
  assert.ok(updated.plan.files.some((f) => f.path === "mods/beta/release.json"));

  const other = await fixture("alpha", "other");
  const changed = await planMarketplace(platform, snapshot([alpha]), [other.source], [], null, exact, async () => other);
  assert.equal(changed.changes[0].action, "replace-source");
  assert.equal(changed.changes[0].from?.identity?.source, alpha.source.url);
  assert.equal(changed.changes[0].to?.identity.source, other.source.url);
  const legacy = await fixture("legacy");
  const migrated = await planMarketplace(platform, snapshot([], ["legacy"]), [legacy.source], [], null, exact, async () => legacy);
  assert.equal(migrated.changes[0].action, "migrate");
});

test("marketplace preview fails closed on omissions, duplicate IDs, cache and compatibility errors", async () => {
  const platform = await platformFixture();
  const alpha = await fixture("alpha");
  const other = await fixture("alpha", "other");
  const beta = await fixture("beta", "owner", "1.0.0", { requires: { alpha: "^2.0.0" } });
  const preview = await fixture("alpha", "owner", "1.1.0-rc.1");
  const installed = snapshot([alpha]);
  const missing = async (): Promise<GitHubRelease> => { throw new Error("cache missing"); };
  const latest = async () => beta;
  await assert.rejects(planMarketplace(platform, installed, [], [], null, missing, latest), /cache missing/);
  await assert.rejects(planMarketplace(platform, installed, [], ["unknown"], null, missing, latest), /not installed/);
  await assert.rejects(planMarketplace(platform, installed, [alpha.source, alpha.source], [], null, missing, latest), /duplicate requested mod/);
  const byUrl = async (source: typeof alpha.source) => source.url === alpha.source.url ? alpha : other;
  await assert.rejects(planMarketplace(platform, installed, [alpha.source, other.source], [], null, missing, byUrl),
    /alpha is provided by both/);
  await assert.rejects(planMarketplace(platform, installed, [alpha.source], ["alpha"], null, missing, byUrl), /cannot remove and select/);
  await assert.rejects(planMarketplace(platform, installed, [beta.source], [], null, async () => alpha, latest), /requires alpha/);
  await assert.rejects(planMarketplace(platform, null, [alpha.source], [], null, missing, async () => other), /source changed/);
  await assert.rejects(planMarketplace(platform, null, [alpha.source], [], null, missing, async () => preview), /prerelease/);
  await assert.rejects(planMarketplace({ ...platform, meta: { ...platform.meta, mods: [{ manifest: alpha.mod.meta.manifest, files: [] }] } },
    null, [], [], null, missing, latest), /core-only/);
  await assert.rejects(planMarketplace({ ...platform, files: new Map() }, null, [], [], null, missing, latest), /lacks valid/);
});

test("marketplace preview requires an explicit compatible dependency update", async () => {
  const platform = await platformFixture();
  const old = await fixture("alpha", "owner", "1.0.0");
  const update = await fixture("alpha", "owner", "2.0.0");
  const beta = await fixture("beta", "owner", "1.0.0", { requires: { alpha: "^2.0.0" } });
  const exact = async () => old;
  const read = async (source: typeof old.source) => source.url === old.source.url ? update : beta;
  const selection = (release: GitHubRelease) => ({
    source: release.source, id: release.mod.meta.manifest.id, tag: release.tag, sha256: release.digest,
  });
  await assert.rejects(planMarketplace(platform, snapshot([old]), [selection(beta)], [], null, exact, read),
    /beta requires alpha \^2\.0\.0; selected 1\.0\.0/);
  const result = await planMarketplace(platform, snapshot([old]), [selection(beta), selection(update)], [], null, exact, read);
  assert.deepEqual(result.changes.map(({ id, action }) => [id, action]), [["alpha", "update"], ["beta", "add"]]);
});

test("update preview checks installed sources as a complete set without fallback", async () => {
  const platform = await platformFixture();
  const alpha = await fixture("alpha");
  const update = await fixture("alpha", "owner", "1.1.0");
  const beta = await fixture("beta");
  const installed = snapshot([alpha, beta], ["legacy"]);
  const queried: string[] = [];
  const exact = async (): Promise<GitHubRelease> => { throw new Error("unexpected exact cache lookup"); };
  const latest = async (source: typeof alpha.source, selection?: { installed?: { tag: string; sha256: string } }) => {
    queried.push(source.repo);
    const previous = source.url === alpha.source.url ? alpha : beta;
    assert.deepEqual(selection?.installed, { tag: previous.tag, sha256: previous.digest });
    return source.url === alpha.source.url ? update : beta;
  };
  await assert.rejects(planMarketplaceUpdates(platform, installed, [], null, exact, latest), /legacy/);
  assert.deepEqual(queried, []);
  const result = await planMarketplaceUpdates(platform, installed, ["legacy"], null, exact, latest);
  assert.deepEqual(queried, [alpha.source.repo, beta.source.repo]);
  assert.deepEqual(result.changes.map((c) => [c.id, c.action]), [
    ["alpha", "update"], ["beta", "keep"], ["legacy", "remove"],
  ]);
  await assert.rejects(planMarketplaceUpdates(platform, installed, ["legacy"], null, exact,
    async () => { throw new Error("unavailable"); }), /cannot resolve.*unavailable/);
  const incompatible = await fixture("alpha", "owner", "2.0.0", { sdk: ">=2.0.0" });
  await assert.rejects(planMarketplaceUpdates(platform, snapshot([alpha]), [], null, exact,
    async () => incompatible), /requires mod SDK/);
  const moved = await fixture("alpha", "other", "1.1.0");
  await assert.rejects(planMarketplaceUpdates(platform, snapshot([alpha]), [], null, exact,
    async () => moved), /source changed/);
  const renamed = { ...beta, source: alpha.source };
  await assert.rejects(planMarketplaceUpdates(platform, snapshot([alpha]), [], null, exact,
    async () => renamed), /changed mod ID/);
  const differentVariant = await fixture("alpha", "owner", "1.0.0", { summary: "Another variant" });
  await assert.rejects(planMarketplaceUpdates(platform, snapshot([alpha]), [], null, exact,
    async () => differentVariant), /installed variant is unavailable/);
});

test("automatic updates retain newer installed releases and update other mods", async () => {
  const platform = await platformFixture();
  const alpha = await fixture("alpha", "owner", "2.0.0");
  const older = await fixture("alpha", "owner", "1.0.0");
  const beta = await fixture("beta");
  const newer = await fixture("beta", "owner", "1.1.0");
  const requested: string[] = [];
  const result = await planMarketplaceUpdates(platform, snapshot([alpha, beta]), [], null,
    async (source, identity) => {
      requested.push(`${source.url}@${identity.tag}`);
      return alpha;
    }, async (source) => source.url === alpha.source.url ? older : newer);
  assert.deepEqual(requested, [`${alpha.source.url}@${alpha.tag}`]);
  assert.deepEqual(result.changes.map((change) => [change.id, change.action, change.to?.version]), [
    ["alpha", "keep", "2.0.0"], ["beta", "update", "1.1.0"],
  ]);
  await assert.rejects(planMarketplaceUpdates(platform, snapshot([alpha]), [], null,
    async () => { throw new Error("installed release missing"); }, async () => older), /installed release missing/);
  await assert.rejects(planMarketplaceUpdates(platform, snapshot([alpha]), [], null,
    async () => older, async () => older), /identity changed|digest mismatch/);
  const explicit = await planMarketplace(platform, snapshot([alpha]), [older.source], [], null,
    async () => { throw new Error("unexpected exact lookup"); }, async () => older);
  assert.equal(explicit.changes[0].to?.version, "1.0.0");
});

test("custom GitHub hosts retain their source across install and update previews", async () => {
  const base = await fixture("alpha");
  const source = modSource("https://github.enterprise.example/owner/tinkerglass-mod-alpha");
  const release = { ...base, source, mod: await readModRelease(base.archive, base.tag) };
  const platform = await platformFixture();
  const added = await planMarketplace(platform, null, [source], [], null, async () => release, async () => release);
  assert.equal(added.changes[0].to?.identity.source, source.url);
  const metadata = added.bundle.files.get("mods/alpha/release.json");
  assert.ok(metadata);
  assert.equal(JSON.parse(new TextDecoder().decode(metadata)).source, source.url);
  const kept = await planMarketplace(platform, snapshot([release]), [], [], null, async (input) => {
    assert.equal(input.url, source.url);
    return release;
  }, async () => { throw new Error("unexpected latest lookup"); });
  assert.equal(kept.changes[0].action, "keep");
  const recreated = { ...release, releaseId: release.releaseId + 1, assetId: release.assetId + 1 };
  const recreatedKept = await planMarketplace(platform, snapshot([release]), [], [], null,
    async () => recreated, async () => { throw new Error("unexpected latest lookup"); });
  assert.equal(recreatedKept.changes[0].action, "keep");
  const updated = await planMarketplaceUpdates(platform, snapshot([release]), [], null,
    async () => { throw new Error("unexpected exact lookup"); }, async (input) => {
      assert.equal(input.url, source.url);
      return release;
    });
  assert.equal(updated.changes[0].action, "keep");
});
