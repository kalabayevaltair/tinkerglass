import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import proxyLimits from "../../../contract/mod-proxy.json" with { type: "json" };
import proxyOpenApi from "../../../contract/mod-proxy.openapi.json" with { type: "json" };
import { sha256Hex } from "../../core/src/bundle.ts";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { announceProxiedMod, listKnownMods } from "../../core/src/mod/proxy.ts";
import { modSource } from "../../core/src/mod/source.ts";
import { readModRelease, writeModRelease, type ModReleaseMeta } from "../../core/src/mod/release.ts";
import { parseConfig } from "../src/config.ts";
import { bundleId } from "../src/attest.ts";
import {
  CACHE_DELETE_SCOPE, YANKS_WRITE_SCOPE, createAdminToken, readAdminPublicKey, verifyAdminToken,
} from "../src/admin-auth.ts";
import { createProxy, type ProxyOptions } from "../src/proxy.ts";
import { discordNotifier, MAX_AGE_MS, MAX_PENDING } from "../src/notify.ts";
import { RateLimiter } from "../src/rate-limit.ts";
import { serveProxy } from "../src/server.ts";
import { Store } from "../src/store.ts";

const BASE = "http://proxy.test";
const METADATA_CACHE_CONTROL = "public, max-age=0, s-maxage=60, must-revalidate";
const adminKeys = generateKeyPairSync("ed25519");
const ADMIN_PUBLIC_KEY = adminKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
const ADMIN_PRIVATE_KEY = adminKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ADMIN_TOKEN = createAdminToken(ADMIN_PRIVATE_KEY, 1_000_000);
const DELETE_TOKEN = createAdminToken(ADMIN_PRIVATE_KEY, 1_000_000, undefined, [CACHE_DELETE_SCOPE]);
const YANK_TOKEN = createAdminToken(ADMIN_PRIVATE_KEY, 1_000_000, undefined, [YANKS_WRITE_SCOPE]);
function signClaims(claims: object) {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const input = `${header}.${payload}`;
  return `${input}.${sign(null, Buffer.from(input), adminKeys.privateKey).toString("base64url")}`;
}

test("proxy attestation limits match the OpenAPI contract", () => {
  assert.deepEqual(proxyOpenApi["x-tinkerglass-limits"], proxyLimits.limits);
});

test("metadata cache policy matches the OpenAPI contract", () => {
  assert.equal(proxyOpenApi.components.headers.MetadataCacheControl.schema.const, METADATA_CACHE_CONTROL);
});

test("cache DELETE routes document admin JWT protection", () => {
  const paths = [
    "/repos/{host}/{owner}/{repo}",
    "/repos/{host}/{owner}/{repo}/-/releases/{tag}",
    "/repos/{host}/{owner}/{repo}/-/releases/{tag}/mods/{modId}",
    "/repos/{host}/{owner}/{repo}/-/releases/{tag}/mods/{modId}/variants/{sha256}",
    "/repos/{host}/{owner}/{repo}/-/releases/{tag}/mods/{modId}/variants/{sha256}/attestations",
    "/repos/{host}/{owner}/{repo}/-/releases/{tag}/mods/{modId}/variants/{sha256}/yank",
  ] as const;
  for (const path of paths) {
    const operation = proxyOpenApi.paths[path].delete;
    assert.deepEqual(operation.security, [{ AdminJWT: [] }], path);
    assert.ok(operation.responses["204"], path);
  }
  const yank = proxyOpenApi.paths["/repos/{host}/{owner}/{repo}/-/releases/{tag}/mods/{modId}/variants/{sha256}/yank"];
  assert.deepEqual(yank.post.security, [{ AdminJWT: [] }]);
  assert.equal(proxyOpenApi.components.responses.Preflight.headers["Access-Control-Allow-Methods"].schema.const,
    "GET, HEAD, POST, DELETE, OPTIONS");
});

test("admin JWTs require valid Ed25519 signatures, scope and lifetime", () => {
  const publicKey = readAdminPublicKey(ADMIN_PUBLIC_KEY);
  assert.ok(verifyAdminToken(ADMIN_TOKEN, publicKey, 1_000_000));
  assert.ok(!verifyAdminToken(ADMIN_TOKEN, publicKey, 1_000_000, CACHE_DELETE_SCOPE));
  assert.ok(verifyAdminToken(DELETE_TOKEN, publicKey, 1_000_000, CACHE_DELETE_SCOPE));
  assert.ok(!verifyAdminToken(DELETE_TOKEN, publicKey, 1_000_000));
  const multiScopeToken = createAdminToken(ADMIN_PRIVATE_KEY, 1_000_000, undefined,
    ["attestations:write", CACHE_DELETE_SCOPE]);
  assert.ok(verifyAdminToken(multiScopeToken, publicKey, 1_000_000));
  assert.ok(verifyAdminToken(multiScopeToken, publicKey, 1_000_000, CACHE_DELETE_SCOPE));
  const tampered = `${ADMIN_TOKEN.slice(0, -1)}${ADMIN_TOKEN.endsWith("A") ? "B" : "A"}`;
  assert.ok(!verifyAdminToken(tampered, publicKey, 1_000_000));
  assert.ok(!verifyAdminToken(signClaims({
    iss: "tinkerglass-mod-proxy", aud: "tinkerglass-mod-proxy", scope: "admin",
    iat: 1000, exp: 2000,
  }), publicKey, 1_000_000));
  const shortLived = createAdminToken(ADMIN_PRIVATE_KEY, 1_000_000, 1);
  assert.ok(verifyAdminToken(shortLived, publicKey, 1_000_000));
  assert.ok(!verifyAdminToken(shortLived, publicKey, 1_002_000));
  assert.throws(() => createAdminToken(ADMIN_PRIVATE_KEY, 1_000_000, 3601), /lifetime/);
  assert.throws(() => readAdminPublicKey(ADMIN_PRIVATE_KEY), /public key PEM/);
});

test("the OpenAPI Manifest schema accepts a valid schema 3 manifest", () => {
  const manifest = validateManifest({ schema: 3, id: "alpha", name: "alpha", version: "1.0.0", summary: "test",
    sdk: "^1.0.0", platforms: { zv902: "1.0.1600" }, build: { preload: { src: ["main.c"] } } });
  const validate = new Ajv2020({ strict: false }).compile(proxyOpenApi.components.schemas.Manifest);
  assert.ok(validate(manifest), JSON.stringify(validate.errors));
});

async function archive(version: string, id = "alpha", platforms = { zv902: "1.0.1600" },
  imageFiles: { path: string; bytes: Uint8Array }[] = []): Promise<Uint8Array> {
  const data = new TextEncoder().encode(`library ${version}`);
  const path = `mods/${id}/${id}.so`;
  const meta: ModReleaseMeta = {
    schema: 1, sdk: "1.0.0",
    manifest: validateManifest({ schema: 3, id, name: id, version, summary: "test", sdk: "^1.0.0",
      platforms, build: { preload: { src: ["main.c"] } },
      ...(imageFiles.length ? { images: imageFiles.map((image) => image.path) } : {}) }),
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  return writeModRelease(meta, new Map([[path, data]]), undefined,
    new Map(imageFiles.map((image) => [image.path, image.bytes])));
}

interface Asset { assetId: number; name: string; zip: Uint8Array; digest?: boolean; }
interface Release { tag: string; id: number; assetId: number; zip: Uint8Array; digest?: boolean; assets?: number;
  variants?: Asset[]; prerelease?: boolean; apiPath?: string; }

function github(releases: Record<string, Release[]>, calls: { url: string; auth: string | null }[] = []) {
  const state = { down: false, stars: 7, topics: ["tinkerglass-mod"], attestations: [] as unknown[], pages: undefined as Record<string, unknown> | undefined };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("authorization") });
    if (state.down) return new Response("down", { status: 503 });
    const rel = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/releases\/(?:tags\/([^/]+)|(latest))$/.exec(url);
    if (rel) {
      const list = releases[rel[1]];
      const r = rel[3] ? list?.[0] : list?.find((x) => x.tag === decodeURIComponent(rel[2]));
      if (!r) return new Response("{}", { status: 404 });
      const entries = r.variants ?? Array.from({ length: r.assets ?? 1 }, () =>
        ({ assetId: r.assetId, name: "tinkerglass-mod.zip", zip: r.zip, digest: r.digest }));
      const assets = await Promise.all(entries.map(async (asset) => ({
        id: asset.assetId, name: asset.name, state: "uploaded", size: asset.zip.length,
        digest: asset.digest === false ? null : `sha256:${await sha256Hex(asset.zip)}`,
      })));
      return Response.json({ id: r.id, url: `https://api.github.com/repos/${r.apiPath ?? rel[1]}/releases/${r.id}`,
        tag_name: r.tag, draft: false, prerelease: !!r.prerelease, assets });
    }
    const asset = /\/releases\/assets\/(\d+)$/.exec(url);
    if (asset) {
      return new Response(null, { status: 302, headers: { location: `https://objects.githubusercontent.com/${asset[1]}` } });
    }
    const object = /^https:\/\/objects\.githubusercontent\.com\/(\d+)$/.exec(url);
    if (object) {
      const entries = Object.values(releases).flat().flatMap((r) =>
        r.variants ?? [{ assetId: r.assetId, zip: r.zip }]);
      return new Response(entries.find((a) => a.assetId === Number(object[1]))!.zip);
    }
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return Response.json({ stargazers_count: state.stars, topics: state.topics });
    if (url.includes("/attestations/")) {
      const page = state.pages?.[url];
      if (page) return page as Response;
      return Response.json({ attestations: state.attestations.map((bundle) => ({ bundle })) });
    }
    return new Response("{}", { status: 404 });
  };
  return { fetcher, state, calls };
}

function bundle(digest: string, extra = "", predicateType = "https://example/p") {
  const statement = { _type: "https://in-toto.io/Statement/v1", predicateType, subject: [{ digest: { sha256: digest } }], extra };
  return {
    mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", verificationMaterial: { certificate: { rawBytes: "x" } },
    dsseEnvelope: { payloadType: "application/vnd.in-toto+json", payload: Buffer.from(JSON.stringify(statement)).toString("base64"), signatures: [{ sig: "c2ln" }] },
  };
}

async function harness(releases: Record<string, Release[]>, extra: Partial<ProxyOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-"));
  const gh = github(releases);
  const logs: string[] = [];
  let clock = 1_000_000;
  const open = (more: Partial<ProxyOptions> = {}) => {
    const proxy = createProxy({
      dir, fetch: gh.fetcher, refresh: false, log: (l) => logs.push(l), now: () => clock, env: {}, maintainers: [], ...extra, ...more,
    });
    // Older cases use the fixture shorthand; requests still exercise the new route.
    const handle = proxy.handle.bind(proxy);
    proxy.handle = async (request, remoteAddress) => {
      const url = new URL(request.url);
      const match = /\/repos\/github\.com\/([^/]+\/[^/]+)\/-\/releases\/([^/]+)\/archive$/.exec(url.pathname);
      if (match) {
        const list = releases[match[1]];
        const release = list?.find((r) => r.tag === match[2]);
        let id = "alpha";
        if (release) {
          try { id = (await readModRelease(release.zip)).meta.manifest.id; } catch { /* invalid fixture */ }
        }
        const digest = release ? await sha256Hex(release.zip) : "a".repeat(64);
        url.pathname = url.pathname.replace(/\/archive$/, `/mods/${id}/variants/${digest}/archive`);
        request = new Request(url, request);
      }
      return handle(request, remoteAddress);
    };
    return proxy;
  };
  const proxy = open();
  const call = (path: string, init?: RequestInit) => proxy.handle(new Request(`${BASE}${path}`, init));
  return { dir, gh, logs, proxy, call, open, tick: (ms: number) => { clock += ms; },
    done: async () => { await proxy.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const REPO = "/repos/github.com/owner/any-name";
const attestations = (digest: string, tag = "v1.0.0", repo = REPO, id = "alpha") =>
  `${repo}/-/releases/${tag}/mods/${id}/variants/${digest}/attestations`;
const yankRoute = (digest: string, tag = "v1.0.0", repo = REPO, id = "alpha") =>
  `${repo}/-/releases/${tag}/mods/${id}/variants/${digest}/yank`;

test("latest announcement uses proxy credentials and caches the resolved release", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { env: { TG_PROXY_TOKEN_GITHUB_COM: "private-token" } });
  try {
    const response = await h.call(`${REPO}/-/latest`, { method: "POST" });
    assert.equal(response.status, 200);
    const result = await response.json() as { tag: string; repo: { releases: { tag: string }[] } };
    assert.equal(result.tag, "v1.0.0");
    assert.equal(result.repo.releases[0].tag, "v1.0.0");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const latest = h.gh.calls.find((call) => call.url.endsWith("/releases/latest"));
    assert.equal(latest?.auth, "Bearer private-token");
    assert.equal(h.gh.calls.some((call) => call.url.includes("/releases/tags/")), false);
    h.gh.state.topics = [];
    assert.equal((await h.call(`${REPO}/-/latest`, { method: "POST" })).status, 422);
    assert.equal((await h.call(`${REPO}/-/latest`)).status, 405);
  } finally { await h.done(); }
});

test("announces only explicit tagged releases at the release endpoint", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  const release = `${REPO}/-/releases/v1.0.0`;
  let running: Awaited<ReturnType<typeof serveProxy>> | undefined;
  try {
    const before = h.gh.calls.length;
    for (const [path, method, status] of [
      [REPO, "POST", 405], [`${REPO}?tag=v1.0.0`, "POST", 405],
      [`${REPO}/-/releases`, "POST", 405], [`${REPO}/-/releases/latest`, "POST", 400],
      [`${REPO}/-/releases/invalid`, "POST", 400], [`${REPO}/-/releases/v1.0.0-rc.1`, "POST", 400],
      [release, "GET", 405], [release, "HEAD", 405],
      [`${REPO}/-/releases/latest/mods`, "GET", 400],
      [`${REPO}/-/releases/latest/mods/alpha/downloads`, "GET", 400],
      [`${REPO}/-/releases/latest/mods/alpha/variants/${digest}/archive`, "GET", 400],
      [attestations(digest, "latest"), "GET", 400],
    ] as const) {
      assert.equal((await h.call(path, { method })).status, status, `${method} ${path}`);
    }
    assert.equal(h.gh.calls.length, before);
    assert.equal((await h.call(release, { method: "OPTIONS" })).status, 204);
    const response = await h.call(release, { method: "POST" });
    assert.equal(response.status, 200);
    const repo = await response.json() as { releases: { tag: string }[] };
    assert.deepEqual(repo.releases.map((r) => r.tag), ["v1.0.0"]);
    assert.equal(Object.hasOwn(repo, "latest"), false);
    assert.equal(h.gh.calls.filter(({ url }) => url.endsWith("/releases/tags/v1.0.0")).length, 1);
    assert.equal((await h.call(REPO)).status, 200);
    const path = "/repos/{host}/{owner}/{repo}/-/releases/{tag}";
    assert.equal(proxyOpenApi.paths[path].post.operationId, "announceRelease");
    assert.equal(Object.hasOwn(proxyOpenApi.paths["/repos/{host}/{owner}/{repo}"], "post"), false);
    const validate = new Ajv2020({ strict: false }).compile(proxyOpenApi.components.schemas.ReleaseSelector);
    assert.ok(validate("v1.0.0"));
    assert.ok(!validate("latest"));
    running = await serveProxy({ dir: h.dir, port: 0, prefix: "/api", refresh: false, env: {},
      fetch: h.gh.fetcher, log: () => {} });
    assert.equal((await fetch(`${running.url}${release}`, { method: "POST" })).status, 200);
    assert.equal((await fetch(`${running.url}${REPO}?tag=v1.0.0`, { method: "POST" })).status, 405);
  } finally { await running?.close(); await h.done(); }
});

test("repository catalog returns a RepoList and old routes are unavailable", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "other/repo": [{ tag: "v1.0.0", id: 2, assetId: 12, zip }],
  });
  try {
    assert.deepEqual(await (await h.call("/repos")).json(), { repos: [] });
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call("/repos/github.com/other/repo/-/releases/v1.0.0", { method: "POST" })).status, 200);
    const listing = await (await h.call("/repos")).json() as { repos: { url: string }[] };
    assert.deepEqual(listing.repos.map((repo) => repo.url),
      ["https://github.com/other/repo", "https://github.com/owner/any-name"]);
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema({ $id: "proxy", components: proxyOpenApi.components });
    const validate = ajv.compile({ $ref: "proxy#/components/schemas/RepoList" });
    assert.ok(validate(listing), JSON.stringify(validate.errors));
    const download = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(download.status, 200);
    await download.arrayBuffer();
    const reordered = await (await h.call("/repos")).json() as { repos: { url: string }[] };
    assert.deepEqual(reordered.repos.map((repo) => repo.url),
      ["https://github.com/other/repo", "https://github.com/owner/any-name"]);
    assert.deepEqual(reordered, listing);
    const before = h.gh.calls.length;
    assert.equal((await h.call("/mods")).status, 404);
    assert.equal((await h.call("/mods/github.com/owner/any-name", { method: "POST" })).status, 404);
    assert.equal(h.gh.calls.length, before);
  } finally { await h.done(); }
});

test("cached stars and mod downloads expose separate statistics including yanked variants", async () => {
  const first = await archive("1.0.0");
  const second = await archive("1.0.0", "alpha", { other: "2.0.0" });
  const beta = await archive("1.0.0", "beta");
  const [sha1, sha2, shaBeta] = await Promise.all([first, second, beta].map(sha256Hex));
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants: [
    { name: "tinkerglass-mod-one.zip", assetId: 11, zip: first },
    { name: "tinkerglass-mod-two.zip", assetId: 12, zip: second },
    { name: "tinkerglass-mod-three.zip", assetId: 13, zip: beta },
  ] }] }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const base = `${REPO}/-/releases`;
  const path = (tag: string, id: string) => `${base}/${tag}/mods/${id}/downloads`;
  try {
    (h.gh.state as { stars: unknown }).stars = "invalid";
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.deepEqual(await (await h.call(`${REPO}/-/stars`)).json(), { stars: null });
    assert.equal((await h.call(path("latest", "alpha"))).status, 400);
    for (const [id, digest] of [["alpha", sha1], ["alpha", sha1], ["alpha", sha2], ["beta", shaBeta]]) {
      const response = await h.call(`${base}/v1.0.0/mods/${id}/variants/${digest}/archive`);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    assert.equal((await h.call(yankRoute(sha1), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 200);
    const before = h.gh.calls.length;
    h.gh.state.down = true;
    const call = (path: string, method = "GET") => h.call(path, { method });
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema({ $id: "proxy", components: proxyOpenApi.components });
    for (const [route, expected, schema] of [
      [`${REPO}/-/stars`, { stars: null }, "Stars"],
      [path("v1.0.0", "alpha"), { downloads: 3 }, "Downloads"],
      [path("v1.0.0", "beta"), { downloads: 1 }, "Downloads"],
    ] as const) {
      const response = await call(route);
      assert.equal(response.status, 200, route);
      const body: unknown = await response.json();
      assert.deepEqual(body, expected);
      const validate = ajv.compile({ $ref: `proxy#/components/schemas/${schema}` });
      assert.ok(validate(body), JSON.stringify(validate.errors));
      assert.equal((await call(route, "HEAD")).status, 405);
      assert.equal((await call(route, "POST")).status, 405);
      assert.equal((await call(route, "OPTIONS")).status, 204);
    }
    for (const route of [
      "/repos/github.com/unknown/repo/-/stars",
      "/repos/github.com/unknown/repo/-/releases/v1.0.0/mods/alpha/downloads",
      path("v2.0.0", "alpha"), path("v1.0.0", "missing"),
    ]) assert.equal((await call(route)).status, 404, route);
    for (const route of [path("invalid", "alpha"), path("v1.0.0", "INVALID")])
      assert.equal((await call(route)).status, 400, route);
    assert.equal(h.gh.calls.length, before);
  } finally { await h.done(); }
});

test("repository mod downloads sum cached releases and variants", async () => {
  const first = await archive("1.0.0");
  const variant = await archive("1.0.0", "alpha", { other: "2.0.0" });
  const beta = await archive("1.0.0", "beta");
  const second = await archive("2.0.0");
  const [sha1, shaVariant, sha2] = await Promise.all([first, variant, second].map(sha256Hex));
  const h = await harness({
    "owner/any-name": [
      { tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants: [
        { name: "tinkerglass-mod-one.zip", assetId: 11, zip: first },
        { name: "tinkerglass-mod-two.zip", assetId: 12, zip: variant },
        { name: "tinkerglass-mod-beta.zip", assetId: 13, zip: beta },
      ] },
      { tag: "v2.0.0", id: 2, assetId: 14, zip: second },
    ],
    "other/repo": [{ tag: "v1.0.0", id: 3, assetId: 15, zip: first }],
  }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const path = (id: string) => `${REPO}/-/mods/${id}/downloads`;
  try {
    for (const repo of [REPO, "/repos/github.com/other/repo"]) {
      assert.equal((await h.call(`${repo}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    }
    assert.equal((await h.call(`${REPO}/-/releases/v2.0.0`, { method: "POST" })).status, 200);
    for (const [repo, tag, digest] of [
      [REPO, "v1.0.0", sha1], [REPO, "v1.0.0", sha1],
      [REPO, "v1.0.0", shaVariant], [REPO, "v2.0.0", sha2],
      ["/repos/github.com/other/repo", "v1.0.0", sha1],
    ]) {
      const response = await h.call(`${repo}/-/releases/${tag}/mods/alpha/variants/${digest}/archive`);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    assert.equal((await h.call(yankRoute(sha1), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 200);
    const before = h.gh.calls.length;
    h.gh.state.down = true;
    const call = (route: string, method = "GET") => h.call(route, { method });
    const response = await call(path("alpha"));
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.deepEqual(body, { downloads: 4 });
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema({ $id: "proxy", components: proxyOpenApi.components });
    const validate = ajv.compile({ $ref: "proxy#/components/schemas/Downloads" });
    assert.ok(validate(body), JSON.stringify(validate.errors));
    assert.deepEqual(await (await call(path("beta"))).json(), { downloads: 0 });
    assert.deepEqual(await (await call("/repos/github.com/other/repo/-/mods/alpha/downloads")).json(), { downloads: 1 });
    assert.equal((await call(path("missing"))).status, 404);
    assert.equal((await call("/repos/github.com/unknown/repo/-/mods/alpha/downloads")).status, 404);
    assert.equal((await call(path("INVALID"))).status, 400);
    assert.equal((await call(path("alpha"), "HEAD")).status, 405);
    assert.equal((await call(path("alpha"), "POST")).status, 405);
    assert.equal((await call(path("alpha"), "OPTIONS")).status, 204);
    assert.equal(h.gh.calls.length, before);
  } finally { await h.done(); }
});

test("catalog metadata stays unchanged when downloads and attestations change", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const release = `${REPO}/-/releases/v1.0.0`;
  const paths = ["/repos", REPO, `${REPO}/-/releases`, `${release}/mods`, `${release}/mods/alpha/variants`];
  const snapshot = () => Promise.all(paths.map(async (path) => {
    const response = await h.call(path);
    assert.equal(response.status, 200, path);
    return response.json();
  }));
  try {
    const announced = await h.call(release, { method: "POST" });
    const repo = await announced.json() as { releases: { mods: { alpha: object[] } }[] };
    assert.ok(!Object.hasOwn(repo, "firstSeen"));
    assert.ok(!Object.hasOwn(repo, "lastSeen"));
    for (const field of ["firstSeen", "lastSeen", "downloads", "attestations"])
      assert.ok(!Object.hasOwn(repo.releases[0].mods.alpha[0], field), field);
    const before = await snapshot();
    const response = await h.call(`${release}/mods/alpha/variants/${digest}/archive`);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    const upload = await h.call(attestations(digest), {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: JSON.stringify(bundle(digest)),
    });
    assert.equal(upload.status, 200);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await (await h.call(`${release}/mods/alpha/downloads`)).json(), { downloads: 1 });
    const set = await (await h.call(attestations(digest))).json() as { bundles: unknown[] };
    assert.equal(set.bundles.length, 1);
  } finally { await h.done(); }
});

test("cached release, mod and variant listings support GET and HEAD without contacting GitHub", async () => {
  const first = await archive("1.0.0");
  const variant = await archive("1.0.0", "alpha", { other: "2.0.0" });
  const second = await archive("2.0.0", "beta");
  const digest = await sha256Hex(first);
  const h = await harness({ "owner/any-name": [
    { tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants: [
      { name: "tinkerglass-mod-one.zip", assetId: 11, zip: first },
      { name: "tinkerglass-mod-two.zip", assetId: 12, zip: variant },
    ] },
    { tag: "v2.0.0", id: 2, assetId: 13, zip: second },
  ] }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const base = `${REPO}/-/releases`;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(`${base}/latest/mods`)).status, 400);
    assert.equal((await h.call(`${REPO}/-/releases/v2.0.0`, { method: "POST" })).status, 200);
    assert.deepEqual(await (await h.call(yankRoute(digest), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` }, body: JSON.stringify({ reason: "bad" }),
    })).json(), { sha256: digest, yanked: "bad" });
    const catalog = await (await h.call(REPO)).json() as {
      releases: { tag: string; mods: Record<string, { sha256: string; yanked?: string }[]> }[];
    };
    const older = catalog.releases.find((r) => r.tag === "v1.0.0")!;
    const newer = catalog.releases.find((r) => r.tag === "v2.0.0")!;
    const cases = [
      { path: base, expected: { releases: catalog.releases }, schema: "ReleaseList" },
      { path: `${base}/v1.0.0/mods`, expected: { mods: older.mods }, schema: "ModList" },
      { path: `${base}/v1.0.0/mods/alpha/variants`, expected: { variants: older.mods.alpha }, schema: "VariantList" },
      { path: `${base}/v2.0.0/mods`, expected: { mods: newer.mods }, schema: "ModList" },
      { path: `${base}/v2.0.0/mods/beta/variants`, expected: { variants: newer.mods.beta }, schema: "VariantList" },
    ];
    assert.equal(older.mods.alpha.find((v) => v.sha256 === digest)?.yanked, "bad");
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema({ $id: "proxy", components: proxyOpenApi.components });
    const before = h.gh.calls.length;
    h.gh.state.down = true;
    h.tick(301_000);
    assert.equal((await h.call(attestations(digest, "latest"))).status, 400);
    assert.equal((await h.call(attestations(await sha256Hex(second), "v2.0.0", REPO, "beta"))).status, 200);
    assert.equal((await h.call(attestations(await sha256Hex(second)))).status, 404);
    for (const { path, expected, schema } of cases) {
      const get = await h.call(path);
      assert.equal(get.status, 200, path);
      const body: unknown = await get.json();
      assert.deepEqual(body, expected);
      const validate = ajv.compile({ $ref: `proxy#/components/schemas/${schema}` });
      assert.ok(validate(body), JSON.stringify(validate.errors));
      const head = await h.call(path, { method: "HEAD" });
      assert.equal(head.status, 200, path);
      assert.equal(head.body, null);
      assert.equal(head.headers.get("content-type"), get.headers.get("content-type"));
      assert.equal(head.headers.get("cache-control"), METADATA_CACHE_CONTROL);
      assert.equal(head.headers.get("access-control-allow-origin"), "*");
      assert.equal((await h.call(path, { method: "POST" })).status, 405);
      assert.equal((await h.call(path, { method: "OPTIONS" })).status, 204);
    }
    for (const path of [
      "/repos/github.com/unknown/repo/-/releases",
      `${base}/v3.0.0/mods`,
      `${base}/v1.0.0/mods/beta/variants`,
    ]) {
      assert.equal((await h.call(path)).status, 404, path);
      const head = await h.call(path, { method: "HEAD" });
      assert.equal(head.status, 404, path);
      assert.equal(head.body, null);
    }
    for (const path of [`${base}/not-a-tag/mods`, `${base}/v1.0.0/mods/INVALID/variants`]) {
      assert.equal((await h.call(path)).status, 400, path);
      const head = await h.call(path, { method: "HEAD" });
      assert.equal(head.status, 400, path);
      assert.equal(head.body, null);
    }
    assert.equal(h.gh.calls.length, before);
    const running = await serveProxy({ dir: h.dir, port: 0, refresh: false, env: {}, log: () => {} });
    try {
      const get = await fetch(`${running.url}${base}/v1.0.0/mods/alpha/variants`);
      assert.equal(get.status, 200);
      assert.deepEqual(await get.json(), { variants: older.mods.alpha });
      const head = await fetch(`${running.url}${base}/v1.0.0/mods/alpha/variants`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      assert.equal((await fetch(`${running.url}${base}/v3.0.0/mods`, { method: "HEAD" })).status, 404);
    } finally { await running.close(); }
  } finally { await h.done(); }
});

test("indexes mod IDs and digest-selected variants atomically", async () => {
  const first = await archive("1.0.0");
  const second = await archive("1.0.0", "alpha", { other: "2.0.0" });
  const third = await archive("1.0.0", "beta");
  const digests = await Promise.all([first, second, third].map(sha256Hex));
  const release: Release = { tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants: [
    { name: "tinkerglass-mod.zip", assetId: 11, zip: first },
    { name: "tinkerglass-mod-something.zip", assetId: 12, zip: second },
    { name: "tinkerglass-mod-else.zip", assetId: 13, zip: third },
    { name: "checksums.txt", assetId: 14, zip: new Uint8Array([0]) },
  ] };
  const h = await harness({ "owner/any-name": [release] });
  const path = (id: string, digest: string, tag = "v1.0.0") =>
    `${REPO}/-/releases/${tag}/mods/${id}/variants/${digest}/archive`;
  try {
    const announced = await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    assert.equal(announced.status, 200);
    const catalog = await announced.json() as { releases: {
      tag: string; mods: Record<string, { sha256: string; manifest: { id: string; platforms: Record<string, string> } }[]>;
    }[] };
    assert.equal(Object.hasOwn(catalog, "latest"), false);
    const mods = catalog.releases[0].mods;
    assert.deepEqual(Object.keys(mods), ["alpha", "beta"]);
    assert.deepEqual(mods.alpha.map((v) => v.sha256).sort(), digests.slice(0, 2).sort());
    assert.deepEqual(mods.alpha.find((v) => v.sha256 === digests[1])!.manifest.platforms, { other: "2.0.0" });
    assert.equal(mods.beta[0].manifest.id, "beta");
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema({ $id: "proxy", components: proxyOpenApi.components });
    const validate = ajv.compile({ $ref: "proxy#/components/schemas/Repo" });
    assert.ok(validate(catalog), JSON.stringify(validate.errors));
    for (const [id, digest, bytes] of [["alpha", digests[0], first], ["alpha", digests[1], second], ["beta", digests[2], third]] as const) {
      const response = await h.call(path(id, digest));
      assert.equal(response.status, 200);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    }
    assert.equal((await h.call(path("beta", digests[0]))).status, 404);
    assert.equal((await h.call(path("beta", digests[2], "latest"))).status, 400);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/mods/alpha/variants/not-a-digest/archive`)).status, 400);
    release.variants!.pop();
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200, "unrelated assets do not affect pin");
    release.variants!.pop();
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 502, "removing a pinned variant is rejected");
    release.variants!.push(
      { name: "tinkerglass-mod-else.zip", assetId: 13, zip: third },
      { name: "tinkerglass-mod-added.zip", assetId: 15, zip: third });
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 502, "adding a variant to a pinned release is rejected");
  } finally { await h.done(); }
});

test("release images are stored per variant and fetched by ordered index", async () => {
  const firstImage = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const secondImage = new Uint8Array([0xff, 0xd8, 0xff, 0xdb]);
  const first = await archive("1.0.0", "alpha", { zv902: "1.0.1600" }, [
    { path: "screenshots/front.png", bytes: firstImage },
  ]);
  const second = await archive("1.0.0", "alpha", { other: "2.0.0" }, [
    { path: "screenshots/rear.jpg", bytes: secondImage },
    { path: "screenshots/common.png", bytes: firstImage },
  ]);
  const [firstDigest, secondDigest, firstImageDigest, secondImageDigest] =
    await Promise.all([first, second, firstImage, secondImage].map(sha256Hex));
  const release: Release = { tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants: [
    { name: "tinkerglass-mod.zip", assetId: 11, zip: first },
    { name: "tinkerglass-mod-second.zip", assetId: 12, zip: second },
  ] };
  const h = await harness({ "owner/any-name": [release] }, {
    env: { TG_PROXY_ADMIN_PUBLIC_KEY: ADMIN_PUBLIC_KEY },
  });
  const imageRoute = (digest: string, index = 0) =>
    `${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/images/${index}`;
  const dropVariant = (digest: string) =>
    `${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}`;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal(existsSync(join(h.dir, "sha256", firstImageDigest)), true);
    assert.equal(existsSync(join(h.dir, "sha256", secondImageDigest)), true);

    const response = await h.call(imageRoute(firstDigest));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("etag"), `"sha256-${firstImageDigest}"`);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), firstImage);
    const secondResponse = await h.call(imageRoute(secondDigest));
    assert.equal(secondResponse.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(new Uint8Array(await secondResponse.arrayBuffer()), secondImage);
    const sharedResponse = await h.call(imageRoute(secondDigest, 1));
    assert.deepEqual(new Uint8Array(await sharedResponse.arrayBuffer()), firstImage);
    const head = await h.call(imageRoute(firstDigest), { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(firstImage.length));
    assert.equal((await h.call(imageRoute(firstDigest), {
      headers: { "if-none-match": `"sha256-${firstImageDigest}"` },
    })).status, 304);
    assert.equal((await h.call(imageRoute(firstDigest, 1))).status, 404);
    assert.equal((await h.call(imageRoute(firstDigest).replace("/images/0", "/images/01"))).status, 400);

    const firstDelete = await h.call(dropVariant(firstDigest), { method: "DELETE", headers: {
      authorization: `Bearer ${DELETE_TOKEN}`,
    } });
    assert.equal(firstDelete.status, 204, h.logs.join("\n"));
    assert.equal((await h.call(imageRoute(firstDigest))).status, 404);
    assert.equal((await h.call(imageRoute(secondDigest))).status, 200, "other variant retains its images");
    assert.equal(existsSync(join(h.dir, "sha256", firstImageDigest)), true, "shared image blob remains referenced");
    assert.equal((await h.call(dropVariant(secondDigest), { method: "DELETE", headers: {
      authorization: `Bearer ${DELETE_TOKEN}`,
    } })).status, 204);
    assert.equal((await h.call(imageRoute(secondDigest))).status, 404);
    assert.equal(existsSync(join(h.dir, "sha256", firstImageDigest)), false);
    assert.equal(existsSync(join(h.dir, "sha256", secondImageDigest)), false);
  } finally { await h.done(); }
});

test("rejects incomplete, duplicate, and excessive multi-archive releases without catalog entries", async () => {
  const good = await archive("1.0.0");
  const invalid = await archive("2.0.0", "beta");
  const shared = await archive("1.0.0", "beta");
  const release: Release = { tag: "v1.0.0", id: 1, assetId: 11, zip: good, variants: [
    { name: "tinkerglass-mod-good.zip", assetId: 11, zip: good },
    { name: "tinkerglass-mod-bad.zip", assetId: 12, zip: invalid },
  ] };
  const [goodDigest, sharedDigest] = await Promise.all([good, shared].map(sha256Hex));
  const h = await harness({
    "owner/any-name": [release],
    "other/repo": [{ tag: "v1.0.0", id: 2, assetId: 20, zip: shared }],
  });
  try {
    assert.equal((await h.call("/repos/github.com/other/repo/-/releases/v1.0.0", { method: "POST" })).status, 200);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 422);
    assert.ok(!existsSync(join(h.dir, "sha256", goodDigest)), "failed validation leaves no finalized blob");
    const listed = await (await h.call("/repos")).json() as { repos: { url: string }[] };
    assert.deepEqual(listed.repos.map(({ url }) => url), ["https://github.com/other/repo"]);

    release.variants = [
      { name: "tinkerglass-mod-shared-one.zip", assetId: 11, zip: shared },
      { name: "tinkerglass-mod-shared-two.zip", assetId: 12, zip: shared },
    ];
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 422, "duplicate mod ID and digest");
    assert.ok(existsSync(join(h.dir, "sha256", sharedDigest)), "failed admission preserves a blob still referenced");
    release.variants = Array.from({ length: 33 }, (_, i) =>
      ({ name: `tinkerglass-mod-${i}.zip`, assetId: 100 + i, zip: good }));
    const before = h.gh.calls.length;
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 422);
    assert.ok(!h.gh.calls.slice(before).some((call) => call.url.includes("/releases/assets/")));
    const afterLimit = await (await h.call("/repos")).json() as { repos: { url: string }[] };
    assert.deepEqual(afterLimit.repos.map(({ url }) => url), ["https://github.com/other/repo"]);
  } finally { await h.done(); }
});

test("admits exactly 32 archives and rejects latest", async () => {
  const variants = await Promise.all(Array.from({ length: 32 }, async (_, i) => ({
    name: `tinkerglass-mod-${i}.zip`, assetId: i + 1,
    zip: await archive("1.0.0", "alpha", { zv902: `1.0.${i}` }),
  })));
  const later = await archive("2.0.0", "beta");
  const h = await harness({ "owner/any-name": [
    { tag: "v1.0.0", id: 1, assetId: 1, zip: variants[0].zip, variants },
    { tag: "v2.0.0", id: 2, assetId: 100, zip: later },
  ] });
  try {
    const response = await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    assert.equal(response.status, 200);
    const view = await response.json() as { releases: { mods: { alpha: unknown[] } }[] };
    assert.equal(view.releases[0].mods.alpha.length, 32);
    const digest = await sha256Hex(variants[0].zip);
    assert.equal((await h.call(`${REPO}/-/releases/latest/mods/alpha/variants/${digest}/archive`)).status, 400);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`)).status, 200);
  } finally { await h.done(); }
});

test("archive yanks and blob repair target only the selected variant", async () => {
  const first = await archive("1.0.0");
  const second = await archive("1.0.0", "alpha", { other: "2.0.0" });
  const [sha1, sha2] = await Promise.all([first, second].map(sha256Hex));
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants: [
    { name: "tinkerglass-mod-one.zip", assetId: 11, zip: first },
    { name: "tinkerglass-mod-two.zip", assetId: 12, zip: second },
  ] }] }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const path = (digest: string) => `${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(yankRoute(sha1), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 200);
    assert.equal((await h.call(path(sha1))).status, 410);
    assert.equal((await h.call(attestations(sha1), { method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: JSON.stringify(bundle(sha1)) })).status, 410);
    rmSync(join(h.dir, "sha256", sha2));
    const before = h.gh.calls.length;
    const response = await h.call(path(sha2));
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), second);
    assert.ok(h.gh.calls.slice(before).some((call) => call.url.endsWith("/releases/assets/12")));
    assert.ok(!h.gh.calls.slice(before).some((call) => call.url.endsWith("/releases/assets/11")));
  } finally { await h.done(); }
});

test("archive rechecks a yank after blob repair", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
  const gh = github(releases);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let blockAsset = false;
  const h = await harness(releases, {
    config: { adminPublicKey: ADMIN_PUBLIC_KEY },
    fetch: async (input, init) => {
      if (blockAsset && String(input).endsWith("/releases/assets/11")) {
        blockAsset = false;
        entered();
        await gate;
      }
      return gh.fetcher(input, init);
    },
  });
  const path = `${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    rmSync(join(h.dir, "sha256", digest));
    blockAsset = true;
    const pending = h.call(path);
    await within(started, "blob repair download started");
    assert.equal((await h.call(yankRoute(digest), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 200);
    release();
    assert.equal((await pending).status, 410);
  } finally { release(); await h.done(); }
});

test("blob repair does not restore an archive deleted during download", async () => {
  const first = await archive("1.0.0");
  const second = await archive("1.0.0", "bravo");
  const digest = await sha256Hex(first);
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants: [
    { name: "tinkerglass-mod-one.zip", assetId: 11, zip: first },
    { name: "tinkerglass-mod-two.zip", assetId: 12, zip: second },
  ] }] };
  const gh = github(releases);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let block = false;
  const h = await harness(releases, { config: { adminPublicKey: ADMIN_PUBLIC_KEY }, fetch: async (input, init) => {
    if (block && String(input).endsWith("/releases/assets/11")) { entered(); await gate; }
    return gh.fetcher(input, init);
  } });
  const path = `${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}`;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    rmSync(join(h.dir, "sha256", digest));
    block = true;
    const pending = h.call(`${path}/archive`);
    await within(started, "blob repair download");
    assert.equal((await h.call(path, { method: "DELETE", headers: { authorization: `Bearer ${DELETE_TOKEN}` } })).status, 204);
    release();
    assert.equal((await pending).status, 404);
    assert.equal(existsSync(join(h.dir, "sha256", digest)), false);
  } finally { release(); await h.done(); }
});

test("deleting a cached variant preserves the complete upstream release pin", async () => {
  const first = await archive("1.0.0");
  const second = await archive("1.0.0", "alpha", { other: "2.0.0" });
  const [firstDigest, secondDigest] = await Promise.all([first, second].map(sha256Hex));
  const variants = [
    { name: "tinkerglass-mod-one.zip", assetId: 11, zip: first, digest: false },
    { name: "tinkerglass-mod-two.zip", assetId: 12, zip: second },
  ];
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    const variant = `${REPO}/-/releases/v1.0.0/mods/alpha/variants/${firstDigest}`;
    assert.equal((await h.call(variant, { method: "DELETE",
      headers: { authorization: `Bearer ${DELETE_TOKEN}` } })).status, 204);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    variants[0].zip = first.slice();
    variants[0].zip[0] ^= 1;
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 502);
    variants[0].zip = first;

    rmSync(join(h.dir, "sha256", secondDigest));
    const repaired = await h.call(`${REPO}/-/releases/v1.0.0/mods/alpha/variants/${secondDigest}/archive`);
    assert.equal(repaired.status, 200);
    assert.deepEqual(new Uint8Array(await repaired.arrayBuffer()), second);
  } finally { await h.done(); }
});

test("shared digest permits attestation upload while any owning variant is not yanked", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const h = await harness({
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "other/repo": [{ tag: "v1.0.0", id: 2, assetId: 12, zip }],
  }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(yankRoute(digest), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 200);
    assert.equal((await h.call(attestations(digest, "latest"))).status, 400);
    assert.equal((await h.call("/repos/github.com/other/repo/-/releases/v1.0.0", { method: "POST" })).status, 200);
    const before = h.gh.calls.length;
    h.gh.state.down = true;
    const upload = await h.call(attestations(digest), { method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: JSON.stringify(bundle(digest)) });
    assert.equal(upload.status, 200);
    const shared = await (await h.call(attestations(digest, "v1.0.0", "/repos/github.com/other/repo"))).json() as {
      bundles: unknown[];
    };
    assert.equal(shared.bundles.length, 1);
    assert.equal((await h.call(attestations(digest, "v1.0.0"))).status, 200);
    for (const route of [
      attestations(digest, "v2.0.0"),
      attestations(digest, "v1.0.0", REPO, "beta"),
      attestations(digest, "v1.0.0", "/repos/github.com/unknown/repo"),
      attestations("a".repeat(64)),
      `/attestations/sha256/${digest}`,
    ]) {
      assert.equal((await h.call(route)).status, 404, route);
      assert.equal((await h.call(route, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        body: JSON.stringify(bundle(digest)) })).status, 404, route);
    }
    for (const route of [attestations(digest, "invalid"), attestations(digest, "v1.0.0", REPO, "INVALID"),
      attestations("invalid")]) assert.equal((await h.call(route)).status, 400, route);
    assert.equal((await h.call(attestations(digest), { method: "HEAD" })).status, 405);
    assert.equal((await h.call(attestations(digest), { method: "OPTIONS" })).status, 204);
    assert.equal(h.gh.calls.length, before);
  } finally { await h.done(); }
});

test("JWT-protected deletes cascade and retain digest data while shared", async () => {
  const first = await archive("1.0.0");
  const second = await archive("2.0.0");
  const third = await archive("3.0.0");
  const digest1 = await sha256Hex(first);
  const digest2 = await sha256Hex(second);
  const digest3 = await sha256Hex(third);
  const otherRepo = "/repos/github.com/other/repo";
  const h = await harness({
    "owner/any-name": [
      { tag: "v1.0.0", id: 1, assetId: 11, zip: first },
      { tag: "v2.0.0", id: 2, assetId: 12, zip: second },
      { tag: "v3.0.0", id: 3, assetId: 13, zip: third },
    ],
    "other/repo": [{ tag: "v1.0.0", id: 4, assetId: 14, zip: first }],
  }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const auth = { authorization: `Bearer ${DELETE_TOKEN}` };
  const del = (path: string) => h.call(path, { method: "DELETE", headers: auth });
  const blob = (digest: string) => join(h.dir, "sha256", digest);
  const bundleFile = join(h.dir, "bundles", bundleId(bundle(digest1)));
  try {
    for (const [repo, tag] of [
      [REPO, "v1.0.0"], [REPO, "v2.0.0"], [REPO, "v3.0.0"], [otherRepo, "v1.0.0"],
    ]) assert.equal((await h.call(`${repo}/-/releases/${tag}`, { method: "POST" })).status, 200);
    assert.equal((await h.call(attestations(digest1), {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: JSON.stringify(bundle(digest1)),
    })).status, 200);
    assert.ok(existsSync(blob(digest1)));
    assert.ok(existsSync(bundleFile));

    assert.equal((await h.call(REPO, { method: "DELETE", headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).status, 401);
    const clear = await del(attestations(digest1));
    assert.equal(clear.status, 204);
    assert.equal(clear.body, null);
    assert.equal(clear.headers.get("cache-control"), "no-store");
    assert.equal(clear.headers.get("access-control-allow-methods"), "GET, HEAD, POST, DELETE, OPTIONS");
    const cleared = await (await h.call(attestations(digest1))).json() as { bundles: unknown[]; github: unknown; githubIds: number[] };
    assert.deepEqual(cleared, { sha256: digest1, bundles: [], githubIds: [], github: null });
    assert.ok(!existsSync(bundleFile));

    assert.equal((await h.call(attestations(digest1), {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: JSON.stringify(bundle(digest1)),
    })).status, 200);
    assert.equal((await del(`${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest1}`)).status, 204);
    assert.ok(existsSync(blob(digest1)), "other repository still owns the digest");
    assert.ok(existsSync(bundleFile), "shared digest still owns its bundle");

    assert.equal((await del(`${REPO}/-/releases/v2.0.0/mods/alpha`)).status, 204);
    assert.ok(!existsSync(blob(digest2)));
    assert.equal((await del(`${REPO}/-/releases/v3.0.0`)).status, 204);
    assert.ok(!existsSync(blob(digest3)));
    assert.equal((await del(REPO)).status, 204);
    assert.equal((await h.call(REPO)).status, 404);
    assert.ok(existsSync(blob(digest1)), "other repository still owns the digest");

    assert.equal((await del(otherRepo)).status, 204);
    assert.ok(!existsSync(blob(digest1)));
    assert.ok(!existsSync(bundleFile));
    assert.equal((await del(otherRepo)).status, 404);
    assert.equal((await del(attestations(digest1))).status, 404);
  } finally { await h.done(); }
});

test("one attestation is removed by its Rekor log index", async () => {
  const zip = await archive("1.0.0", "alpha");
  const digest = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const withLog = (extra: string, logIndex: string) => {
    const b = bundle(digest, extra);
    return { ...b, verificationMaterial: { ...b.verificationMaterial, tlogEntries: [{ logIndex }] } };
  };
  const del = (query: string) => h.call(`${attestations(digest)}${query}`, { method: "DELETE", headers: { authorization: `Bearer ${DELETE_TOKEN}` } });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(attestations(digest), { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify([withLog("a", "123"), withLog("b", "456")]) })).status, 200);
    const count = async () => ((await (await h.call(attestations(digest))).json()) as { bundles: unknown[] }).bundles.length;
    assert.equal(await count(), 2);
    assert.equal((await del("?log-index=abc")).status, 400);
    assert.equal((await del("?log-index=999")).status, 404);
    assert.equal((await h.call(`${attestations(digest)}?log-index=123`, { method: "DELETE" })).status, 401);
    assert.equal((await del("?log-index=123")).status, 204);
    assert.equal(await count(), 1);
    assert.ok(!existsSync(join(h.dir, "bundles", bundleId(withLog("a", "123")))));
    assert.ok(existsSync(join(h.dir, "bundles", bundleId(withLog("b", "456")))));
    assert.equal((await del("?log-index=123")).status, 404);
  } finally { await h.done(); }
});

test("failed variant image cleanup remains retryable after metadata deletion", async () => {
  const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const zip = await archive("1.0.0", "alpha", undefined, [{ path: "screenshots/front.png", bytes: image }]);
  const digest = await sha256Hex(zip);
  const imageDigest = await sha256Hex(image);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const path = `${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}`;
  const imageBlob = join(h.dir, "sha256", imageDigest);
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    rmSync(imageBlob);
    mkdirSync(imageBlob);
    const failed = await h.call(path, { method: "DELETE", headers: { authorization: `Bearer ${DELETE_TOKEN}` } });
    assert.equal(failed.status, 500);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/mods`)).status, 404);

    rmSync(imageBlob, { recursive: true });
    const retried = await h.call(path, { method: "DELETE", headers: { authorization: `Bearer ${DELETE_TOKEN}` } });
    assert.equal(retried.status, 204);
    assert.ok(!existsSync(imageBlob));
  } finally { await h.done(); }
});

test("attestation uploads recheck variant and yank eligibility after reading the body", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const otherRepo = "/repos/github.com/other/repo";
  const h = await harness({
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "other/repo": [{ tag: "v1.0.0", id: 2, assetId: 12, zip }],
  }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const releases: (() => void)[] = [];
  const blockedUpload = (payload: unknown) => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    releases.push(release);
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        entered();
        await gate;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
        controller.close();
      },
    });
    const response = h.proxy.handle(new Request(`${BASE}${attestations(digest)}`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      body, duplex: "half",
    } as RequestInit));
    return { started, release, response };
  };
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(`${otherRepo}/-/releases/v1.0.0`, { method: "POST" })).status, 200);

    const accepted = blockedUpload(bundle(digest, "other owner remains eligible"));
    await within(accepted.started, "attestation upload body read");
    assert.equal((await h.call(yankRoute(digest), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 200);
    accepted.release();
    assert.equal((await accepted.response).status, 200);

    const rejected = blockedUpload(bundle(digest, "last owner removed"));
    await within(rejected.started, "second attestation upload body read");
    assert.equal((await h.call(otherRepo, { method: "DELETE",
      headers: { authorization: `Bearer ${DELETE_TOKEN}` } })).status, 204);
    rejected.release();
    assert.equal((await rejected.response).status, 410);
    const response = await h.call(attestations(digest));
    assert.deepEqual((await response.json() as { bundles: unknown[] }).bundles,
      [bundle(digest, "other owner remains eligible")]);
  } finally { for (const release of releases) release(); await h.done(); }
});

test("migrates legacy cache metadata and rolls back invalid manifests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-migration-"));
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const db = new DatabaseSync(join(dir, "db.sqlite"));
  db.exec(`CREATE TABLE mods (key TEXT PRIMARY KEY, host TEXT NOT NULL, url TEXT NOT NULL,
      first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, downloads INTEGER NOT NULL DEFAULT 0, stars INTEGER, latest TEXT);
    CREATE TABLE releases (mod TEXT NOT NULL, tag TEXT NOT NULL, release_id INTEGER NOT NULL, asset_id INTEGER NOT NULL,
      sha256 TEXT NOT NULL, size INTEGER NOT NULL, manifest TEXT NOT NULL, first_seen TEXT NOT NULL,
      downloads INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (mod, tag));
    CREATE TABLE checks (digest TEXT PRIMARY KEY, checked_at TEXT NOT NULL, error TEXT);
    INSERT INTO mods VALUES ('github.com/owner/any-name', 'github.com', 'https://github.com/owner/any-name',
      'old', 'old', 4, 7, 'v1.0.0');`);
  const manifest = JSON.stringify((await readModRelease(zip)).meta.manifest);
  db.prepare("INSERT INTO releases VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "github.com/owner/any-name", "v1.0.0", 1, 11, digest, zip.length, "{}", "old", 4);
  db.prepare("INSERT INTO checks VALUES (?, ?, ?)").run(digest, "old", "lookup failed");
  db.close();
  try {
    assert.throws(() => new Store(dir), /cannot migrate.*invalid manifest id/);
    const old = new DatabaseSync(join(dir, "db.sqlite"));
    assert.ok(!(old.prepare("PRAGMA table_info(releases)").all() as { name: string }[]).some((column) => column.name === "mod_id"));
    old.prepare("UPDATE releases SET manifest = ?").run(manifest);
    old.close();
    const store = new Store(dir);
    store.writeBlob(digest, zip);
    store.close();
    const proxy = createProxy({ dir, refresh: false, env: {}, log: () => {},
      fetch: async () => new Response("down", { status: 503 }) });
    try {
      const listing = await (await proxy.handle(new Request(`${BASE}${REPO}`))).json() as {
        releases: { mods: { alpha: { sha256: string }[] } }[];
      };
      assert.deepEqual(await (await proxy.handle(new Request(
        `${BASE}${REPO}/-/releases/v1.0.0/mods/alpha/downloads`))).json(), { downloads: 4 });
      assert.deepEqual(await (await proxy.handle(new Request(`${BASE}${REPO}/-/stars`))).json(), { stars: 7 });
      assert.equal(Object.hasOwn(listing, "latest"), false);
      assert.equal(Object.hasOwn(listing.releases[0].mods.alpha[0], "downloads"), false);
      assert.equal(Object.hasOwn(listing.releases[0].mods.alpha[0], "yanked"), false);
      assert.equal(listing.releases[0].mods.alpha[0].sha256, digest);
      const set = await (await proxy.handle(new Request(`${BASE}${attestations(digest)}`))).json() as {
        github: { checkedAt: string; error: string };
      };
      assert.deepEqual(set.github, { checkedAt: "old", error: "lookup failed" });
      const response = await proxy.handle(new Request(`${BASE}${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`));
      assert.equal(response.status, 200);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), zip);
    } finally { await proxy.close(); }
    const migrated = new DatabaseSync(join(dir, "db.sqlite"));
    try {
      for (const table of ["mods", "releases"]) {
        const columns = migrated.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        assert.ok(!columns.some(({ name }) => name === "first_seen" || name === "last_seen"), table);
      }
      assert.equal((migrated.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 9);
      assert.equal((migrated.prepare("SELECT COUNT(*) AS count FROM release_images").get() as { count: number }).count, 0);
      assert.equal((migrated.prepare("SELECT COUNT(*) AS count FROM release_pins").get() as { count: number }).count, 1);
      assert.equal((migrated.prepare("SELECT yanked FROM releases").get() as { yanked: string | null }).yanked, null);
    } finally { migrated.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("migrates release-scoped images to each cached variant", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-image-migration-"));
  const db = new DatabaseSync(join(dir, "db.sqlite"));
  const firstVariant = "a".repeat(64);
  const secondVariant = "b".repeat(64);
  db.exec(`CREATE TABLE mods (
      key TEXT PRIMARY KEY, host TEXT NOT NULL, url TEXT NOT NULL, downloads INTEGER NOT NULL DEFAULT 0, stars INTEGER, latest TEXT);
    CREATE TABLE releases (
      mod TEXT NOT NULL, tag TEXT NOT NULL, mod_id TEXT NOT NULL, release_id INTEGER NOT NULL, asset_id INTEGER NOT NULL,
      sha256 TEXT NOT NULL, size INTEGER NOT NULL, manifest TEXT NOT NULL, downloads INTEGER NOT NULL DEFAULT 0,
      yanked TEXT, PRIMARY KEY (mod, tag, mod_id, sha256), UNIQUE (mod, tag, asset_id));
    CREATE TABLE release_images (
      mod TEXT NOT NULL, tag TEXT NOT NULL, mod_id TEXT NOT NULL, image_index INTEGER NOT NULL, path TEXT NOT NULL,
      sha256 TEXT NOT NULL, size INTEGER NOT NULL, media_type TEXT NOT NULL,
      PRIMARY KEY (mod, tag, mod_id, image_index), UNIQUE (mod, tag, mod_id, path));
    INSERT INTO releases VALUES
      ('github.com/owner/repo', 'v1.0.0', 'alpha', 1, 11, '${firstVariant}', 10, '{}', 0, NULL),
      ('github.com/owner/repo', 'v1.0.0', 'alpha', 1, 12, '${secondVariant}', 11, '{}', 0, NULL);
    INSERT INTO release_images VALUES
      ('github.com/owner/repo', 'v1.0.0', 'alpha', 0, 'screenshots/front.png', '${"c".repeat(64)}', 8, 'image/png');
    PRAGMA user_version = 7;`);
  db.close();
  try {
    const store = new Store(dir);
    try {
      assert.equal((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 9);
      const migratedImages = store.db.prepare(`SELECT variant_sha256, image_index, path
        FROM release_images ORDER BY variant_sha256`).all() as {
          variant_sha256: string; image_index: number; path: string;
        }[];
      assert.deepEqual(migratedImages.map(({ variant_sha256, image_index, path }) =>
        ({ variant_sha256, image_index, path })), [
        { variant_sha256: firstVariant, image_index: 0, path: "screenshots/front.png" },
        { variant_sha256: secondVariant, image_index: 0, path: "screenshots/front.png" },
      ]);
      assert.equal(store.releaseImage("github.com/owner/repo", "v1.0.0", "alpha", firstVariant, 0)?.sha256,
        "c".repeat(64));
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("concurrent proxy starts recheck migration state after acquiring the lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-migration-race-"));
  const gate = join(dir, "start");
  const db = new DatabaseSync(join(dir, "db.sqlite"));
  db.exec(`CREATE TABLE mods (
      key TEXT PRIMARY KEY, host TEXT NOT NULL, url TEXT NOT NULL, first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL, downloads INTEGER NOT NULL DEFAULT 0, stars INTEGER, latest TEXT);
    CREATE TABLE releases (
      mod TEXT NOT NULL, tag TEXT NOT NULL, release_id INTEGER NOT NULL, asset_id INTEGER NOT NULL,
      sha256 TEXT NOT NULL, size INTEGER NOT NULL, manifest TEXT NOT NULL, first_seen TEXT NOT NULL,
      downloads INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (mod, tag));
    PRAGMA user_version = 1;`);
  db.exec("PRAGMA journal_mode = WAL");
  const insert = db.prepare("INSERT INTO releases VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (let i = 0; i < 1000; i++)
    insert.run("github.com/owner/repo", `v1.0.${i}`, i + 1, i + 1, i.toString(16).padStart(64, "0"),
      1, '{"id":"alpha"}', "old", 0);
  db.close();
  const moduleUrl = new URL("../src/store.ts", import.meta.url).href;
  const script = `
    import { existsSync } from "node:fs";
    import { Store } from ${JSON.stringify(moduleUrl)};
    while (!existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 1));
    const store = new Store(${JSON.stringify(dir)});
    store.close();
  `;
  const children: { child: ReturnType<typeof spawn>; done: Promise<void> }[] = [];
  const start = () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe"],
    });
    const done = new Promise<void>((resolve, reject) => {
      let stderr = "";
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error(stderr)));
    });
    children.push({ child, done });
    return done;
  };
  try {
    const first = start();
    const second = start();
    writeFileSync(gate, "go");
    await Promise.all([first, second]);
    const migrated = new Store(dir);
    try {
      assert.equal((migrated.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 9);
      assert.equal((migrated.db.prepare("SELECT COUNT(*) AS count FROM releases").get() as { count: number }).count, 1000);
    } finally { migrated.close(); }
  } finally {
    for (const { child } of children)
      if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled(children.map(({ done }) => done));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removes timestamps from current proxy databases without losing cached data", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-migration-"));
  const db = new DatabaseSync(join(dir, "db.sqlite"));
  db.exec(`CREATE TABLE mods (
      key TEXT PRIMARY KEY, host TEXT NOT NULL, url TEXT NOT NULL, first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL, downloads INTEGER NOT NULL DEFAULT 0, stars INTEGER, latest TEXT);
    CREATE TABLE releases (
      mod TEXT NOT NULL, tag TEXT NOT NULL, mod_id TEXT NOT NULL, release_id INTEGER NOT NULL,
      asset_id INTEGER NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, manifest TEXT NOT NULL,
      first_seen TEXT NOT NULL, downloads INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (mod, tag, mod_id, sha256), UNIQUE (mod, tag, asset_id));
    INSERT INTO mods VALUES ('github.com/a/b', 'github.com', 'https://github.com/a/b',
      'old', 'old', 4, 7, 'v1.0.0');
    INSERT INTO releases VALUES ('github.com/a/b', 'v1.0.0', 'alpha', 1, 11,
      '${"a".repeat(64)}', 1, '{}', 'old', 3);
    PRAGMA user_version = 1;`);
  db.close();
  try {
    const store = new Store(dir);
    try {
      assert.equal(store.mod("github.com/a/b")?.downloads, 4);
      assert.equal(store.mod("github.com/a/b")?.stars, 7);
      assert.equal(store.release("github.com/a/b", "v1.0.0")[0].downloads, 3);
      for (const table of ["mods", "releases"]) {
        const columns = store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        assert.ok(!columns.some(({ name }) => name === "first_seen" || name === "last_seen"), table);
      }
      assert.equal((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 9);
      assert.equal(store.release("github.com/a/b", "v1.0.0")[0].yanked, null);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Fails instead of hanging the run when a stub is never reached. */
async function within<T>(promise: Promise<T>, what: string, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

test("rate limit tracking stays bounded without evicting active clients", () => {
  let now = 0;
  const limiter = new RateLimiter(1, [], () => now);
  const request = new Request(BASE);
  for (let i = 0; i < 10_000; i++)
    limiter.forRequest(request, `10.0.${Math.floor(i / 256)}.${i % 256}`)();
  assert.throws(() => limiter.forRequest(request, "198.51.100.1")(), /client capacity reached/);
  assert.throws(() => limiter.forRequest(request, "10.0.0.0")(), /1 upstream requests per minute/);
  now = 60_000;
  assert.doesNotThrow(() => limiter.forRequest(request, "198.51.100.1")());
});

test("IPv6 clients share a rate limit per /64", () => {
  const limiter = new RateLimiter(1, [], () => 0);
  const request = new Request(BASE);
  limiter.forRequest(request, "2001:db8:0:1::1")();
  assert.throws(() => limiter.forRequest(request, "2001:db8:0:1::ffff")(), /rate limit exceeded/);
  assert.doesNotThrow(() => limiter.forRequest(request, "2001:db8:0:2::1")());
  assert.doesNotThrow(() => limiter.forRequest(request, "192.0.2.1")());
  assert.throws(() => limiter.forRequest(request, "::ffff:192.0.2.1")(), /rate limit exceeded/);
});

test("a rate-limited caller does not poison another caller's shared lookup", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { requestsPerMinute: 1 } });
  try {
    const request = (path: string, method: string, ip: string) =>
      h.proxy.handle(new Request(`${BASE}${path}`, { method }), ip);
    assert.equal((await request("/repos/github.com/missing/repo/-/releases/v1.0.0", "POST", "198.51.100.1")).status, 404);
    const path = `${REPO}/-/releases/v1.0.0/archive`;
    const [limited, allowed] = await Promise.all([
      request(path, "GET", "198.51.100.1"),
      request(path, "GET", "198.51.100.2"),
    ]);
    assert.equal(limited.status, 429);
    assert.equal(allowed.status, 200);
    await allowed.arrayBuffer();
  } finally { await h.done(); }
});

test("upstream requests are limited to five per IP per minute, without blocking cached reads", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  const call = (path: string, method = "GET", ip = "198.51.100.1") =>
    h.proxy.handle(new Request(`${BASE}${path}`, { method }), ip);
  try {
    for (let i = 0; i < 5; i++) assert.equal((await call(`${REPO}/-/releases/v1.0.0`, "POST")).status, 200);
    const before = h.gh.calls.length;
    const limited = await call(`${REPO}/-/releases/v1.0.0`, "POST");
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.equal(limited.headers.get("cache-control"), "no-store");
    assert.equal(limited.headers.get("access-control-allow-origin"), "*");
    assert.match(limited.headers.get("access-control-expose-headers")!, /retry-after/);
    assert.match((await limited.json() as { error: string }).error, /5 upstream requests per minute per IP; retry in 60 seconds/);
    for (const path of ["/health", "/repos", REPO, attestations(await sha256Hex(zip)),
      `${REPO}/-/releases/v1.0.0/archive`]) {
      const cached = await call(path);
      assert.equal(cached.status, 200, path);
      await cached.arrayBuffer();
    }
    assert.equal((await call(REPO, "OPTIONS")).status, 204);
    assert.equal(h.gh.calls.length, before);
    assert.equal((await call(`${REPO}/-/releases/v1.0.0`, "POST", "198.51.100.2")).status, 200);
    h.tick(1000);
    assert.equal((await call(`${REPO}/-/releases/v1.0.0`, "POST")).headers.get("retry-after"), "59");
    h.tick(59_000);
    assert.equal((await call(`${REPO}/-/releases/v1.0.0`, "POST")).status, 200);
  } finally { await h.done(); }
});

test("blob recovery cannot bypass the upstream request limit", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, {
    config: { requestsPerMinute: 1 },
  });
  const call = (path: string, method = "GET") =>
    h.proxy.handle(new Request(`${BASE}${path}`, { method }), "198.51.100.1");
  try {
    const first = await call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(first.status, 200);
    await first.arrayBuffer();
    rmSync(join(h.dir, "sha256", await sha256Hex(zip)));
    const before = h.gh.calls.length;
    assert.equal((await call(`${REPO}/-/releases/v1.0.0/archive`)).status, 429);
    assert.equal(h.gh.calls.length, before);
    h.tick(301_000);
    assert.equal((await call(`${REPO}/-/releases/v1.0.0`, "POST")).status, 200);
    const beforeRecovery = h.gh.calls.length;
    assert.equal((await call(`${REPO}/-/releases/v1.0.0/archive`)).status, 429);
    assert.equal(h.gh.calls.length, beforeRecovery, "a missing blob still needs the forge");
    h.tick(60_000);
    const recovered = await call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(recovered.status, 200);
    await recovered.arrayBuffer();
    assert.equal((await call(`${REPO}/-/releases/v1.0.0`, "POST")).status, 429);
  } finally { await h.done(); }
});

test("a rate-limited request serves an already cached release", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, {
    config: { requestsPerMinute: 1 },
  });
  const call = (path: string, method = "GET") =>
    h.proxy.handle(new Request(`${BASE}${path}`, { method }), "198.51.100.1");
  try {
    assert.equal((await call(`${REPO}/-/releases/v1.0.0/archive`)).status, 200);
    h.gh.state.down = true;
    assert.equal((await call(`${REPO}/-/releases/v1.0.0/archive`)).status, 200, "forge down serves the cache");
    const before = h.gh.calls.length;
    const limited = await call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(limited.status, 200);
    assert.deepEqual(new Uint8Array(await limited.arrayBuffer()), zip);
    assert.equal(h.gh.calls.length, before);
    assert.equal((await call(`${REPO}/-/releases/v1.0.0`, "POST")).status, 429, "announce still needs the forge");
  } finally { await h.done(); }
});

test("HTTP rate limits trust Cloudflare client IPs only from configured tunnel peers", async () => {
  for (const trust of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "tg-proxy-rate-"));
    const gh = github({});
    const running = await serveProxy({ dir, port: 0, refresh: false, fetch: gh.fetcher, log: () => {}, env: {},
      config: { requestsPerMinute: 1, trustedProxies: trust ? ["127.0.0.1"] : [] } });
    const call = (ip: string) => fetch(`${running.url}${REPO}/-/releases/v1.0.0`, {
      method: "POST", headers: { "cf-connecting-ip": ip, "x-forwarded-for": ip },
    });
    try {
      assert.equal((await call("198.51.100.1")).status, 404);
      assert.equal((await call("198.51.100.2")).status, trust ? 404 : 429);
      const before = gh.calls.length;
      const limited = await call("198.51.100.1");
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get("retry-after")) > 0);
      assert.equal(gh.calls.length, before);
      if (trust) {
        assert.equal((await call("2001:0db8:0:0:0:0:0:1")).status, 404);
        assert.equal((await call("2001:db8::1")).status, 429);
        assert.equal((await call("::ffff:198.51.100.1")).status, 429);
        assert.equal((await call("not-an-ip")).status, 400);
        assert.equal((await call("fe80::1%lo0")).status, 400);
        assert.equal((await call("198.51.100.3, 198.51.100.4")).status, 400);
      }
    } finally { await running.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test("non-mod repositories cannot be announced or downloaded", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    h.gh.state.topics = ["tinkerglass-mod-example"];
    for (const [path, method] of [
      [`${REPO}/-/releases/v1.0.0`, "POST"],
      [`${REPO}/-/releases/v1.0.0/archive`, "GET"],
      [`${REPO}/-/releases/v1.0.0/archive`, "HEAD"],
    ]) {
      const response = await h.call(path, { method });
      assert.equal(response.status, 422);
      if (method === "HEAD") assert.equal(response.body, null);
      else assert.match((await response.json() as { error: string }).error,
        /https:\/\/github.com\/owner\/any-name is not a tinkerglass mod repository: add the "tinkerglass-mod" topic/);
    }
    assert.ok(h.gh.calls.every(({ url }) => url === "https://api.github.com/repos/owner/any-name"));
    assert.equal((await h.call(REPO)).status, 404);
    assert.deepEqual(await (await h.call("/repos")).json(), { repos: [] });
    const store = new Store(h.dir);
    try { assert.equal(await store.openBlob(await sha256Hex(zip)), undefined); }
    finally { store.close(); }
    h.gh.state.topics = ["other-topic", "tinkerglass-mod"];
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
  } finally { await h.done(); }
});

test("removing the mod topic prevents refreshes and blob recovery", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    h.gh.state.topics = [];
    h.gh.calls.length = 0;
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 422);
    rmSync(join(h.dir, "sha256", await sha256Hex(zip)));
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 422);
    assert.ok(h.gh.calls.every(({ url }) => url === "https://api.github.com/repos/owner/any-name"));
  } finally { await h.done(); }
});

test("blob repair flights remain scoped to their upstream repository", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const releases = {
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "other/repo": [{ tag: "v1.0.0", id: 2, assetId: 12, zip }],
  };
  const gh = github(releases);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let revokeOwner = false;
  let delayed = false;
  const h = await harness(releases, { fetch: async (input, init) => {
    const url = String(input);
    if (revokeOwner && url === "https://api.github.com/repos/owner/any-name") {
      if (!delayed) { delayed = true; entered(); await gate; }
      return Response.json({ stargazers_count: 7, topics: [] });
    }
    if (revokeOwner && url === "https://api.github.com/repos/other/repo")
      return Response.json({ stargazers_count: 7, topics: ["tinkerglass-mod"] });
    return gh.fetcher(input, init);
  } });
  const ownerArchive = `${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`;
  const otherArchive = `/repos/github.com/other/repo/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call("/repos/github.com/other/repo/-/releases/v1.0.0", { method: "POST" })).status, 200);
    rmSync(join(h.dir, "sha256", digest));
    revokeOwner = true;
    const ownerRequest = h.call(ownerArchive);
    await within(started, "the owner repair started");
    const otherRequest = h.call(otherArchive);
    const otherResponse = await within(otherRequest, "the other repository's repair");
    assert.equal(otherResponse.status, 200);
    assert.deepEqual(new Uint8Array(await otherResponse.arrayBuffer()), zip);
    release();
    assert.equal((await ownerRequest).status, 422);
  } finally { release(); await h.done(); }
});

test("concurrent tagged requests cache the same release", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    const responses = await Promise.all([
      h.call(`${REPO}/-/releases/v1.0.0/archive`),
      h.call(`${REPO}/-/releases/v1.0.0/archive`),
    ]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    const listing = await (await h.call(REPO)).json() as { releases: unknown[] };
    assert.equal(listing.releases.length, 1);
  } finally { await h.done(); }
});

test("a release recreated with identical archives keeps serving and takes the new ids", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const releases: Record<string, Release[]> = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
  const h = await harness(releases);
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    Object.assign(releases["owner/any-name"][0], { id: 5, assetId: 55 });
    const announced = await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    assert.equal(announced.status, 200);
    const view = await announced.json() as { releases: { releaseId: number; mods: { alpha: { assetId: number }[] } }[] };
    assert.equal(view.releases[0].releaseId, 5);
    assert.equal(view.releases[0].mods.alpha[0].assetId, 55);
    const got = await h.call(`${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("x-mod-release-id"), "5");
    assert.equal(got.headers.get("x-mod-asset-id"), "55");
    await got.arrayBuffer();
    releases["owner/any-name"][0].zip = zip.slice();
    releases["owner/any-name"][0].zip[0] ^= 1;
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 502);
  } finally { await h.done(); }
});

test("a recreated release without an upstream digest is rejected", async () => {
  const zip = await archive("1.0.0");
  const releases: Record<string, Release[]> = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip, digest: false }] };
  const h = await harness(releases);
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    Object.assign(releases["owner/any-name"][0], { id: 5, assetId: 55 });
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 502);
  } finally { await h.done(); }
});

test("a tagged GET and an announcement share one lookup", async () => {
  const first = await archive("1.0.0");
  const second = await archive("2.0.0");
  const releases: Record<string, Release[]> = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip: first }] };
  const gh = github(releases);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let gated = false;
  const h = await harness(releases, { fetch: async (input, init) => {
    const response = await gh.fetcher(input, init);
    if (String(input).endsWith("/releases/tags/v1.0.0") && !gated) { gated = true; entered(); await gate; }
    return response;
  } });
  try {
    const download = h.call(`${REPO}/-/releases/v1.0.0/archive`);
    await within(started, "the tagged lookup started");
    releases["owner/any-name"].push({ tag: "v2.0.0", id: 2, assetId: 12, zip: second });
    const announce = h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const [got, announced] = await Promise.all([download, announce]);
    assert.equal(got.status, 200);
    await got.arrayBuffer();
    const view = await announced.json() as { releases: { tag: string }[] };
    assert.equal(view.releases[0].tag, "v1.0.0");
    assert.equal(gh.calls.filter(({ url }) => url.endsWith("/releases/tags/v1.0.0")).length, 1);
    assert.equal(gh.calls.filter(({ url }) => url.includes("/attestations/")).length, 1);
  } finally { release(); await h.done(); }
});

test("failed stage writes remove only files created by the stage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-stage-"));
  const store = new Store(dir);
  const digest = "a".repeat(64);
  try {
    const write = t.mock.method(fs, "writeFileSync", () => { throw new Error("write failed"); });
    syncBuiltinESMExports();
    assert.throws(() => store.stageBlob(digest, new Uint8Array([1])), /write failed/);
    write.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(fs.readdirSync(join(dir, "sha256")), []);

    const open = t.mock.method(fs, "openSync", () => { throw new Error("open failed"); });
    const remove = t.mock.method(fs, "rmSync");
    syncBuiltinESMExports();
    assert.throws(() => store.stageBlob(digest, new Uint8Array([1])), /open failed/);
    assert.equal(remove.mock.callCount(), 0);
    open.mock.restore();
    remove.mock.restore();
    syncBuiltinESMExports();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed release insertion does not leave an empty catalog entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-transaction-"));
  const store = new Store(dir);
  try {
    store.db.exec("CREATE TRIGGER reject_release BEFORE INSERT ON releases BEGIN SELECT RAISE(FAIL, 'test failure'); END");
    assert.throws(() => store.addModRelease({ key: "github.com/a/b", host: "github.com", url: "https://github.com/a/b" }, [{
      mod: "github.com/a/b", tag: "v1.0.0", mod_id: "alpha", release_id: 1, asset_id: 1, sha256: "a".repeat(64),
      size: 1, manifest: "{}",
    }]), /test failure/);
    assert.equal(store.mod("github.com/a/b"), undefined);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("failed archive publication rolls back rows and only removes unreferenced blobs", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-publication-"));
  const store = new Store(dir);
  const mod = { key: "github.com/a/b", host: "github.com", url: "https://github.com/a/b" };
  const first = new Uint8Array([1]);
  const firstDigest = "a".repeat(64);
  const secondDigest = "b".repeat(64);
  const row = (digest: string, assetId: number) => ({
    mod: mod.key, tag: "v1.0.0", mod_id: "alpha", release_id: 1, asset_id: assetId,
    sha256: digest, size: 1, manifest: "{}",
  });
  try {
    const staged = store.stageBlob(firstDigest, first);
    assert.throws(() => store.addModRelease(mod, [row(firstDigest, 1), row(secondDigest, 2)], [
      { digest: firstDigest, path: staged }, { digest: secondDigest, path: join(dir, "missing") },
    ]));
    assert.equal(store.release(mod.key, "v1.0.0").length, 0);
    assert.equal(existsSync(join(dir, "sha256", firstDigest)), false);
    assert.equal(existsSync(join(dir, "sha256", secondDigest)), false);
    store.writeBlob(firstDigest, first);
    const stagedAgain = store.stageBlob(firstDigest, first);
    store.db.exec("CREATE TRIGGER reject_release BEFORE INSERT ON releases BEGIN SELECT RAISE(FAIL, 'test failure'); END");
    assert.throws(() => store.addModRelease(mod, [row(firstDigest, 1)], [{ digest: firstDigest, path: stagedAgain }]));
    assert.deepEqual(new Uint8Array(readFileSync(join(dir, "sha256", firstDigest))), first);
    store.discardStagedBlob(stagedAgain);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("cached versions remain independently downloadable after restart and upstream failure", async () => {
  const first = await archive("1.0.0");
  const second = await archive("2.0.0");
  const h = await harness({ "owner/any-name": [
    { tag: "v1.0.0", id: 1, assetId: 11, zip: first },
    { tag: "v2.0.0", id: 2, assetId: 12, zip: second },
  ] });
  let reopened: ReturnType<typeof createProxy> | undefined;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v2.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    const listing = await (await h.call(REPO)).json() as { releases: { tag: string }[] };
    assert.equal(Object.hasOwn(listing, "latest"), false);
    assert.deepEqual(listing.releases.map((release) => release.tag), ["v2.0.0", "v1.0.0"]);
    await h.proxy.close();
    h.gh.state.down = true;
    reopened = h.open();
    for (const [tag, expected] of [["v1.0.0", first], ["v2.0.0", second]] as const) {
      const response = await reopened.handle(new Request(`${BASE}${REPO}/-/releases/${tag}/archive`));
      assert.equal(response.status, 200);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), expected);
    }
  } finally { await reopened?.close(); await h.done(); }
});

test("refuses a release whose repository moved", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [
    { tag: "v1.0.0", id: 1, assetId: 11, zip, apiPath: "other/any-name" },
  ] });
  try {
    const response = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(response.status, 422);
    assert.match((await response.json() as { error: string }).error, /repository moved/);
    assert.deepEqual((await (await h.call("/repos")).json() as { repos: unknown[] }).repos, []);
  } finally { await h.done(); }
});

test("serves, counts downloads, handles ETag, HEAD and cache headers", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    assert.equal((await h.call("/repos/github.com/unknown/repo")).status, 404);
    const latest = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(latest.status, 200);
    const cacheControl = "public, max-age=0, s-maxage=300, must-revalidate";
    assert.equal(latest.headers.get("cache-control"), cacheControl);
    assert.equal(proxyOpenApi.components.headers.ArchiveCacheControl.schema.const, cacheControl);
    assert.equal(latest.headers.get("x-mod-tag"), "v1.0.0");
    assert.equal(latest.headers.get("x-mod-release-id"), "1");
    assert.equal(latest.headers.get("x-mod-asset-id"), "11");
    const sha = await sha256Hex(zip);
    assert.equal(latest.headers.get("etag"), `"sha256-${sha}"`);
    assert.equal(latest.headers.get("access-control-allow-origin"), "*");
    assert.match(latest.headers.get("access-control-expose-headers")!, /x-mod-release-id, x-mod-asset-id/);
    assert.deepEqual(new Uint8Array(await latest.arrayBuffer()), zip);
    const tagged = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(tagged.headers.get("cache-control"), cacheControl);
    await tagged.arrayBuffer();
    const notModified = await h.call(`${REPO}/-/releases/v1.0.0/archive`, { headers: { "if-none-match": `"sha256-${sha}"` } });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get("cache-control"), cacheControl);
    assert.equal(notModified.headers.get("etag"), `"sha256-${sha}"`);
    const head = await h.call(`${REPO}/-/releases/v1.0.0/archive`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("cache-control"), cacheControl);
    assert.equal(head.headers.get("x-mod-sha256"), sha);
    assert.equal(head.headers.get("x-mod-release-id"), "1");
    assert.equal(head.headers.get("x-mod-asset-id"), "11");
    const mod = await (await h.call(REPO)).json() as { releases: { mods: { alpha: { manifest: { id: string } }[] } }[] };
    assert.ok(!Object.hasOwn(mod, "downloads"));
    assert.ok(!Object.hasOwn(mod, "stars"));
    assert.deepEqual(await (await h.call(`${REPO}/-/releases/v1.0.0/mods/alpha/downloads`)).json(), { downloads: 2 });
    assert.ok(!Object.hasOwn(mod.releases[0].mods.alpha[0], "downloads"));
    const listing = await (await h.call("/repos")).json() as { repos: { releases: { mods: { alpha: object[] } }[] }[] };
    assert.ok(!Object.hasOwn(listing.repos[0], "downloads"));
    assert.ok(!Object.hasOwn(listing.repos[0], "stars"));
    assert.ok(!Object.hasOwn(listing.repos[0].releases[0].mods.alpha[0], "downloads"));
    assert.equal(mod.releases[0].mods.alpha[0].manifest.id, "alpha");
    assert.equal((await h.call("/health")).status, 200);
    assert.equal((await h.call("/repos/", { method: "DELETE" })).status, 405);
    const preflight = await h.call("/repos", { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("cache-control"), "no-store");
    assert.equal(preflight.headers.get("cache-control"), proxyOpenApi.components.responses.Preflight.headers["Cache-Control"].schema.const);
    assert.match(preflight.headers.get("access-control-allow-headers")!, /\bif-none-match\b/);
    assert.equal((await h.call(`${REPO}/-/releases/1.0.0-rc.1/archive`)).status, 400);
    assert.equal((await h.call("/repos/github.com/a%2Fb/c/-/releases/v1.0.0/archive")).status, 400);
    assert.equal((await h.call("/repos/github.com/a/b/c")).status, 400);
    assert.equal((await h.call("/repos/example.org/a/b")).status, 404);
  } finally { await h.done(); }
});

test("metadata reads and archives use shared-cache policies; errors and writes do not", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  let running: Awaited<ReturnType<typeof serveProxy>> | undefined;
  try {
    const release = `${REPO}/-/releases/v1.0.0`;
    const archivePath = `${release}/mods/alpha/variants/${digest}/archive`;
    const announcement = await h.call(release, { method: "POST" });
    assert.equal(announcement.status, 200);
    assert.equal(announcement.headers.get("cache-control"), "no-store");
    for (const path of [
      "/repos", REPO, `${REPO}/-/stars`, `${REPO}/-/mods/alpha/downloads`,
      `${REPO}/-/releases`, `${release}/mods`, `${release}/mods/alpha/downloads`,
      `${release}/mods/alpha/variants`, attestations(digest), `${attestations(digest)}?after=`,
    ]) {
      const response = await h.call(path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("cache-control"), METADATA_CACHE_CONTROL, path);
    }
    assert.equal((await h.call("/health")).headers.get("cache-control"), "no-store");
    const upload = await h.call(attestations(digest), {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(bundle(digest)),
    });
    assert.equal(upload.status, 200);
    assert.equal(upload.headers.get("cache-control"), "no-store");
    const missing = await h.call(archivePath.replace(digest, "a".repeat(64)));
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("cache-control"), "no-store");
    assert.equal((await h.call(yankRoute(digest), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 200);
    const gone = await h.call(archivePath);
    assert.equal(gone.status, 410);
    assert.equal(gone.headers.get("cache-control"), "no-store");
    assert.equal((await h.call(yankRoute(digest), {
      method: "DELETE", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 204);

    running = await serveProxy({ dir: h.dir, port: 0, refresh: false, env: {}, log: () => {} });
    const url = `${running.url}${archivePath}`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, max-age=0, s-maxage=300, must-revalidate");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), zip);
    const revalidated = await fetch(url, { headers: { "if-none-match": `"sha256-${digest}"` } });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.get("cache-control"), response.headers.get("cache-control"));
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.headers.get("cache-control"), response.headers.get("cache-control"));
    assert.equal(head.headers.get("etag"), response.headers.get("etag"));
  } finally { await running?.close(); await h.done(); }
});

test("rejects non-mods and pins release identity", async () => {
  const zip = await archive("1.0.0");
  const releases: Record<string, Release[]> = {
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "owner/bad": [{ tag: "v1.0.0", id: 2, assetId: 12, zip: new Uint8Array([1, 2, 3]) }],
    "owner/pre": [{ tag: "v1.0.0", id: 3, assetId: 13, zip, prerelease: true }],
    "owner/two": [{ tag: "v1.0.0", id: 4, assetId: 14, zip, assets: 2 }],
    "owner/rel": [{ tag: "v1.0.0", id: 5, assetId: 15, zip }],
  };
  const h = await harness(releases);
  try {
    for (const name of ["bad", "pre", "two"])
      assert.equal((await h.call(`/repos/github.com/owner/${name}/-/releases/v1.0.0/archive`)).status, 422, name);
    assert.equal((await h.call("/repos")).status, 200);
    assert.deepEqual(((await (await h.call("/repos")).json()) as { repos: unknown[] }).repos, []);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 200);
    releases["owner/any-name"][0] = { tag: "v1.0.0", id: 1, assetId: 99, zip: await archive("1.0.0", "other") };
    const announced = await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    assert.equal(announced.status, 502);
  } finally { await h.done(); }
});

test("corrupt blob is re-downloaded; forge down serves cache; size limits", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    const sha = await sha256Hex(zip);
    writeFileSync(join(h.dir, "sha256", sha), "garbage");
    const again = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.deepEqual(new Uint8Array(await again.arrayBuffer()), zip);
    assert.deepEqual(new Uint8Array(readFileSync(join(h.dir, "sha256", sha))), zip);
    h.gh.state.down = true;
    h.tick(301_000);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 200);
    const small = h.open({ config: { maxArchiveBytes: 10 } });
    assert.equal((await small.handle(new Request(`${BASE}${REPO}/-/releases/v1.0.0/archive`))).status, 413);
    await small.close();
  } finally { await h.done(); }
});

test("a release without an upstream digest is served from cache when its check download fails", async () => {
  const zip = await archive("1.0.0");
  const releases: Record<string, Release[]> = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip, digest: false }] };
  const gh = github(releases);
  let assetsDown = false;
  let failedAssetDownloads = 0;
  const h = await harness(releases, { fetch: (input, init) => {
    if (assetsDown && String(input).startsWith("https://objects.githubusercontent.com/")) {
      failedAssetDownloads++;
      return Promise.resolve(new Response("down", { status: 503 }));
    }
    return gh.fetcher(input, init);
  } });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 200);
    assetsDown = true;
    h.tick(301_000);
    const cached = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(cached.status, 200);
    assert.deepEqual(new Uint8Array(await cached.arrayBuffer()), zip);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal(failedAssetDownloads, 1, "the announcement check download returned 503");
    assetsDown = false;
    const changed = await archive("1.0.0", "bravo");
    assert.equal(changed.length, zip.length);
    releases["owner/any-name"][0].zip = changed;
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 502, "a real mismatch is still refused");
  } finally { await h.done(); }
});

test("blob checks are reused until file metadata changes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-"));
  const store = new Store(dir);
  const bytes = new Uint8Array(256 * 1024).fill(42);
  const digest = await sha256Hex(bytes);
  const path = join(dir, "sha256", digest);
  store.writeBlob(digest, bytes);
  const sample = await open(path, "r");
  const reads = t.mock.method(Object.getPrototypeOf(sample), "createReadStream");
  await sample.close();
  try {
    const first = await store.openBlob(digest);
    assert.ok(first);
    await first.close();
    assert.equal(reads.mock.callCount(), 1);
    const cached = await store.openBlob(digest);
    assert.ok(cached);
    await cached.close();
    assert.equal(reads.mock.callCount(), 1, "unchanged blob is not re-read for hashing");
    const before = statSync(path);
    writeFileSync(path, new Uint8Array(bytes.length).fill(43));
    utimesSync(path, before.atime, before.mtime);
    assert.equal(await store.openBlob(digest), undefined, "ctime detects same-size corruption with restored mtime");
    assert.equal(reads.mock.callCount(), 2);
    store.writeBlob(digest, bytes);
    const repaired = await store.openBlob(digest);
    assert.ok(repaired);
    await repaired.close();
    rmSync(path);
    assert.equal(await store.openBlob(digest), undefined);
    await assert.rejects(store.openBlob("invalid"), /invalid digest/);
  } finally { reads.mock.restore(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("tagged requests are single-flight; yank; prefix", async () => {
  const zip = await archive("1.0.0");
  const sha256 = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, {
    prefix: "/api", config: { adminPublicKey: ADMIN_PUBLIC_KEY },
  });
  try {
    assert.equal((await h.call("/repos")).status, 404);
    assert.equal((await h.call("/api/repos/github.com/owner/any-name/-/releases/v1.0.0", { method: "POST" })).status, 200);
    assert.equal((await h.call(`/api${yankRoute(sha256)}`, {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` }, body: JSON.stringify({ reason: "bad" }),
    })).status, 200);
    const res = await h.call("/api/repos/github.com/owner/any-name/-/releases/v1.0.0/archive");
    assert.equal(res.status, 410);
    const listed = await (await h.call("/api/repos/github.com/owner/any-name")).json() as { releases: { mods: { alpha: { yanked?: string }[] } }[] };
    assert.equal(listed.releases[0].mods.alpha[0].yanked, "bad");
  } finally { await h.done(); }
  const empty = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, {
    config: { adminPublicKey: ADMIN_PUBLIC_KEY },
  });
  try {
    assert.equal((await empty.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await empty.call(yankRoute(sha256), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` }, body: JSON.stringify({ reason: "" }),
    })).status, 200);
    assert.equal((await empty.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 410);
    assert.equal((await empty.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 410);
    const listed = await (await empty.call(REPO)).json() as { releases: { mods: { alpha: { yanked?: string }[] } }[] };
    assert.equal(listed.releases[0].mods.alpha[0].yanked, "yanked");
  } finally { await empty.done(); }
  const h2 = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    const before = h2.gh.calls.length;
    const batch = await Promise.all([1, 2, 3].map(() => h2.call(`${REPO}/-/releases/v1.0.0/archive`)));
    assert.deepEqual(batch.map((response) => response.status), [200, 200, 200]);
    assert.equal(h2.gh.calls.filter((call) => call.url.endsWith("/releases/tags/v1.0.0")).length, 1);
    assert.equal(h2.gh.calls.filter((call) => call.url.includes("/releases/assets/")).length, 1);
    const first = h2.gh.calls.length - before;
    await h2.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(h2.gh.calls.length - before, first, "reused");
    h2.tick(301_000);
    await h2.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(h2.gh.calls.length - before, first);
  } finally { await h2.done(); }
});

test("archive yanks reject exact variants before fetching but allow announcements", async () => {
  const first = await archive("1.0.0");
  const second = await archive("2.0.0");
  const h = await harness({ "owner/any-name": [
    { tag: "v1.0.0", id: 1, assetId: 11, zip: first },
    { tag: "v2.0.0", id: 2, assetId: 12, zip: second },
  ] }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const secondDigest = await sha256Hex(second);
  try {
    assert.equal((await h.call(REPO)).status, 404);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(`${REPO}/-/releases/v2.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(yankRoute(secondDigest, "v2.0.0"), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` }, body: JSON.stringify({ reason: "bad" }),
    })).status, 200);
    const reject = async (tag: string) => {
      const before = h.gh.calls.length;
      const response = await h.call(`${REPO}/-/releases/${tag}/archive`);
      assert.equal(response.status, 410);
      assert.match((await response.json() as { error: string }).error, /yanked: bad/);
      assert.equal(h.gh.calls.length, before);
    };
    await reject("v2.0.0");
    assert.equal((await h.call(`${REPO}/-/releases/v2.0.0`, { method: "POST" })).status, 200);
    await reject("v2.0.0");
  } finally { await h.done(); }
});

test("static yank configuration is rejected", () => {
  assert.throws(() => parseConfig({ yanked: [] }), /unknown config key yanked/);
});

test("yank API is scoped, per variant and persistent", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const otherRepo = "/repos/github.com/other/repo";
  const h = await harness({
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "other/repo": [{ tag: "v1.0.0", id: 2, assetId: 12, zip }],
  }, { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  let reopened: ReturnType<typeof createProxy> | undefined;
  let disabled: ReturnType<typeof createProxy> | undefined;
  const invoke = (proxy: ReturnType<typeof createProxy>, path: string, init?: RequestInit) =>
    proxy.handle(new Request(`${BASE}${path}`, init));
  const view = async (proxy: ReturnType<typeof createProxy>, repo: string) =>
    await (await invoke(proxy, repo)).json() as {
      releases: { mods: { alpha: { yanked?: string }[] } }[];
    };
  try {
    for (const repo of [REPO, otherRepo])
      assert.equal((await h.call(`${repo}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    const path = yankRoute(digest);
    assert.equal((await h.call(path, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: JSON.stringify({ reason: "unsafe" }),
    })).status, 401);
    assert.equal((await h.call(path, {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` }, body: JSON.stringify({ reason: 7 }),
    })).status, 400);
    assert.deepEqual(await (await h.call(path, {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` }, body: JSON.stringify({ reason: "unsafe" }),
    })).json(), { sha256: digest, yanked: "unsafe" });
    assert.equal((await view(h.proxy, REPO)).releases[0].mods.alpha[0].yanked, "unsafe");
    assert.equal((await view(h.proxy, otherRepo)).releases[0].mods.alpha[0].yanked, undefined);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 410);
    assert.equal((await h.call(`${otherRepo}/-/releases/v1.0.0/archive`)).status, 200);

    await h.proxy.close();
    reopened = h.open();
    assert.equal((await view(reopened, REPO)).releases[0].mods.alpha[0].yanked, "unsafe");
    assert.equal((await invoke(reopened, path, {
      method: "DELETE", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 204);
    assert.equal((await view(reopened, REPO)).releases[0].mods.alpha[0].yanked, undefined);
    assert.equal((await invoke(reopened, path, {
      method: "DELETE", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 404);
    assert.equal((await invoke(reopened, yankRoute(digest, "v1.0.0", otherRepo), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 200);
    assert.equal((await view(reopened, otherRepo)).releases[0].mods.alpha[0].yanked, "yanked");
    assert.equal((await invoke(reopened, yankRoute(digest, "v1.0.0", "/repos/github.com/missing/repo"), {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 404);

    disabled = h.open({ config: {} });
    assert.equal((await invoke(disabled, path, {
      method: "POST", headers: { authorization: `Bearer ${YANK_TOKEN}` },
    })).status, 404);
  } finally {
    await disabled?.close();
    await reopened?.close();
    await h.done();
  }
});

test("anyone can upload a bundle that verifies; unverifiable ones need an admin token", async () => {
  const zip = await archive("1.0.0");
  const sha = await sha256Hex(zip);
  const checked: string[] = [];
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, {
    config: { adminPublicKey: ADMIN_PUBLIC_KEY },
    verifyUpload: async (value, digest) => {
      checked.push(digest);
      return JSON.stringify(Buffer.from((value as { dsseEnvelope: { payload: string } }).dsseEnvelope.payload, "base64").toString()).includes("forged") ? { verified: false, error: "bad signature" } : { verified: true };
    },
  });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 200);
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      h.call(attestations(sha), { method: "POST", headers, body: JSON.stringify(body) });
    const ok = await post(bundle(sha, "personal"));
    assert.equal(ok.status, 200, "no token needed");
    assert.equal(((await ok.json()) as { bundles: unknown[] }).bundles.length, 1);
    assert.deepEqual(checked, [sha], "the bundle was verified for this digest");
    const forged = await post(bundle(sha, "forged"));
    assert.equal(forged.status, 422);
    assert.match(((await forged.json()) as { error: string }).error, /does not verify: bad signature/);
    assert.equal((await post(Array.from({ length: 9 }, (_, i) => bundle(sha, `n${i}`)))).status, 413, "a cap without a token");
    assert.equal((await post(bundle(sha, "x"), { authorization: "Bearer nope" })).status, 401, "a token that is sent must be valid");
    // a valid token is not asked to verify
    checked.length = 0;
    assert.equal((await post(bundle(sha, "forged-but-admin"), { authorization: `Bearer ${ADMIN_TOKEN}` })).status, 200);
    assert.deepEqual(checked, []);
    // cumulative anonymous cap per digest (32) still allows admin uploads past the limit
    for (let batch = 0; batch < 3; batch++) {
      assert.equal((await post(Array.from({ length: 8 }, (_, i) => bundle(sha, `cap-${batch}-${i}`)))).status, 200);
    }
    assert.equal((await post(Array.from({ length: 6 }, (_, i) => bundle(sha, `cap-last-${i}`)))).status, 200);
    assert.equal((await post(bundle(sha, "over-cap"))).status, 413);
    assert.equal((await post(bundle(sha, "admin-over-cap"), { authorization: `Bearer ${ADMIN_TOKEN}` })).status, 200);
    assert.equal((await h.call(attestations(sha), { method: "DELETE" })).status, 401, "deleting still needs the token");
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("attestations published by the maintainers' GitHub accounts are stored with the archive", async () => {
  const zip = await archive("1.0.0");
  const sha = await sha256Hex(zip);
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
  const gh = github(releases);
  gh.state.attestations = [bundle(sha, "repository")];
  const asked: string[] = [];
  const h = await harness(releases, { maintainers: ["zuim", "stv0g"], fetch: async (input, init) => {
    const url = String(input);
    const user = /^https:\/\/api\.github\.com\/users\/([^/]+)\/attestations\/sha256:([0-9a-f]+)/.exec(url);
    if (!user) return gh.fetcher(input, init);
    asked.push(`${user[1]} ${user[2] === sha}`);
    return user[1] === "zuim" ? Response.json({ attestations: [{ bundle: bundle(sha, "maintainer") }] })
      : new Response("{}", { status: 404 });
  } });
  try {
    await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    const set = await (await h.call(attestations(sha))).json() as { bundles: unknown[]; github: { error?: string } };
    assert.equal(set.bundles.length, 2, "the repository's and zuim's; stv0g has none");
    assert.equal(set.github.error, undefined);
    assert.deepEqual(asked, [`zuim true`, `stv0g true`]);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("discord webhook: new mod, new version and newly trusted mods are announced", async () => {
  const hook = "https://discord.com/api/webhooks/123/secret-token";
  const v1 = await archive("1.0.0");
  const v2 = await archive("1.1.0");
  const sha1 = await sha256Hex(v1);
  const posts: { url: string; body: { embeds: { title: string; fields: { name: string; value: string }[] }[] } }[] = [];
  const releases = { "owner/any-name": [
    { tag: "v1.1.0", id: 2, assetId: 12, zip: v2 }, { tag: "v1.0.0", id: 1, assetId: 11, zip: v1 }] };
  const base = github(releases);
  const h = await harness(releases, {
    config: { discordWebhookUrl: hook }, maintainers: ["zuim"],
    fetch: async (input, init) => {
      if (String(input) !== hook) return base.fetcher(input, init);
      posts.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    },
    verifyUpload: async () => ({ verified: true,
      identity: { issuer: "https://token.actions.githubusercontent.com", repository: "https://github.com/zuim/vouch" } }),
  });
  const titles = () => posts.map((p) => p.body.embeds[0].title);
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    await h.proxy.close();
    assert.deepEqual(titles(), ["🆕 New mod alpha"]);
    assert.equal(posts[0].url, hook);
    assert.deepEqual(posts[0].body.embeds[0].fields.find((f) => f.name === "Trust")?.value, "no verified attestation");
    assert.ok(!h.logs.some((l) => l.includes("secret-token")));

    posts.length = 0;
    const again = h.open();
    assert.equal((await again.handle(new Request(`${BASE}${REPO}/-/releases/v1.0.0`, { method: "POST" }))).status, 200);
    assert.equal((await again.handle(new Request(`${BASE}${REPO}/-/releases/v1.1.0`, { method: "POST" }))).status, 200);
    assert.equal((await again.handle(new Request(`${BASE}${REPO}/-/releases/v1.1.0`, { method: "POST" }))).status, 200);
    await again.close();
    assert.deepEqual(titles(), ["📦 alpha v1.1.0"], "a known release again and a repeated version stay quiet");

    posts.length = 0;
    const last = h.open();
    const up = (body: unknown) => last.handle(new Request(`${BASE}${attestations(sha1)}`, { method: "POST", body: JSON.stringify(body) }));
    assert.equal((await up(bundle(sha1, "a"))).status, 200);
    assert.equal((await up(bundle(sha1, "b"))).status, 200);
    await last.close();
    assert.deepEqual(titles(), ["🛡️ alpha v1.0.0 is now trusted"], "only the change from untrusted");
    assert.equal(posts[0].body.embeds[0].fields.find((f) => f.name === "Trust")?.value, "Trusted by maintainers");
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("discord webhook: a failing webhook does not fail the request; config is validated", async () => {
  const zip = await archive("1.0.0");
  const hook = "https://discord.com/api/webhooks/123/token";
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
  const base = github(releases);
  const h = await harness(releases, {
    config: { discordWebhookUrl: hook },
    fetch: async (input, init) => String(input) === hook ? new Response("no", { status: 500 }) : base.fetcher(input, init),
  });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    await h.proxy.close();
    assert.ok(h.logs.some((l) => /discord new-mod .*HTTP 500/.test(l)));
    assert.ok(!h.logs.some((l) => l.includes("/token")));
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
  for (const url of ["http://discord.com/api/webhooks/1/x", "https://example.com/api/webhooks/1/x", 5])
    assert.throws(() => parseConfig({ discordWebhookUrl: url }), /discordWebhookUrl/);
  assert.equal(parseConfig({}, { TG_PROXY_DISCORD_WEBHOOK_URL: hook }).discordWebhookUrl, hook);
  assert.equal(parseConfig({}).discordWebhookUrl, undefined);
});

test("discord webhook: concurrent uploads announce a trust change once and keep the quota", async () => {
  const hook = "https://discord.com/api/webhooks/123/token";
  const zip = await archive("1.0.0");
  const sha = await sha256Hex(zip);
  const posts: string[] = [];
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
  const base = github(releases);
  const h = await harness(releases, {
    config: { discordWebhookUrl: hook }, maintainers: ["zuim"],
    fetch: async (input, init) => {
      if (String(input) !== hook) return base.fetcher(input, init);
      posts.push(JSON.parse(String(init?.body)).embeds[0].title);
      return new Response(null, { status: 204 });
    },
    verifyUpload: async () => { await new Promise((resolve) => setTimeout(resolve, 1)); return { verified: true,
      identity: { issuer: "https://token.actions.githubusercontent.com", repository: "https://github.com/zuim/vouch" } }; },
  });
  try {
    await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    posts.length = 0;
    const up = (name: string) => h.call(attestations(sha), { method: "POST", body: JSON.stringify(bundle(sha, name)) });
    const statuses = (await Promise.all(Array.from({ length: 40 }, (_, i) => up(`c${i}`)))).map((r) => r.status);
    await h.proxy.close();
    assert.equal(posts.length, 1, "one trust change, one post");
    assert.equal(statuses.filter((s) => s === 200).length, 32, "the cap holds under concurrency");
    assert.ok(statuses.every((s) => s === 200 || s === 413));
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("discord webhook: a new release's attestation also announces other owners of the same archive", async () => {
  const hook = "https://discord.com/api/webhooks/123/token";
  const zip = await archive("1.0.0");
  const sha = await sha256Hex(zip);
  const posts: string[] = [];
  const releases = { "owner/a": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }], "owner/b": [{ tag: "v1.0.0", id: 2, assetId: 12, zip }] };
  const base = github(releases);
  const h = await harness(releases, {
    config: { discordWebhookUrl: hook }, maintainers: ["zuim"],
    fetch: async (input, init) => {
      const url = String(input);
      if (url === hook) { posts.push(JSON.parse(String(init?.body)).embeds[0].fields.map((f: { value: string }) => f.value).join("|")); return new Response(null, { status: 204 }); }
      if (/\/owner\/b\/attestations\//.test(url)) return Response.json({ attestations: [{ bundle: bundle(sha, "b") }] });
      return base.fetcher(input, init);
    },
    verifyUpload: async () => ({ verified: true, identity: { issuer: "https://token.actions.githubusercontent.com",
      repository: "https://github.com/zuim/vouch" } }),
  });
  try {
    await h.call("/repos/github.com/owner/a/-/releases/v1.0.0", { method: "POST" });
    await h.call("/repos/github.com/owner/b/-/releases/v1.0.0", { method: "POST" });
    await h.proxy.close();
    assert.equal(posts.filter((p) => p.startsWith("owner/a")).length, 2, "a: its release, then its trust");
    assert.equal(posts.filter((p) => p.startsWith("owner/b")).length, 1, "b: only its release, with its trust");
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("discord webhook: private repositories are not announced; the backlog is bounded", async () => {
  const hook = "https://discord.com/api/webhooks/123/token";
  const zip = await archive("1.0.0");
  const posts: string[] = [];
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
  const base = github(releases);
  let repoCalls = 0;
  const h = await harness(releases, {
    config: { discordWebhookUrl: hook },
    fetch: async (input, init) => {
      const url = String(input);
      if (url === hook) { posts.push(JSON.parse(String(init?.body)).embeds[0].title); return new Response(null, { status: 204 }); }
      // the release lookup (first request) works with the proxy's token; only an anonymous visitor is turned away
      if (url === "https://api.github.com/repos/owner/any-name" && ++repoCalls > 1) return new Response("{}", { status: 404 });
      return base.fetcher(input, init);
    },
  });
  try {
    await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    await h.proxy.close();
    assert.deepEqual(posts, []);
    assert.ok(h.logs.some((l) => /not announcing .* not known to be public/.test(l)));
  } finally { rmSync(h.dir, { recursive: true, force: true }); }

  const sent: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const logs: string[] = [];
  let clock = 0;
  const notifier = discordNotifier({
    url: hook, now: () => clock, log: (l) => logs.push(l),
    fetch: async (_, init) => { await gate; sent.push(JSON.parse(String(init?.body)).embeds[0].title); return new Response(null, { status: 204 }); },
  });
  const item = (n: number) => ({ kind: "new-version" as const, repo: "o/r", url: "https://github.com/o/r", modId: "m", tag: `v${n}.0.0`, name: "m", trust: "t" });
  for (let n = 0; n < MAX_PENDING + 10; n++) notifier.send(item(n));
  assert.equal(logs.filter((l) => /dropped, \d+ announcements are waiting/.test(l)).length, 10 - 1, "one is already in flight");
  clock += MAX_AGE_MS + 1;
  release();
  await notifier.idle();
  assert.equal(sent.length, 1, "the one in flight; the rest waited too long");
  assert.equal(logs.filter((l) => /dropped, too old/.test(l)).length, MAX_PENDING);
});

test("attestations: fetch, dedupe, upload rules, persistence", async () => {
  const zip = await archive("1.0.0");
  const sha = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  try {
    h.gh.state.attestations = [bundle(sha), bundle(sha)];
    await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    const set = await (await h.call(attestations(sha))).json() as {
      bundles: unknown[]; githubIds: (number | null)[]; github: { checkedAt: string };
    };
    assert.equal(set.bundles.length, 1);
    assert.deepEqual(set.githubIds, [null], "inline bundles carry no GitHub attestation id");
    assert.ok(set.github.checkedAt);
    h.gh.state.attestations = [bundle("0".repeat(64))];
    await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    const failed = await (await h.call(attestations(sha))).json() as { bundles: unknown[]; github: { error?: string } };
    assert.equal(failed.bundles.length, 1, "mismatch fails the lookup, keeps bundles");
    assert.match(failed.github.error!, /subject/);
    const post = (body: unknown, token = ADMIN_TOKEN) => h.call(attestations(sha), {
      method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    assert.equal((await post(bundle(sha), "nope")).status, 401);
    const expiredToken = createAdminToken(ADMIN_PRIVATE_KEY, 1_000_000, 1);
    h.tick(2000);
    assert.equal((await post(bundle(sha), expiredToken)).status, 401);
    assert.equal((await post([bundle(sha, "a"), bundle(sha, "b")])).status, 200);
    assert.equal((await post([bundle(sha, "c"), { bad: true }])).status, 422);
    assert.equal((await post(bundle(sha, "a"))).status, 200);
    const final = await (await h.call(attestations(sha))).json() as { bundles: unknown[] };
    assert.equal(final.bundles.length, 3);
    assert.equal((await h.call(attestations("1".repeat(64)), { method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: "{}" })).status, 404);
    await h.proxy.close();
    const reopened = h.open({ config: {} });
    const again = await (await reopened.handle(new Request(`${BASE}${attestations(sha)}`))).json() as { bundles: unknown[] };
    assert.equal(again.bundles.length, 3);
    assert.equal((await reopened.handle(new Request(`${BASE}${attestations(sha)}`, { method: "POST", body: "{}" }))).status, 422, "no token: the bundle is checked, and \"{}\" is none");
    await reopened.close();
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("attestations support more than 100 bundles per digest", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  try {
    h.gh.state.attestations = Array.from({ length: 101 }, (_, i) => bundle(digest, `upstream-${i}`));
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    const fetched = await (await h.call(attestations(digest))).json() as { bundles: unknown[] };
    assert.equal(fetched.bundles.length, 101);
    const uploaded = await h.call(attestations(digest), {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify(bundle(digest, "uploaded")),
    });
    assert.equal(uploaded.status, 200);
    assert.equal(((await uploaded.json()) as { bundles: unknown[] }).bundles.length, 102);
  } finally { await h.done(); }
});

test("fresh announcements query attestations once", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal(h.gh.calls.filter(({ url }) => url.includes("/attestations/")).length, 1);
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal(h.gh.calls.filter(({ url }) => url.includes("/attestations/")).length, 2);
  } finally { await h.done(); }
});

test("deleted releases do not start later attestation lookups", async () => {
  const first = await archive("1.0.0");
  const second = await archive("1.0.0", "bravo");
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip: first, variants: [
    { name: "tinkerglass-mod-one.zip", assetId: 11, zip: first },
    { name: "tinkerglass-mod-two.zip", assetId: 12, zip: second },
  ] }] };
  const gh = github(releases);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let lookups = 0;
  const h = await harness(releases, { config: { adminPublicKey: ADMIN_PUBLIC_KEY }, fetch: async (input, init) => {
    if (String(input).includes("/attestations/")) {
      lookups++;
      if (lookups === 1) { entered(); await gate; }
    }
    return gh.fetcher(input, init);
  } });
  try {
    const pending = h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    await within(started, "first attestation lookup");
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, {
      method: "DELETE", headers: { authorization: `Bearer ${DELETE_TOKEN}` },
    })).status, 204);
    release();
    await pending;
    assert.equal(lookups, 1);
  } finally { release(); await h.done(); }
});

test("a stale attestation lookup cannot restore a cleared digest", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
  const gh = github(releases);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let delayed = false;
  const oldBundle = bundle(digest, "old");
  const newBundle = bundle(digest, "new");
  gh.state.attestations.push(oldBundle);
  const h = await harness(releases, {
    config: { adminPublicKey: ADMIN_PUBLIC_KEY },
    fetch: async (input, init) => {
      const response = await gh.fetcher(input, init);
      if (!delayed && String(input).includes(`/attestations/sha256:${digest}`)) {
        delayed = true;
        entered();
        await gate;
      }
      return response;
    },
  });
  const other = h.open();
  try {
    const stale = h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    await within(started, "the first attestation lookup started");
    assert.equal((await other.handle(new Request(`${BASE}${attestations(digest)}`, { method: "DELETE",
      headers: { authorization: `Bearer ${DELETE_TOKEN}` } }))).status, 204);
    gh.state.attestations = [newBundle];

    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    const afterFresh = await h.call(attestations(digest));
    assert.deepEqual((await afterFresh.json() as { bundles: unknown[] }).bundles, [newBundle]);
    release();
    assert.equal((await stale).status, 200);
    const afterStale = await h.call(attestations(digest));
    assert.deepEqual((await afterStale.json() as { bundles: unknown[] }).bundles, [newBundle]);
  } finally { release(); await other.close(); await h.done(); }
});

test("failed cache cleanup still invalidates pending attestation lookups", async () => {
  for (const suffix of ["/-/releases/v1.0.0", "/-/releases/v1.0.0/mods/alpha", ""]) {
    const zip = await archive("1.0.0");
    const digest = await sha256Hex(zip);
    const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
    const gh = github(releases);
    gh.state.attestations = [bundle(digest)];
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = await harness(releases, { config: { adminPublicKey: ADMIN_PUBLIC_KEY }, fetch: async (input, init) => {
      if (String(input).includes("/attestations/")) { entered(); await gate; }
      return gh.fetcher(input, init);
    } });
    const blob = join(h.dir, "sha256", digest);
    try {
      const pending = h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
      await within(started, "attestation lookup");
      rmSync(blob);
      mkdirSync(blob);
      const del = () => h.call(`${REPO}${suffix}`, {
        method: "DELETE", headers: { authorization: `Bearer ${DELETE_TOKEN}` },
      });
      assert.equal((await del()).status, 500);
      rmSync(blob, { recursive: true });
      assert.equal((await del()).status, 204);
      release();
      await pending;
      const store = new Store(h.dir);
      try {
        assert.deepEqual(store.bundleIds(digest), []);
        assert.equal(store.check(digest), undefined);
      } finally { store.close(); }
    } finally { release(); await h.done(); }
  }
});

test("attestation lookups for the same bytes in two repositories both run", async () => {
  const zip = await archive("1.0.0");
  const releases = {
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "other/copy": [{ tag: "v1.0.0", id: 2, assetId: 12, zip }],
  };
  const gh = github(releases);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = await harness(releases, { fetch: async (input, init) => {
    if (String(input).includes("/repos/owner/any-name/attestations/")) { entered(); await gate; }
    return gh.fetcher(input, init);
  } });
  try {
    const first = h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    await within(started, "the first attestation lookup started");
    const second = h.call("/repos/github.com/other/copy/-/releases/v1.0.0", { method: "POST" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    assert.deepEqual([(await first).status, (await second).status], [200, 200]);
    const looked = gh.calls.filter(({ url }) => url.includes("/attestations/")).map(({ url }) => url.split("/")[5]).sort();
    assert.deepEqual(looked, ["any-name", "copy"]);
  } finally { release(); await h.done(); }
});

test("sequential first-cache lookups run for each repository", async () => {
  const zip = await archive("1.0.0");
  const releases = {
    "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }],
    "other/copy": [{ tag: "v1.0.0", id: 2, assetId: 12, zip }],
  };
  const h = await harness(releases);
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0/archive`)).status, 200);
    assert.equal((await h.call("/repos/github.com/other/copy/-/releases/v1.0.0/archive")).status, 200);
    const looked = h.gh.calls.filter(({ url }) => url.includes("/attestations/")).map(({ url }) => url.split("/")[5]).sort();
    assert.deepEqual(looked, ["any-name", "copy"]);
  } finally { await h.done(); }
});

test("missing and corrupt cached attestation bundles fail visibly", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const bundlePath = join(h.dir, "bundles", bundleId(bundle(digest)));
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal((await h.call(attestations(digest), {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: JSON.stringify(bundle(digest)),
    })).status, 200);

    writeFileSync(bundlePath, "{");
    const corrupt = await h.call(attestations(digest));
    assert.equal(corrupt.status, 500);
    assert.deepEqual(await corrupt.json(), { error: "internal error" });

    rmSync(bundlePath);
    const missing = await h.call(attestations(digest));
    assert.equal(missing.status, 500);
    assert.deepEqual(await missing.json(), { error: "internal error" });
  } finally { await h.done(); }
});

test("announcing a repository does not count an archive download", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => h.proxy.handle(new Request(input, init));
    assert.equal(await announceProxiedMod(BASE, modSource("https://github.com/owner/any-name"), "v1.0.0"), "v1.0.0");
    const [mod] = await listKnownMods(BASE);
    assert.equal(mod.downloads, 0);
    const response = await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal((await listKnownMods(BASE))[0].downloads, 1);
  } finally { globalThis.fetch = original; await h.done(); }
});

test("attestation API pages large cached sets independently of catalog", async () => {
  const zip = await archive("1.0.0");
  const sha = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const original = globalThis.fetch;
  try {
    await h.call(`${REPO}/-/releases/v1.0.0/archive`);
    for (let i = 0; i < 3; i++) {
      const b = bundle(sha, String(i), "https://spdx.dev/Document");
      const response = await h.call(attestations(sha), {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        body: JSON.stringify({ ...b, verificationMaterial: { certificate: { rawBytes: "x" }, padding: "x".repeat(750_000) } }),
      });
      assert.equal(response.status, 200);
    }
    const whole = await h.call(attestations(sha));
    assert.ok((await whole.text()).length > 2 * 1024 * 1024);
    assert.equal((await h.call(`${attestations(sha)}?after=bad`)).status, 400);
    const first = await (await h.call(`${attestations(sha)}?after=`)).json() as { bundles: unknown[]; next: string };
    assert.equal(first.bundles.length, 1);
    assert.ok(first.next);
    globalThis.fetch = async (input, init) => h.proxy.handle(new Request(input, init));
    const [mod] = await listKnownMods(BASE);
    assert.equal(mod.sha256, sha);
  } finally { globalThis.fetch = original; await h.done(); }
});

test("refresh updates only cached repository stars and preserves counts on failure", async () => {
  const zip = await archive("1.0.0");
  const calls: { url: string; auth: string | null }[] = [];
  const gh = github({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] }, calls);
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-"));
  const logs: string[] = [];
  const proxy = createProxy({ dir, fetch: gh.fetcher, refresh: false, log: (line) => logs.push(line), env: { GITHUB_TOKEN: "tok" } });
  try {
    assert.equal((await proxy.handle(new Request(`${BASE}${REPO}/-/releases/v1.0.0`, { method: "POST" }))).status, 200);
    assert.ok(calls.some((c) => c.url.startsWith("https://objects.githubusercontent.com/")));
    for (const c of calls) assert.equal(c.auth, c.url.startsWith("https://api.github.com/") ? "Bearer tok" : null, c.url);
    calls.length = 0;
    await proxy.refresh();
    const repos = await (await proxy.handle(new Request(`${BASE}/repos`))).json() as { repos: { url: string }[] };
    assert.equal(repos.repos[0].url, "https://github.com/owner/any-name");
    assert.deepEqual(await (await proxy.handle(new Request(`${BASE}${REPO}/-/stars`))).json(), { stars: 7 });
    assert.deepEqual(calls, [{ url: "https://api.github.com/repos/owner/any-name", auth: "Bearer tok" }]);
    assert.ok(logs.some((line) => line.includes("may be exposed to anyone who can reach this unauthenticated proxy")));
    gh.state.down = true;
    await proxy.refresh();
    assert.deepEqual(await (await proxy.handle(new Request(`${BASE}${REPO}/-/stars`))).json(), { stars: 7 });
    assert.ok(logs.some((line) => line.includes("stars github.com/owner/any-name:")));
  } finally { await proxy.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("resolving a release saves the repository's stars without another request", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  const stars = async () => ((await (await h.call(`${REPO}/-/stars`)).json()) as { stars: number | null }).stars;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    assert.equal(await stars(), 7);
    assert.equal(h.gh.calls.filter(({ url }) => url === "https://api.github.com/repos/owner/any-name").length, 1);
    (h.gh.state as { stars: unknown }).stars = "many";
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200, "a bad count does not fail the resolve");
    assert.equal(await stars(), 7);
  } finally { await h.done(); }
});

test("automatic refresh starts after the interval and only fetches stars", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  let running: ReturnType<typeof createProxy> | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    await h.proxy.close();
    h.gh.calls.length = 0;
    let notify!: () => void;
    const called = new Promise<void>((resolve) => { notify = resolve; });
    const fetcher: typeof fetch = (input, init) => { notify(); return h.gh.fetcher(input, init); };
    running = h.open({ fetch: fetcher, refresh: true, config: { refreshSeconds: 1 } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(h.gh.calls, []);
    await Promise.race([called, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("star refresh did not run")), 5000);
    })]);
    await running.refresh();
    assert.deepEqual(h.gh.calls.map(({ url }) => url), ["https://api.github.com/repos/owner/any-name"]);
  } finally {
    clearTimeout(timeout);
    await running?.close();
    await h.done();
  }
});

test("proxy rejects forge configuration and unsupported hosts", async () => {
  for (const requestsPerMinute of [0, -1, 1.5, "5", null])
    assert.throws(() => parseConfig({ requestsPerMinute }), /positive integer/);
  for (const trustedProxies of ["127.0.0.1", ["localhost"], ["127.0.0.1/32"], ["fe80::1%lo0"], [true], null])
    assert.throws(() => parseConfig({ trustedProxies }), /IP addresses/);
  assert.throws(() => parseConfig({ refreshSeconds: 2147484 }), /2147483/);
  assert.equal(parseConfig({ refreshSeconds: 2147483 }).refreshSeconds, 2147483);
  assert.throws(() => parseConfig({ refreshSeconds: null }), /refreshSeconds/);
  assert.throws(() => parseConfig({ maxArchiveBytes: null }), /maxArchiveBytes/);
  assert.equal(parseConfig({ refreshSeconds: 0 }).refreshSeconds, 0);
  assert.throws(() => parseConfig({ adminPublicKey: 123 }), /adminPublicKey/);
  assert.equal(parseConfig({}, { TG_PROXY_ADMIN_PUBLIC_KEY: ADMIN_PUBLIC_KEY }).adminPublicKey, ADMIN_PUBLIC_KEY);
  const keyDir = mkdtempSync(join(tmpdir(), "tg-proxy-key-file-"));
  try {
    const keyFile = join(keyDir, "admin-public.pem");
    writeFileSync(keyFile, ADMIN_PUBLIC_KEY);
    assert.equal(parseConfig({}, { TG_PROXY_ADMIN_PUBLIC_KEY_FILE: keyFile }).adminPublicKey, ADMIN_PUBLIC_KEY);
    assert.throws(() => parseConfig({}, { TG_PROXY_ADMIN_PUBLIC_KEY_FILE: join(keyDir, "missing.pem") }), /cannot read/);
    assert.throws(() => parseConfig({}, { TG_PROXY_ADMIN_PUBLIC_KEY: ADMIN_PUBLIC_KEY, TG_PROXY_ADMIN_PUBLIC_KEY_FILE: keyFile }),
      /only one of/);
  } finally {
    rmSync(keyDir, { recursive: true, force: true });
  }
  assert.throws(() => parseConfig({ uploadToken: "secret" }), /unknown config key/);
  assert.throws(() => parseConfig({}, { TG_PROXY_UPLOAD_TOKEN: "secret" }), /no longer supported/);
  await assert.rejects(serveProxy({ host: "", env: {} }), /invalid --host/);
  assert.throws(() => parseConfig({ forges: {} }), /unknown config key forges/);
  const h = await harness({});
  try {
    assert.equal((await h.call("/repos/codeberg.org/owner/repo", { method: "POST" })).status, 404);
    assert.equal((await h.call("/repos/gitlab.com/owner/repo", { method: "POST" })).status, 404);
    assert.equal((await h.call("/repos/github.enterprise.example/owner/repo/-/releases/v1.0.0/archive")).status, 404);
  } finally { await h.done(); }
});

test("proxy rejects an explicitly empty config path", () => {
  const result = spawnSync(process.execPath, ["host/proxy/src/main.ts", "--config="], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--config must not be empty/);
});

test("cached unsupported hosts are not exposed or refreshed", async () => {
  const h = await harness({});
  try {
    const db = new DatabaseSync(join(h.dir, "db.sqlite"));
    try {
      db.exec(`INSERT INTO mods (key, host, url)
        VALUES ('github.enterprise.example/owner/repo', 'github.enterprise.example',
          'https://github.enterprise.example/owner/repo');
        INSERT INTO releases (mod, tag, mod_id, release_id, asset_id, sha256, size, manifest)
        VALUES ('github.enterprise.example/owner/repo', 'v1.0.0', 'alpha', 1, 2, '${"a".repeat(64)}', 1, '{}');`);
    } finally { db.close(); }
    assert.deepEqual(await (await h.call("/repos")).json(), { repos: [] });
    assert.equal((await h.call(attestations("a".repeat(64), "v1.0.0",
      "/repos/github.enterprise.example/owner/repo"))).status, 404);
    await h.proxy.refresh();
    assert.ok(h.gh.calls.every(({ url }) => !url.includes("github.enterprise.example")));
  } finally { await h.done(); }
});

test("server streams archives without buffering and handles cancelled downloads", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-"));
  const bytes = new Uint8Array(2 * 1024 * 1024).fill(42);
  const digest = await sha256Hex(bytes);
  const store = new Store(dir);
  store.writeBlob(digest, bytes);
  store.addModRelease({ key: "github.com/owner/any-name", host: "github.com", url: "https://github.com/owner/any-name" }, [{
    mod: "github.com/owner/any-name", tag: "v1.0.0", mod_id: "alpha", release_id: 1, asset_id: 11,
    sha256: digest, size: bytes.length, manifest: "{}",
  }]);
  store.close();
  const running = await serveProxy({ dir, port: 0, refresh: false, log: () => {} });
  const buffered = t.mock.method(Response.prototype, "arrayBuffer", () => { throw new Error("response must stream"); });
  const url = `${running.url}${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`;
  const sample = await open(join(dir, "sha256", digest), "r");
  const reads = t.mock.method(Object.getPrototypeOf(sample), "createReadStream");
  await sample.close();
  try {
    const paused = await running.proxy.handle(new Request(url));
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const stream = reads.mock.calls.at(-1)!.result;
      assert.ok(stream.bytesRead <= 256 * 1024, "paused consumer must not buffer the archive");
    } finally { await paused.body!.cancel(); }
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-length"), String(bytes.length));
    assert.equal(await response.text(), "*".repeat(bytes.length));
    const cancelled = await fetch(url);
    const reader = cancelled.body!.getReader();
    const first = await reader.read();
    assert.ok(first.value && first.value.length < bytes.length);
    await reader.cancel();
    assert.equal((await fetch(`${running.url}/health`)).status, 200);
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    const unchanged = await fetch(url, { headers: { "if-none-match": `"sha256-${digest}"` } });
    assert.equal(unchanged.status, 304);
    assert.equal(await unchanged.text(), "");
  } finally { reads.mock.restore(); buffered.mock.restore(); await running.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("server answers over HTTP and shuts down", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-"));
  const running = await serveProxy({ dir, port: 0, refresh: false, log: () => {}, prefix: "/p" });
  try {
    assert.equal(running.url, `http://127.0.0.1:${running.port}/p`);
    const res = await fetch(`${running.url}/health`);
    assert.deepEqual(await res.json(), { status: "ok" });
    assert.equal((await fetch(`http://127.0.0.1:${running.port}/health`)).status, 404);
  } finally { await running.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("server sends 413 before an oversized request body finishes", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  const token = createAdminToken(ADMIN_PRIVATE_KEY, Date.now(), 300, [YANKS_WRITE_SCOPE]);
  let running: Awaited<ReturnType<typeof serveProxy>> | undefined;
  let client: ReturnType<typeof httpRequest> | undefined;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    await h.proxy.close();
    running = await serveProxy({ dir: h.dir, port: 0, refresh: false, env: {},
      config: { adminPublicKey: ADMIN_PUBLIC_KEY }, log: () => {} });
    const response = await within(new Promise<{ status: number; body: string }>((resolve, reject) => {
      client = httpRequest({
        hostname: "127.0.0.1", port: running!.port,
        path: yankRoute(digest), method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      client.on("error", reject);
      client.write(JSON.stringify({ reason: "x".repeat(4096) }));
    }), "streamed oversized request rejection");
    assert.equal(response.status, 413);
    assert.match(response.body, /request body too large/);
  } finally {
    client?.destroy();
    await running?.close();
    await h.done();
  }
});

test("HTTP adapter preserves the default reason for a bodyless yank", async () => {
  const zip = await archive("1.0.0");
  const digest = await sha256Hex(zip);
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] },
    { config: { adminPublicKey: ADMIN_PUBLIC_KEY } });
  let running: Awaited<ReturnType<typeof serveProxy>> | undefined;
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    await h.proxy.close();
    running = await serveProxy({ dir: h.dir, port: 0, refresh: false, env: {},
      config: { adminPublicKey: ADMIN_PUBLIC_KEY }, fetch: h.gh.fetcher, log: () => {} });
    const token = createAdminToken(ADMIN_PRIVATE_KEY, Date.now(), 300, [YANKS_WRITE_SCOPE]);
    const response = await fetch(`${running.url}${yankRoute(digest)}`, {
      method: "POST", headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sha256: digest, yanked: "yanked" });
  } finally { await running?.close(); await h.done(); }
});

test("closing the proxy lets running handlers finish before it closes the store", async () => {
  const zip = await archive("1.0.0");
  const h = await harness({ "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] });
  try {
    assert.equal((await h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" })).status, 200);
    await h.proxy.close();
    const reopened = h.open();
    const pending = reopened.handle(new Request(`${BASE}${REPO}/-/releases/v1.0.0/mods/alpha/variants/${await sha256Hex(zip)}/archive`));
    await reopened.close();
    const response = await pending;
    assert.equal(response.status, 200, h.logs.join("\n"));
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), zip);
    assert.equal((await reopened.handle(new Request(`${BASE}/health`))).status, 503);
  } finally { await h.done(); }
});

test("all concurrent proxy close callers await the same shutdown", async () => {
  const zip = await archive("1.0.0");
  const releases = { "owner/any-name": [{ tag: "v1.0.0", id: 1, assetId: 11, zip }] };
  const gh = github(releases);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = await harness(releases, { fetch: async (input, init) => {
    if (String(input).endsWith("/releases/tags/v1.0.0")) { entered(); await gate; }
    return gh.fetcher(input, init);
  } });
  try {
    const request = h.call(`${REPO}/-/releases/v1.0.0`, { method: "POST" });
    await within(started, "the release request started");
    const first = h.proxy.close();
    const second = h.proxy.close();
    assert.strictEqual(second, first);
    let completed = false;
    const observed = second.then(() => { completed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(completed, false);
    release();
    await Promise.all([request, first, observed]);
    assert.equal(completed, true);
  } finally { release(); await h.done(); }
});

test("server shutdown cancels upstream work and does not wait for open connections", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-drain-"));
  const bytes = new Uint8Array(16 * 1024 * 1024).fill(42);
  const digest = await sha256Hex(bytes);
  const store = new Store(dir);
  store.writeBlob(digest, bytes);
  store.addModRelease({ key: "github.com/owner/any-name", host: "github.com", url: "https://github.com/owner/any-name" }, [{
    mod: "github.com/owner/any-name", tag: "v1.0.0", mod_id: "alpha", release_id: 1, asset_id: 11,
    sha256: digest, size: bytes.length, manifest: "{}",
  }]);
  store.close();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const logs: string[] = [];
  const running = await serveProxy({ dir, port: 0, refresh: false, env: {}, log: (line) => logs.push(line),
    fetch: (_input, init) => {
      entered();
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    } });
  let shutdown: Promise<void> | undefined;
  const client = new AbortController();
  const download = await fetch(`${running.url}${REPO}/-/releases/v1.0.0/mods/alpha/variants/${digest}/archive`);
  const reader = download.body!.getReader();
  try {
    await reader.read();
    const announce = fetch(`${running.url}/repos/github.com/owner/other/-/releases/v1.0.0`, { method: "POST", signal: client.signal })
      .then((r) => r.status, () => "closed");
    await within(started, "the upstream request started");
    shutdown = running.close();
    await within(shutdown, "shutdown with a stalled download and a hanging upstream request");
    assert.ok(["closed", 502].includes(await announce), "the announcement was cut off");
    assert.ok(!logs.some((line) => /internal error/.test(line)), logs.join("\n"));
  } finally {
    await reader.cancel().catch(() => {});
    client.abort();
    const closing = shutdown ??= running.close();
    const closed = await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => resolve(false), 1000);
      closing.then(() => { clearTimeout(timer); resolve(true); }, (error) => { clearTimeout(timer); reject(error); });
    });
    if (closed) rmSync(dir, { recursive: true, force: true });
  }
});

test("failed server bind closes the proxy store", async (t) => {
  const firstDir = mkdtempSync(join(tmpdir(), "tg-proxy-bind-first-"));
  const secondDir = mkdtempSync(join(tmpdir(), "tg-proxy-bind-second-"));
  const running = await serveProxy({ dir: firstDir, port: 0, refresh: false, env: {}, log: () => {} });
  const closed = t.mock.method(Store.prototype, "close");
  try {
    await assert.rejects(serveProxy({ dir: secondDir, port: running.port, refresh: false, env: {}, log: () => {} }), /EADDRINUSE/);
    assert.equal(closed.mock.callCount(), 1);
  } finally {
    closed.mock.restore();
    await running.close();
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  }
});

test("store repin is idempotent and rejects stale mappings without leaving negative asset ids", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-repin-"));
  const store = new Store(dir);
  try {
    const key = "github.com/owner/repo";
    const sha = "a".repeat(64);
    store.addModRelease({ key, host: "github.com", url: `https://${key}` }, [{
      mod: key, tag: "v1.0.0", mod_id: "alpha", release_id: 1, asset_id: 10, sha256: sha, size: 1, manifest: "{}",
    }]);
    store.repin(key, "v1.0.0", 2, [[10, 20]]);
    store.repin(key, "v1.0.0", 2, [[10, 20]]);
    assert.throws(() => store.repin(key, "v1.0.0", 3, [[10, 30]]), /stale repin mapping/);
    assert.deepEqual(store.release(key, "v1.0.0").map((r) => [r.release_id, r.asset_id]), [[2, 20]]);
    assert.deepEqual(store.releasePins(key, "v1.0.0").map((r) => [r.release_id, r.asset_id]), [[2, 20]]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
