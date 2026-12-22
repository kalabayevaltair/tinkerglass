import assert from "node:assert/strict";
import { test } from "node:test";
import { downloadProxiedMod, fetchProxiedAttestations, listKnownMods, modProxyUrl } from "../src/mod/proxy.ts";
import { modReleaseUrl, modSource } from "../src/mod/source.ts";
import { sha256Hex } from "../src/bundle.ts";
import { device } from "../src/contract.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { IncompatibleModError, writeModRelease, type ModReleaseMeta } from "../src/mod/release.ts";

test("proxy catalog flattens repository releases and variants, with cache-only statistics", async () => {
  const original = globalThis.fetch;
  const manifest = {
    schema: 3, id: "alpha", name: "Alpha", summary: "A useful mod", version: "1.2.0",
    sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
    description: "More details", authors: ["Ada"], license: "MIT",
    platforms: { zv902: "1.0.1600" },
    capabilities: ["Controls a setting"], requires: { beta: ">=1.0.0" },
  };
  const listing = (latestManifest: object = manifest) => ({
    repos: [{
      url: "https://github.com/owner/example",
      releases: [
        { tag: "v1.2.0", releaseId: 2, mods: {
          alpha: [{ assetId: 12, sha256: "b".repeat(64), size: 12, manifest: latestManifest }],
          beta: [{ assetId: 13, sha256: "c".repeat(64), size: 13,
            manifest: { ...manifest, id: "beta", name: "Beta", version: "1.0.0", requires: {} } }],
        } },
        { tag: "v1.0.0", releaseId: 1, mods: {
          alpha: [{ assetId: 11, sha256: "a".repeat(64), size: 11, manifest: { ...manifest, version: "1.0.0" } }],
        } },
      ],
    }],
  });
  const requests: string[] = [];
  const mockListing = (body: unknown, badDownloads = false) => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/repos")) return Response.json(body);
      if (url.endsWith("/-/stars")) return Response.json({ stars: 4 });
      if (url.endsWith("/-/mods/alpha/downloads")) return Response.json({ downloads: badDownloads ? -1 : 12 });
      if (url.endsWith("/-/mods/beta/downloads")) return Response.json({ downloads: 3 });
      if (new URL(url).pathname.endsWith("/attestations")) return Response.json({ bundles: [], githubIds: [], github: null });
      throw new Error(`unexpected catalog request: ${url}`);
    };
  };
  try {
    mockListing(listing(manifest));
    const mods = await listKnownMods("https://proxy.example");
    assert.deepEqual(mods.map(({ id, tag }) => [id, tag]), [["alpha", "v1.2.0"], ["beta", "v1.2.0"]]);
    const alpha = mods.find((mod) => mod.id === "alpha")!;
    assert.equal(alpha.version, "1.2.0");
    assert.equal(alpha.downloads, 12);
    assert.equal(alpha.stars, 4);
    assert.equal(modReleaseUrl(alpha.source, alpha.tag), "https://github.com/owner/example/releases/tag/v1.2.0");
    assert.equal(modReleaseUrl(alpha.source, "v1.2.0+build"), "https://github.com/owner/example/releases/tag/v1.2.0%2Bbuild");
    assert.deepEqual(alpha.manifest, manifest);
    assert.ok(requests.includes("https://proxy.example/repos"));
    assert.ok(requests.includes("https://proxy.example/repos/github.com/owner/example/-/stars"));
    const fetchListing = globalThis.fetch;
    const warn = console.warn;
    const warnings: string[] = [];
    try {
      console.warn = (message) => warnings.push(String(message));
      globalThis.fetch = (input, init) => String(input).includes(`/variants/${"b".repeat(64)}/attestations`)
        ? Promise.resolve(Response.json({ error: "mod variant not found" }, { status: 404 }))
        : fetchListing(input, init);
      assert.deepEqual((await listKnownMods("https://proxy.example")).map((mod) => mod.id), ["beta"]);
      assert.match(warnings[0], /alpha .* disappeared during catalog loading/);
      globalThis.fetch = (input, init) => String(input).includes(`/variants/${"b".repeat(64)}/attestations`)
        ? Promise.resolve(Response.json({ error: "upstream error" }, { status: 500 }))
        : fetchListing(input, init);
      await assert.rejects(listKnownMods("https://proxy.example"), /upstream error/);
      globalThis.fetch = (input, init) => String(input).endsWith("/-/mods/alpha/downloads")
        ? Promise.resolve(Response.json({ error: "mod not found" }, { status: 404 }))
        : fetchListing(input, init);
      assert.deepEqual((await listKnownMods("https://proxy.example")).map((mod) => mod.id), ["beta"]);
      assert.match(warnings.at(-1)!, /alpha disappeared during catalog loading/);
      const originalRepo = listing().repos[0];
      mockListing({ repos: [originalRepo, { ...originalRepo, url: "https://github.com/other/example" }] });
      const twoRepos = globalThis.fetch;
      globalThis.fetch = (input, init) => String(input).includes("/owner/example/-/stars")
        ? Promise.resolve(Response.json({ error: "repository not found" }, { status: 404 }))
        : twoRepos(input, init);
      const remaining = await listKnownMods("https://proxy.example");
      assert.deepEqual(remaining.map((mod) => mod.id), ["alpha", "beta"]);
      assert.ok(remaining.every((mod) => mod.source.url === "https://github.com/other/example"));
      assert.match(warnings.at(-1)!, /owner\/example disappeared during catalog loading/);
    } finally { console.warn = warn; globalThis.fetch = fetchListing; }
    requests.length = 0;
    const versions = await listKnownMods("https://proxy.example", true);
    assert.deepEqual(versions.filter(({ id }) => id === "alpha").map(({ tag, version }) => [tag, version]),
      [["v1.2.0", "1.2.0"], ["v1.0.0", "1.0.0"]]);
    const item = listing().repos[0];
    mockListing({ repos: [{ ...item, releases: [item.releases[0], item.releases[0]] }] });
    await assert.rejects(listKnownMods("https://proxy.example", true), /duplicate mod proxy release tag/);
    mockListing(listing(), true);
    await assert.rejects(listKnownMods("https://proxy.example"), /invalid mod proxy downloads response/);
    mockListing({ repos: [{ ...item, url: "https://github.enterprise.example/owner/example" }] });
    await assert.rejects(listKnownMods("https://proxy.example"), /invalid mod proxy source/);
    mockListing({ repos: [{ ...item, releases: [{ ...item.releases[0], tag: "v1/escape" }] }] });
    await assert.rejects(listKnownMods("https://proxy.example"), /invalid mod proxy release listing/);
    // a manifest this host's schema rejects (e.g. a build library it no longer knows) is skipped, not fatal:
    // the mod's previous release is its latest here
    const unknownUse = { ...manifest, build: { bins: { bridge: { src: ["bridge.c"], use: ["usbvideo"] } } } };
    for (const rejected of [{ ...manifest, authors: "Ada" }, unknownUse,
      ...[undefined, {}, { zv902: 1 }].map((platforms) => ({ ...manifest, platforms }))]) {
      mockListing(listing(rejected));
      for (const all of [false, true])
        assert.deepEqual((await listKnownMods("https://proxy.example", all)).map(({ id, tag }) => [id, tag]),
          [["beta", "v1.2.0"], ["alpha", "v1.0.0"]]);
    }
    mockListing(listing({ ...manifest, authors: [{ name: "Ada", github: "https://github.com/ada" }], maturity: "beta" }));
    assert.deepEqual((await listKnownMods("https://proxy.example"))[0].manifest.authors, [{ name: "Ada", github: "https://github.com/ada" }]);
  } finally { globalThis.fetch = original; }
});

test("proxy client rejects invalid listing and untrusted release identity", async () => {
  const original = globalThis.fetch;
  const source = modSource("https://github.com/owner/tinkerglass-mod-alpha");
  try {
    globalThis.fetch = async () => {
      return Response.json({ repos: [{ url: "https://evil.example/other", releases: [] }] });
    };
    await assert.rejects(listKnownMods("https://proxy.example/prefix"), /invalid mod proxy/);
    const calls: string[] = [];
    const archive = (tag: string) => new Response(new Uint8Array([0]), { headers: {
      "x-mod-tag": tag, "x-mod-sha256": "0".repeat(64),
      "x-mod-release-id": "1", "x-mod-asset-id": "2",
    } });
    globalThis.fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/mods")) return Response.json({ mods: { alpha: [{ sha256: "0".repeat(64) }] } });
      return archive("v1.0.0");
    };
    await assert.rejects(downloadProxiedMod("https://proxy.example/prefix", source, "v2.0.0"), /different release tag/);
    assert.equal(calls[0], "https://proxy.example/prefix/repos/github.com/owner/tinkerglass-mod-alpha/-/releases/v2.0.0/mods");
    assert.match(calls[1], /\/releases\/v2\.0\.0\/mods\/alpha\/variants\/0{64}\/archive$/);
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      if (String(input).endsWith("/mods")) return Response.json({ mods: { alpha: [{ sha256: "0".repeat(64) }] } });
      return archive("v1.0.0");
    };
    calls.length = 0;
    await assert.rejects(downloadProxiedMod("https://proxy.example/prefix", source, "v1.0.0"), /invalid mod archive|zip|digest mismatch/);
    assert.equal(calls[0], "https://proxy.example/prefix/repos/github.com/owner/tinkerglass-mod-alpha/-/releases/v1.0.0/mods");
    assert.match(calls[1], /\/releases\/v1\.0\.0\/mods\/alpha\/variants\/0{64}\/archive$/);
    assert.equal(calls.length, 2, "variant metadata precedes archive request");
    globalThis.fetch = async (input) => String(input).endsWith("/mods")
      ? Response.json({ mods: { alpha: [{ sha256: "0".repeat(64) }] } })
      : new Response(new Uint8Array([0]), { headers: {
        "x-mod-tag": "v1.0.0", "x-mod-sha256": "0".repeat(64), "x-mod-release-id": "0", "x-mod-asset-id": "2",
      } });
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0"), /invalid release identity/);
    assert.throws(() => modProxyUrl("https://user:secret@proxy.example/"), /without credentials/);
  } finally { globalThis.fetch = original; }
});

test("untagged proxy downloads resolve latest instead of using a cached tag", async () => {
  const original = globalThis.fetch;
  const source = modSource("https://github.com/owner/example");
  const requests: string[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/-/latest"))
        return Response.json({ tag: "v2.0.0", repo: { url: source.url, releases: [{ tag: "v2.0.0" }] } });
      if (url.endsWith("/-/releases/v2.0.0/mods")) return Response.json({ mods: {} });
      throw new Error(`unexpected request: ${url}`);
    };
    await assert.rejects(downloadProxiedMod("https://proxy.example", source), /contains no mods/);
    assert.deepEqual(requests, [
      "POST https://proxy.example/repos/github.com/owner/example/-/latest",
      "GET https://proxy.example/repos/github.com/owner/example/-/releases/v2.0.0/mods",
    ]);
    globalThis.fetch = async () => Response.json({
      tag: "latest", repo: { url: source.url, releases: [{ tag: "latest" }] },
    });
    await assert.rejects(downloadProxiedMod("https://proxy.example", source), /invalid mod proxy announcement/);
  } finally { globalThis.fetch = original; }
});

test("automatic updates select compatible non-yanked variants", async () => {
  const original = globalThis.fetch;
  const source = modSource("https://github.com/owner/example");
  const data = new TextEncoder().encode("library");
  const path = "mods/alpha/alpha.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk,
    manifest: { schema: 3, id: "alpha", name: "Alpha", summary: "Example", version: "1.0.0",
      platforms: { zv902: "1.0.1600" }, sdk: "^1.0.0", build: { preload: { src: ["main.c"] } } },
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  const archive = writeModRelease(meta, new Map([[path, data]]));
  const digest = await sha256Hex(archive);
  const secondArchive = writeModRelease({ ...meta, manifest: { ...meta.manifest, summary: "Alternative" } },
    new Map([[path, data]]));
  const secondDigest = await sha256Hex(secondArchive);
  const newerArchive = writeModRelease({ ...meta, sdk: "2.0.0" }, new Map([[path, data]]));
  const newerDigest = await sha256Hex(newerArchive);
  const archives = new Map([[digest, archive], [secondDigest, secondArchive], [newerDigest, newerArchive]]);
  const compatible = { sha256: digest, manifest: meta.manifest };
  let variants = [
    { ...compatible, sha256: "0".repeat(64), yanked: "unsafe" },
    { ...compatible, sha256: "1".repeat(64), manifest: { ...meta.manifest, platforms: { zv902: "2.0.0" } } },
    { ...compatible, sha256: "2".repeat(64),
      manifest: { ...meta.manifest, build: { bins: { bridge: { src: ["bridge.c"], use: ["usbvideo"] } } } } },
    compatible,
  ];
  const requests: string[] = [];
  const options = { modId: "alpha", allowUntrusted: true,
    compatibility: { platform: "zv902", firmware: "01.00.1600", sdk: device.sdk } };
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/mods")) return Response.json({ mods: { alpha: variants } });
      if (new URL(url).pathname.endsWith("/attestations")) return Response.json({ bundles: [], githubIds: [], github: null });
      const selectedDigest = url.split("/").at(-2)!;
      const selectedArchive = archives.get(selectedDigest);
      if (!selectedArchive) throw new Error(`unexpected digest ${selectedDigest}`);
      return new Response(selectedArchive, { headers: {
        "x-mod-tag": "v1.0.0", "x-mod-sha256": selectedDigest, "x-mod-release-id": "1", "x-mod-asset-id": "2",
      } });
    };
    const result = await downloadProxiedMod("https://proxy.example", source, "v1.0.0", options);
    assert.equal(result.digest, digest);
    assert.ok(requests.at(-1)?.includes(`/variants/${digest}/archive`));
    variants = variants.slice(0, 3);
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0", options),
      (error) => error instanceof IncompatibleModError && /no compatible non-yanked/.test(error.message));
    // the mods listing names only alpha: a request for beta is a changed ID, not an incompatible variant
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0", { ...options, modId: "beta" }),
      (error) => !(error instanceof IncompatibleModError) && /has no mod beta; if its mod ID changed, select it explicitly/.test(error.message));
    variants = [compatible, { ...compatible, sha256: secondDigest }];
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0", options),
      /select a variant explicitly/);
    const retained = await downloadProxiedMod("https://proxy.example", source, "v1.0.0",
      { ...options, installed: { tag: "v1.0.0", sha256: digest } });
    assert.equal(retained.digest, digest);
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0",
      { ...options, installed: { tag: "v0.9.0", sha256: digest } }), /select a variant explicitly/);
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0",
      { ...options, compatibility: { ...options.compatibility, firmware: null } }), /select a variant explicitly/);
    // one archive for each goggles model: the connected goggles' is taken, with the firmware unknown or no mod named too
    variants = [{ ...compatible, sha256: "2".repeat(64), manifest: { ...meta.manifest, platforms: { zv300: "1.0.900" } } }, compatible];
    for (const firmware of ["01.00.1600", null])
      for (const modId of ["alpha", undefined])
        assert.equal((await downloadProxiedMod("https://proxy.example", source, "v1.0.0",
          { ...options, modId, compatibility: { ...options.compatibility, firmware } })).digest, digest);
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0", { allowUntrusted: true }), /multiple mod variants/);
    variants = [{ ...compatible, sha256: newerDigest }, compatible];
    assert.equal((await downloadProxiedMod("https://proxy.example", source, "v1.0.0", options)).digest, digest);
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0",
      { ...options, allowUntrusted: false }), /no usable variant.*SDK.*is not trusted/);
    variants = [compatible, { ...compatible, sha256: secondDigest }];
    await assert.rejects(downloadProxiedMod("https://proxy.example", source, "v1.0.0",
      { ...options, allowUntrusted: false }), /no usable variant.*is not trusted.*is not trusted/);
  } finally { globalThis.fetch = original; }
});

test("proxy attestation pagination rejects invalid or non-advancing cursors", async () => {
  const original = globalThis.fetch;
  const source = modSource("https://github.com/owner/tinkerglass-mod-alpha");
  const cursor = "a".repeat(64);
  const urls: string[] = [];
  try {
    globalThis.fetch = async (input) => {
      urls.push(String(input));
      return Response.json({ bundles: [], githubIds: [], next: cursor });
    };
    await assert.rejects(
      fetchProxiedAttestations("https://proxy.example", source, "v1.0.0", "alpha", "b".repeat(64)),
      /invalid mod proxy attestation cursor/,
    );
    assert.equal(urls.length, 2);
    assert.ok(urls[0].endsWith("?after="));
    assert.ok(urls[1].includes(`?after=${cursor}`));

    urls.length = 0;
    globalThis.fetch = async (input) => {
      urls.push(String(input));
      return Response.json({ bundles: [], githubIds: [], next: "invalid" });
    };
    await assert.rejects(
      fetchProxiedAttestations("https://proxy.example", source, "v1.0.0", "alpha", "b".repeat(64)),
      /invalid mod proxy attestation cursor/,
    );
    assert.equal(urls.length, 1);
  } finally { globalThis.fetch = original; }
});

test("downloadProxiedMod announces an uncached explicit tag on 404", async () => {
  const original = globalThis.fetch;
  const source = modSource("https://github.com/owner/tinkerglass-mod-alpha");
  const lib = new TextEncoder().encode("library");
  const manifest = validateManifest({
    schema: 3, id: "alpha", name: "Alpha", summary: "test", version: "1.0.0",
    sdk: "^1.0.0", platforms: { zv902: "1.0.1600" }, build: { preload: { src: ["main.c"] } },
  });
  const path = "mods/alpha/alpha.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk, manifest,
    files: [{ path, size: lib.length, sha256: await sha256Hex(lib), mode: "0644", label: "lib" }],
  };
  const archive = writeModRelease(meta, new Map([[path, lib]]));
  const digest = await sha256Hex(archive);
  let announced = false;
  const calls: string[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/-/releases/v1.0.0/mods")) {
        if (!announced) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        return Response.json({ mods: { alpha: [{ sha256: digest, manifest }] } });
      }
      if (url.endsWith("/-/releases/v1.0.0") && init?.method === "POST") {
        announced = true;
        return Response.json({ url: source.url, releases: [{ tag: "v1.0.0", releaseId: 1, mods: {} }] });
      }
      if (new URL(url).pathname.endsWith("/attestations")) return Response.json({ bundles: [], githubIds: [], github: null });
      if (url.endsWith("/archive")) {
        return new Response(archive, { headers: {
          "x-mod-tag": "v1.0.0", "x-mod-sha256": digest, "x-mod-release-id": "1", "x-mod-asset-id": "2",
        } });
      }
      throw new Error(`unexpected request ${url}`);
    };
    const downloaded = await downloadProxiedMod("https://proxy.example", source, "v1.0.0", {
      modId: "alpha", sha256: digest, allowUntrusted: true,
    });
    assert.equal(downloaded.digest, digest);
    assert.equal(announced, true);
    assert.ok(calls.some((call) => call.startsWith("POST ") && call.endsWith("/-/releases/v1.0.0")));
  } finally { globalThis.fetch = original; }
});
