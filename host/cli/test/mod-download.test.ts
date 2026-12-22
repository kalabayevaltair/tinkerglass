import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUNDLE_SCHEMA, readBundle, sha256Hex, writeBundle } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";
import type { GitHubRelease } from "../../core/src/github-mod.ts";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { readModRelease, writeModRelease, type ModReleaseMeta } from "../../core/src/mod/release.ts";
import { githubModSource } from "../../core/src/mod/source.ts";
import { githubMaintainers, TRUST_POLICY } from "../../core/src/mod/trust.ts";
import { composeMods } from "../../core/src/mod/compose.ts";
import { makePlan } from "../../core/src/plan.ts";
import { main } from "../src/cli.ts";
import { modReader } from "../src/mod-reader.ts";
import { createProxy } from "../../proxy/src/proxy.ts";

test("mod proxy no longer accepts manual discovery or fetch subcommands", () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  for (const sub of ["find", "search", "fetch"]) {
    const result = spawnSync(process.execPath, ["host/cli/src/main.ts", "mod", "proxy", sub, "--json"],
      { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /too many arguments/);
  }
});

async function release(owner: string, version: string, releaseId: number): Promise<GitHubRelease> {
  const source = githubModSource(`https://github.com/${owner}/tinkerglass-mod-alpha`);
  const data = new TextEncoder().encode(`library ${version}`);
  const path = "mods/alpha/alpha.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk,
    manifest: validateManifest({
      schema: 3, id: "alpha", name: "Alpha", version, summary: "test",
      platforms: { zv902: "1.0.1600" },
      sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
    }),
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  const archive = writeModRelease(meta, new Map([[path, data]]));
  const tag = `v${version}`;
  return {
    source, tag, releaseId, assetId: releaseId + 100, digest: await sha256Hex(archive),
    archive, mod: await readModRelease(archive, tag),
  };
}

test("mod list exposes the proxy catalog without changing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-mod-list-"));
  try {
    const mod = await release("owner", "1.0.0", 1);
    const stub = join(dir, "fetch.mjs");
    writeFileSync(stub, `
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.pathname === "/repos") return Response.json(JSON.parse(process.env.FAKE_CATALOG));
  if (url.pathname.endsWith("/-/stars")) {
    const stars = url.pathname.includes("/third/") ? null : url.pathname.includes("/other/") ? 0 : 4;
    return Response.json({ stars });
  }
  if (url.pathname.endsWith("/-/mods/alpha/downloads")) return Response.json({ downloads: 2 });
  if (url.pathname.endsWith("/-/mods/beta/downloads")) return Response.json({ downloads: 5 });
  if (url.pathname.endsWith("/-/mods/gamma/downloads")) return Response.json({ downloads: 0 });
  if (url.pathname.endsWith("/attestations")) return Response.json({ bundles: [], githubIds: [], github: null });
  throw new Error("unexpected request: " + url);
};
`);
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const args = [join(root, "host/cli/src/main.ts"), "mod", "list", "--mod-proxy=https://proxy.example", "--allow-untrusted", "--json"];
    const catalog = { repos: [
      { url: mod.source.url, releases: [{ tag: mod.tag, releaseId: mod.releaseId, mods: { alpha: [{
        assetId: mod.assetId, sha256: mod.digest, size: mod.archive.length, manifest: mod.mod.meta.manifest,
      }] } }] },
      { url: "https://github.com/other/example", releases: [{ tag: mod.tag, releaseId: 2, mods: { beta: [{
        assetId: 3, sha256: mod.digest, size: mod.archive.length,
        manifest: { ...mod.mod.meta.manifest, id: "beta", name: "Beta" },
      }] } }] },
      { url: "https://github.com/third/example", releases: [{ tag: mod.tag, releaseId: 3, mods: { gamma: [{
        assetId: 4, sha256: mod.digest, size: mod.archive.length,
        manifest: { ...mod.mod.meta.manifest, id: "gamma", name: "Gamma" },
      }] } }] },
    ] };
    const env = { ...process.env, NODE_OPTIONS: `--import=${stub}`, FAKE_CATALOG: JSON.stringify(catalog) };
    const result = JSON.parse(execFileSync(process.execPath, args, { cwd: root, env, encoding: "utf8" }));
    assert.equal(result.mods[0].id, "alpha");
    assert.equal(result.mods[0].source.url, mod.source.url);
    assert.equal(result.mods[0].stars, 4);
    assert.equal(result.mods[0].downloads, 2);
    for (const [sort, ids] of [["downloads", ["beta", "alpha", "gamma"]], ["stars", ["alpha", "beta", "gamma"]]] as const) {
      const sorted = JSON.parse(execFileSync(process.execPath, [...args, `--sort=${sort}`], { cwd: root, env, encoding: "utf8" }));
      assert.deepEqual(sorted.mods.map((item: { id: string }) => item.id), ids);
    }
    const text = execFileSync(process.execPath, args.filter((arg) => arg !== "--json"), { cwd: root, env, encoding: "utf8" });
    assert.match(text, /downloads=2 stars=4/);
    assert.match(text, /downloads=0 stars=unknown/);
    Object.assign(catalog.repos[2].releases[0].mods.gamma[0], { yanked: "" });
    const yanked = execFileSync(process.execPath, [...args.filter((arg) => arg !== "--json"), "--all"], {
      cwd: root, env: { ...env, FAKE_CATALOG: JSON.stringify(catalog) }, encoding: "utf8",
    });
    assert.match(yanked, /gamma .* \(yanked\)/);
    for (const option of ["--sort", "--sort=invalid"]) {
      const badSort = spawnSync(process.execPath, [...args, option], { cwd: root, env, encoding: "utf8" });
      assert.equal(badSort.status, 1);
      assert.match(JSON.parse(badSort.stdout).error, /argument missing|Allowed choices are downloads, stars/);
    }
    const hidden = JSON.parse(execFileSync(process.execPath, args.filter((arg) => arg !== "--allow-untrusted"), { cwd: root, env, encoding: "utf8" }));
    assert.deepEqual(hidden.mods, [], "mods without a trusted attestation are not listed by default");
    const badTrust = spawnSync(process.execPath, [...args, "--trust=gold"], { cwd: root, env, encoding: "utf8" });
    assert.match(JSON.parse(badTrust.stdout).error, /Allowed choices are provenance, org, maintainer/);
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, [...args, "--trust=org"], { cwd: root, env, encoding: "utf8" })).mods, []);
    assert.match(text, /trust=none/);
    const invalid = spawnSync(process.execPath, [...args, "--proxy-dir=cache"], { cwd: root, env, encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.match(JSON.parse(invalid.stdout).error, /cannot be used with option/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function fakeGitHub(dir: string, mods: GitHubRelease[]): NodeJS.ProcessEnv {
  for (const mod of mods) {
    const record = JSON.stringify({
      id: mod.releaseId, url: `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}/releases/${mod.releaseId}`,
      tag_name: mod.tag, draft: false, prerelease: false,
      assets: [
        { id: mod.assetId, name: "tinkerglass-mod.zip", state: "uploaded", size: mod.archive.length, digest: `sha256:${mod.digest}` },
      ],
    });
    writeFileSync(join(dir, `release-${mod.tag}.json`), record);
    writeFileSync(join(dir, `asset-${mod.assetId}`), mod.archive);
    writeFileSync(join(dir, "latest.json"), record);
  }
  const stub = join(dir, "fetch.mjs");
  writeFileSync(stub, `
import fs from "node:fs"; import path from "node:path";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const endpoint = String(input), dir = process.env.FAKE_DIR;
  if (endpoint.startsWith("http://127.0.0.1:")) return realFetch(input, options);
  fs.appendFileSync(process.env.FAKE_CALLS, endpoint + "\\n");
  if (endpoint.startsWith("https://objects.example/")) return new Response(fs.readFileSync(path.join(dir, "asset-" + endpoint.split("/").pop())));
  if (new Headers(options.headers).get("authorization") !== "Bearer test-token") throw new Error("missing environment token");
  if (process.env.FAKE_FAIL === "yes") return new Response("denied", { status: 403 });
  if (endpoint.includes("/search/repositories?")) return Response.json({ items: [] });
  if (/\\/repos\\/[^/]+\\/[^/]+$/.test(endpoint))
    return Response.json({ stargazers_count: 4, topics: process.env.FAKE_NO_TOPIC === "yes" ? [] : ["tinkerglass-mod"] });
  if (endpoint.includes("/attestations/")) return Response.json({ attestations: [] });
  const tag = /\\/releases\\/tags\\/([^/]+)$/.exec(endpoint), asset = /\\/releases\\/assets\\/(\\d+)$/.exec(endpoint);
  const file = endpoint.endsWith("/releases/latest") ? "latest.json" : tag ? "release-" + decodeURIComponent(tag[1]) + ".json" : asset ? "asset-" + asset[1] : "";
  if (!file) throw new Error("unexpected request");
  return new Response(fs.readFileSync(path.join(dir, file)));
};
`);
  return { ...process.env, NODE_OPTIONS: `--import=${stub}`, TG_PROXY_TOKEN_GITHUB_COM: "test-token",
    FAKE_DIR: dir, FAKE_CALLS: join(dir, "calls") };
}

function fakeVariantProxy(dir: string, mod: GitHubRelease): NodeJS.ProcessEnv {
  const stub = join(dir, "variant-fetch.mjs");
  const archive = join(dir, "variant.zip");
  writeFileSync(archive, mod.archive);
  writeFileSync(stub, `
import fs from "node:fs";
globalThis.fetch = async (input) => {
  const url = String(input), digest = process.env.FAKE_DIGEST;
  if (url.endsWith("/mods")) return Response.json({ mods: { alpha: [
    { sha256: "0".repeat(64) }, { sha256: digest }
  ] } });
  if (url.endsWith("/variants/" + digest + "/archive")) return new Response(fs.readFileSync(process.env.FAKE_ARCHIVE), { headers: {
    "x-mod-tag": process.env.FAKE_TAG, "x-mod-sha256": digest, "x-mod-release-id": "1", "x-mod-asset-id": "101"
  } });
  throw new Error("unexpected request: " + url);
};
`);
  return { ...process.env, NODE_OPTIONS: `--import=${stub}`, FAKE_DIGEST: mod.digest,
    FAKE_TAG: mod.tag, FAKE_ARCHIVE: archive };
}

test("mod fetch selects an exact cached variant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-mod-variant-"));
  try {
    const mod = await release("owner", "1.0.0", 1);
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const args = [join(root, "host/cli/src/main.ts"), "mod", "fetch", mod.source.url,
      "--mod-proxy=https://proxy.example", "--allow-untrusted", `--out=${join(dir, "out.zip")}`, "--json"];
    const env = fakeVariantProxy(dir, mod);
    const selection = ["--id=alpha", `--tag=${mod.tag}`, `--sha256=${mod.digest}`];
    const output = JSON.parse(execFileSync(process.execPath, [...args, ...selection], { cwd: root, env, encoding: "utf8" }));
    assert.equal(output.sha256, mod.digest);
    assert.deepEqual(readFileSync(join(dir, "out.zip")), Buffer.from(mod.archive));
    const incomplete = spawnSync(process.execPath, [...args, "--id=alpha"], { cwd: root, env, encoding: "utf8" });
    assert.equal(incomplete.status, 1);
    assert.match(JSON.parse(incomplete.stdout).error, /one exact mod variant/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("authenticated asset redirects never forward the token to another host", async () => {
  const mod = await release("owner", "1.0.0", 1);
  const originalFetch = globalThis.fetch;
  const oldToken = process.env.TG_PROXY_TOKEN_GITHUB_COM;
  const calls: { url: string; init?: RequestInit }[] = [];
  process.env.TG_PROXY_TOKEN_GITHUB_COM = "test-token";
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}`)
        return Response.json({ topics: ["tinkerglass-mod"] });
      if (url.endsWith("/releases/latest")) return Response.json({
        id: mod.releaseId, url: `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}/releases/${mod.releaseId}`,
        tag_name: mod.tag, draft: false, prerelease: false,
        assets: [{ id: mod.assetId, name: "tinkerglass-mod.zip", state: "uploaded",
          size: mod.archive.length, digest: `sha256:${mod.digest}` }],
      });
      if (url.includes("/releases/assets/"))
        return new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/file" } });
      return new Response(mod.archive);
    };
    const read = modReader({ allowUntrusted: true });
    assert.equal((await read(mod.source)).digest, mod.digest);
    assert.equal(new Headers(calls[0].init?.headers).get("authorization"), "Bearer test-token");
    assert.equal(new Headers(calls[1].init?.headers).get("authorization"), "Bearer test-token");
    assert.equal(new Headers(calls[2].init?.headers).get("authorization"), "Bearer test-token");
    assert.equal(new Headers(calls[3].init?.headers).get("authorization"), null);
    globalThis.fetch = async (input) => String(input) === `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}`
      ? Response.json({ topics: ["tinkerglass-mod"] })
      : String(input).endsWith("/releases/latest")
      ? Response.json({ id: mod.releaseId, url: `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}/releases/${mod.releaseId}`,
        tag_name: mod.tag, draft: false, prerelease: false,
        assets: [{ id: mod.assetId, name: "tinkerglass-mod.zip", state: "uploaded", size: mod.archive.length, digest: `sha256:${mod.digest}` }] })
      : new Response(null, { status: 302, headers: { location: "https://evil.example/asset" } });
    await assert.rejects(read(mod.source), /unexpected GitHub release download host/);
    calls.length = 0;
    globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return Response.json({ topics: [] });
    };
    await assert.rejects(read(mod.source), /not a tinkerglass mod repository: add the "tinkerglass-mod" topic/);
    assert.deepEqual(calls.map(({ url }) => url), [`https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}`]);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.TG_PROXY_TOKEN_GITHUB_COM;
    else process.env.TG_PROXY_TOKEN_GITHUB_COM = oldToken;
  }
});

test("direct GitHub reads refuse archives without a trusted attestation unless --allow-untrusted", async () => {
  const mod = await release("owner", "1.0.0", 1);
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}`)
        return Response.json({ topics: ["tinkerglass-mod"] });
      if (url.endsWith("/releases/latest")) return Response.json({
        id: mod.releaseId, url: `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}/releases/${mod.releaseId}`,
        tag_name: mod.tag, draft: false, prerelease: false,
        assets: [{ id: mod.assetId, name: "tinkerglass-mod.zip", state: "uploaded",
          size: mod.archive.length, digest: `sha256:${mod.digest}` }],
      });
      if (url.includes("/attestations/")) return Response.json({ attestations: [] });
      return new Response(mod.archive);
    };
    await assert.rejects(modReader({})(mod.source), /is not trusted \(no attestation stored\)/);
    assert.deepEqual(calls.filter((url) => url.includes("/attestations/")).map((url) => url.replace(/sha256:.*/, "")), [
      `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}/attestations/`,
      ...githubMaintainers(TRUST_POLICY).map((user) => `https://api.github.com/users/${user}/attestations/`),
    ]);
    calls.length = 0;
    assert.equal((await modReader({ allowUntrusted: true })(mod.source)).digest, mod.digest);
    assert.equal(calls.some((url) => url.includes("/attestations/")), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("mod fetch explains missing repository topics in text and JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-mod-topic-cli-"));
  try {
    const mod = await release("owner", "1.0.0", 1);
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const output = join(dir, "out.zip");
    const args = [join(root, "host/cli/src/main.ts"), "mod", "fetch", mod.source.url,
      `--proxy-dir=${join(dir, "cache")}`, `--out=${output}`];
    const env = { ...fakeGitHub(dir, [mod]), FAKE_NO_TOPIC: "yes" };
    for (const json of [false, true]) {
      const result = spawnSync(process.execPath, [...args, ...(json ? ["--json"] : [])],
        { cwd: root, env, encoding: "utf8" });
      assert.equal(result.status, 1);
      const error = json ? JSON.parse(result.stdout).error : result.stdout;
      assert.match(error, /not a tinkerglass mod repository: add the "tinkerglass-mod" topic/);
      assert.ok(error.includes(mod.source.url));
    }
    assert.equal(existsSync(output), false);
    assert.deepEqual(readFileSync(join(dir, "calls"), "utf8").trim().split("\n"), [
      `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}`,
      `https://api.github.com/repos/${mod.source.owner}/${mod.source.repo}`,
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function fakeLinkAdb(
  dir: string,
  root: string,
  sha256: string,
  opts: { statusFile?: string; files?: Record<string, string> } = {},
): string {
  const linkScript = join(dir, "fake-link.ts");
  const portFile = join(dir, "port");
  const stateFile = join(dir, "link-state.json");
  writeFileSync(stateFile, JSON.stringify({ statusFile: opts.statusFile ?? null, files: opts.files ?? {} }));
  writeFileSync(linkScript, `import { createServer } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
import { frame, FrameReader, PROTOCOL } from ${JSON.stringify(join(root, "host/core/src/link.ts"))};
import { ClientMessage, Code, ServerMessage, Status, TgdStatus } from ${JSON.stringify(join(root, "host/core/src/gen/tinkerglass-control.ts"))};

const sockName = process.argv[2];
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const readStatus = () => {
  if (!state.statusFile) return { installed: false };
  const s = JSON.parse(readFileSync(state.statusFile, "utf8"));
  if (Array.isArray(s.mods)) s.mods = s.mods.map((m) => ({ ...m, kind: m.kind === "core" ? 1 : m.kind === "mod" ? 2 : m.kind }));
  return s;
};
const server = createServer((conn) => {
  const reader = new FrameReader();
  const send = (msg) => conn.write(frame(ServerMessage.encode(msg).finish()));
  conn.on("data", (chunk) => {
    for (const { payload } of reader.push(new Uint8Array(chunk))) {
      const m = ClientMessage.decode(payload);
      if (m.body?.$case === "hello") {
        send({ body: { $case: "welcome", value: { protocol: PROTOCOL, version: "0.5.0" } } });
      } else if (m.body?.$case === "request") {
        const req = m.body.value;
        if (req.body?.$case === "status") {
          const tgdStatus = { ...TgdStatus.decode(new Uint8Array()), ...readStatus() };
          send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "status", value: { ...Status.decode(new Uint8Array()), version: "0.5.0", apps: [], tgdStatus, nowMs: Date.now() } } } } });
        } else if (req.body?.$case === "readFile") {
          const { path, offset, length } = req.body.value;
          const file = state.files[path] ?? Object.entries(state.files).find(([k]) => path.endsWith(k))?.[1];
          if (!file) {
            send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "file", value: { exists: false, size: 0, offset: 0, data: new Uint8Array() } } } } });
          } else {
            const bytes = new Uint8Array(readFileSync(file));
            const start = Number(offset || 0);
            const slice = bytes.subarray(start, length ? start + Number(length) : undefined);
            send({ body: { $case: "response", value: { id: req.id, code: Code.OK, message: "", body: { $case: "file", value: { exists: true, size: bytes.length, offset: start, data: slice } } } } });
          }
        } else {
          send({ body: { $case: "response", value: { id: req.id, code: Code.UNKNOWN_REQUEST, message: "unexpected request", body: undefined } } });
        }
      }
    }
  });
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  writeFileSync(${JSON.stringify(portFile)}, String(typeof addr === "object" && addr ? addr.port : 0));
  process.stdout.write("listening " + sockName + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.close(); process.exit(0); });
`);
  // callers set ANDROID_SERIAL=fake: it forces ADB, so attached goggles' USB link is never tried
  const adb = join(dir, "adb");
  writeFileSync(adb, `#!/bin/sh
case "$1" in
  version) echo "Android Debug Bridge"; exit 0 ;;
  devices) printf 'List of devices attached\\nfake device\\n'; exit 0 ;;
  -s) shift 2 ;;
esac
if [ "$1" = forward ]; then
  if [ "$2" = --remove ]; then exit 0; fi
  cat ${JSON.stringify(portFile)}
  echo ""
  exit 0
fi
if [ "$1" = shell ]; then
  if [ "$2" = "-T" ]; then
    sock=$(printf '%s' "$3" | sed -n 's/.*--socket \\([^ ]*\\).*/\\1/p')
    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(linkScript)} "$sock"
  fi
  case "$2" in
    "getprop ro.dji.build.version"*) printf '10.00.67.17\\n__tg_rc=0\\n'; exit 0 ;;
    "getprop ro.product."*) printf '\\n__tg_rc=0\\n'; exit 0 ;;
    *"sha256sum"*) printf '${sha256}  /bin\\n__tg_rc=0\\n'; exit 0 ;;
  esac
fi
echo 'unexpected device command' >&2
exit 1
`);
  chmodSync(adb, 0o755);
  return adb;
}

test("mod fetch uses environment credentials and validates the release archive", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-mod-fetch-cli-"));
  try {
    const mod = await release("owner", "1.0.0", 1);
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const cache = join(dir, "cache");
    const output = join(dir, "out.zip");
    const args = [join(root, "host/cli/src/main.ts"), "mod", "fetch", mod.source.url,
      `--proxy-dir=${cache}`, `--out=${output}`, "--allow-untrusted", "--json"];
    const env = fakeGitHub(dir, [mod]);
    const stdout = execFileSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
    const result = JSON.parse(stdout) as { ok: boolean; sha256: string };
    assert.equal(result.ok, true);
    assert.equal(result.sha256, mod.digest);
    assert.deepEqual(new Uint8Array(readFileSync(join(dir, "out.zip"))), mod.archive);
    assert.equal(readFileSync(join(dir, "calls"), "utf8").trim().split("\n").length, 4 + githubMaintainers(TRUST_POLICY).length,
      "release, repository, asset, the repository's attestation lookup and one per GitHub-account maintainer");
    assert.deepEqual(new Uint8Array(readFileSync(join(cache, "sha256", mod.digest))), mod.archive);
    rmSync(output);
    const unavailable = spawnSync(process.execPath, args, { cwd: root, env: { ...env, FAKE_FAIL: "yes" }, encoding: "utf8" });
    assert.equal(unavailable.status, 1);
    assert.match(JSON.parse(unavailable.stdout).error, /forge answered HTTP 403/);
    assert.equal(existsSync(output), false);
    const registry = createProxy({ dir: cache, refresh: false, fetch: async () => { throw new Error("unexpected network request"); } });
    try {
      const listing = await (await registry.handle(new Request("http://p/repos"))).json() as
        { repos: { url: string; releases: { mods: Record<string, { sha256: string; manifest: { id: string } }[]> }[] }[] };
      assert.equal(listing.repos[0].url, mod.source.url);
      assert.equal(listing.repos[0].releases[0].mods.alpha[0].sha256, mod.digest);
      assert.equal(listing.repos[0].releases[0].mods.alpha[0].manifest.id, "alpha");
    } finally { await registry.close(); }
    const listed = JSON.parse(execFileSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "list", `--proxy-dir=${cache}`, "--allow-untrusted", "--json",
    ], { cwd: root, env, encoding: "utf8" }));
    assert.equal(listed.mods[0].source.url, mod.source.url);
    rmSync(join(cache, "sha256", mod.digest));
    const data = new TextEncoder().encode("runtime");
    const sha256 = await sha256Hex(data);
    const entries = [
      { path: device.files.tgd, mode: "0755" as const, label: "exec" as const },
      { path: device.files.usbd, mode: "0755" as const, label: "exec" as const },
      { path: device.files.loader, mode: "0644" as const, label: "lib" as const },
      { path: device.files.boot_rc, mode: "0644" as const, label: "file" as const },
      { path: device.files.link, mode: "0755" as const, label: "exec" as const },
    ].map((entry) => ({ ...entry, size: data.length, sha256 }));
    const bundle = join(dir, "platform.zip");
    writeFileSync(bundle, writeBundle({ schema: BUNDLE_SCHEMA, name: "tinkerglass", version: "0.1.1", sdk: device.sdk,
      runtime: { files: entries }, mods: [] }, new Map(entries.map((entry) => [entry.path, data]))));
    const adb = fakeLinkAdb(dir, root, sha256);
    const preview = execFileSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "plan", `--bundle=${bundle}`, mod.source.url, "--allow-untrusted", "--json",
    ], { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" });
    const plan = JSON.parse(preview) as { ok: boolean; changes: { to: { identity: { sha256: string } } }[] };
    assert.equal(plan.ok, true);
    assert.equal(plan.changes[0].to.identity.sha256, mod.digest);
    const denied = spawnSync(process.execPath, args, { cwd: root, env: { ...env, FAKE_FAIL: "yes" }, encoding: "utf8" });
    assert.equal(denied.status, 1);
    assert.match(JSON.parse(denied.stdout).error, /HTTP 403/);
    writeFileSync(join(dir, `asset-${mod.assetId}`), new Uint8Array(mod.archive.length));
    const corrupted = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
    assert.equal(corrupted.status, 1);
    assert.match(JSON.parse(corrupted.stdout).error, /digest mismatch|release changed upstream/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mod plan previews a downloaded release against a read-only fake device", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-mod-plan-cli-"));
  try {
    const mod = await release("owner", "1.0.0", 1);
    const env = fakeGitHub(dir, [mod]);
    const data = new TextEncoder().encode("runtime");
    const sha256 = await sha256Hex(data);
    const entries = [
      { path: device.files.tgd, mode: "0755" as const, label: "exec" as const },
      { path: device.files.usbd, mode: "0755" as const, label: "exec" as const },
      { path: device.files.loader, mode: "0644" as const, label: "lib" as const },
      { path: device.files.boot_rc, mode: "0644" as const, label: "file" as const },
      { path: device.files.link, mode: "0755" as const, label: "exec" as const },
    ].map((entry) => ({ ...entry, size: data.length, sha256 }));
    const bundle = join(dir, "platform.zip");
    writeFileSync(bundle, writeBundle({
      schema: BUNDLE_SCHEMA, name: "tinkerglass", version: "0.1.1", sdk: device.sdk,
      runtime: { files: entries }, mods: [],
    }, new Map(entries.map((entry) => [entry.path, data]))));
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const adb = fakeLinkAdb(dir, root, sha256);
    const stdout = execFileSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "plan", `--bundle=${bundle}`, mod.source.url, "--allow-untrusted", "--json",
    ], { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" });
    const result = JSON.parse(stdout) as { ok: boolean; preview: boolean; confirm: string; changes: { action: string; to: { identity: { sha256: string } } }[] };
    assert.equal(result.ok, true);
    assert.equal(result.preview, true);
    assert.equal(result.changes[0].action, "add");
    assert.equal(result.changes[0].to.identity.sha256, mod.digest);
    assert.match(result.confirm, /^[0-9a-f]{64}$/);
    const selected = JSON.parse(execFileSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "plan", `--bundle=${bundle}`, mod.source.url,
      "--mod-proxy=https://proxy.example", "--allow-untrusted", "--id=alpha",
      `--tag=${mod.tag}`, `--sha256=${mod.digest}`, "--json",
    ], { cwd: root, env: { ...fakeVariantProxy(dir, mod), ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" }));
    assert.equal(selected.changes[0].to.identity.sha256, mod.digest);
    const localPath = join(dir, "mod.zip");
    writeFileSync(localPath, mod.archive);
    const localArgs = [join(root, "host/cli/src/main.ts"), "mod", "plan", `--bundle=${bundle}`, localPath, "--json"];
    const local = JSON.parse(execFileSync(process.execPath, localArgs,
      { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" }));
    assert.equal(local.changes[0].to.localSha256, mod.digest);
    assert.equal(local.changes[0].to.identity, null);
    const temporary = JSON.parse(execFileSync(process.execPath, [...localArgs, "--temporary"],
      { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" }));
    assert.equal(temporary.temporary, true);
    assert.equal(temporary.bootStart, false);
    assert.notEqual(temporary.confirm, local.confirm);
    const wrongTarget = spawnSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "apply", `--bundle=${bundle}`, "--allow-untrusted", localPath,
      "--temporary", `--confirm=${local.confirm}`, "--json",
    ], { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" });
    assert.equal(wrongTarget.status, 1);
    assert.match(JSON.parse(wrongTarget.stdout).error, /confirmation does not match/);
    const changedArchive = await release("owner", "1.1.0", 2);
    writeFileSync(localPath, changedArchive.archive);
    const stale = spawnSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "apply", `--bundle=${bundle}`, "--allow-untrusted", localPath,
      `--confirm=${local.confirm}`, "--json",
    ], { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" });
    assert.equal(stale.status, 1);
    assert.match(JSON.parse(stale.stdout).error, /confirmation does not match/);
    const denied = spawnSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "apply", `--bundle=${bundle}`, "--allow-untrusted", mod.source.url,
      `--confirm=${"0".repeat(64)}`, "--json",
    ], { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" });
    assert.equal(denied.status, 1);
    assert.match(JSON.parse(denied.stdout).error, /confirmation does not match/);
    const cannotAsk = spawnSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "apply", `--bundle=${bundle}`, "--allow-untrusted", mod.source.url, "--json",
    ], { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8", input: "y\n" });
    assert.equal(cannotAsk.status, 1);
    assert.match(JSON.parse(cannotAsk.stdout).error, /needs --confirm=<hash>.*or --yes/);
    const both = spawnSync(process.execPath, [
      join(root, "host/cli/src/main.ts"), "mod", "apply", `--bundle=${bundle}`, "--allow-untrusted", mod.source.url,
      `--confirm=${"0".repeat(64)}`, "--yes", "--json",
    ], { cwd: root, env: { ...env, ADB: adb, ANDROID_SERIAL: "fake" }, encoding: "utf8" });
    assert.match(JSON.parse(both.stdout).error, /cannot be used with option/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mod plan --updates previews installed source's update without device writes", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-mod-update-cli-"));
  try {
    const installed = await release("owner", "1.0.0", 1);
    const update = await release("owner", "1.1.0", 2);
    const ghEnv = fakeGitHub(dir, [installed, update]);
    const data = new TextEncoder().encode("runtime");
    const sha256 = await sha256Hex(data);
    const entries = [
      { path: device.files.tgd, mode: "0755" as const, label: "exec" as const },
      { path: device.files.usbd, mode: "0755" as const, label: "exec" as const },
      { path: device.files.loader, mode: "0644" as const, label: "lib" as const },
      { path: device.files.boot_rc, mode: "0644" as const, label: "file" as const },
      { path: device.files.link, mode: "0755" as const, label: "exec" as const },
    ].map((entry) => ({ ...entry, size: data.length, sha256 }));
    const bundle = join(dir, "platform.zip");
    const zip = writeBundle({ schema: BUNDLE_SCHEMA, name: "tinkerglass", version: "0.1.1", sdk: device.sdk,
      runtime: { files: entries }, mods: [] }, new Map(entries.map((entry) => [entry.path, data])));
    writeFileSync(bundle, zip);
    const composed = await composeMods(await readBundle(zip, "local"), [installed]);
    const plan = await makePlan(composed, { mods: ["alpha"], bootStart: false }, null);
    const indexPath = join(dir, "index");
    const releasePath = join(dir, "release.json");
    writeFileSync(indexPath, plan.index);
    writeFileSync(releasePath, plan.files.find((file) => file.path === "mods/alpha/release.json")!.data);
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const vendorDir = `${device.paths.vendor_root}/${plan.dir}`;
    const statusFile = join(dir, "status.json");
    writeFileSync(statusFile, JSON.stringify({
      ok: true, installed: true, dir: plan.dir, version: plan.version,
      mods: [{ id: "alpha", version: "1.0.0", kind: "mod" }],
    }));
    const adb = fakeLinkAdb(dir, root, sha256, {
      statusFile,
      files: {
        "/index": indexPath,
        "/mods/alpha/release.json": releasePath,
      },
    });
    const command = join(root, "host/cli/src/main.ts");
    const env = { ...ghEnv, ADB: adb, ANDROID_SERIAL: "fake" };
    const stdout = execFileSync(process.execPath, [
      command, "mod", "plan", `--bundle=${bundle}`, "--updates", "--allow-untrusted", "--json",
    ], { cwd: root, env, encoding: "utf8" });
    const result = JSON.parse(stdout) as { ok: boolean; preview: boolean;
      changes: { action: string; to: { identity: { sha256: string } } }[] };
    assert.equal(result.ok, true);
    assert.equal(result.preview, true);
    assert.equal(result.changes[0].action, "update");
    assert.equal(result.changes[0].to.identity.sha256, update.digest);
    const invalid = spawnSync(process.execPath, [
      command, "mod", "plan", `--bundle=${bundle}`, "--updates", installed.source.url, "--allow-untrusted", "--json",
    ], { cwd: root, env, encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.match(JSON.parse(invalid.stdout).error, /cannot be combined/);
    writeFileSync(join(dir, "status.json"), JSON.stringify({
      ok: true, installed: true, dir: plan.dir, version: plan.version, armed: true,
      mods: [{ id: "alpha", version: "1.0.0", kind: "mod" }],
    }));
    const changed = spawnSync(process.execPath, [
      command, "mod", "apply", `--bundle=${bundle}`, "--allow-untrusted", "--updates",
      `--confirm=${(JSON.parse(stdout) as { confirm: string }).confirm}`, "--json",
    ], { cwd: root, env, encoding: "utf8" });
    assert.equal(changed.status, 1);
    assert.match(JSON.parse(changed.stdout).error, /confirmation does not match/);
    writeFileSync(join(dir, "status.json"), JSON.stringify({
      ok: true, installed: true, dir: plan.dir, version: plan.version, ram: true,
      mods: [{ id: "alpha", version: "1.0.0", kind: "mod" }],
    }));
    const ramPreview = spawnSync(process.execPath, [
      command, "mod", "plan", `--bundle=${bundle}`, "--updates", "--allow-untrusted", "--json",
    ], { cwd: root, env, encoding: "utf8" });
    assert.equal(ramPreview.status, 1);
    assert.match(JSON.parse(ramPreview.stdout).error, /end the temporary install/);
    const temporary = JSON.parse(execFileSync(process.execPath, [
      command, "mod", "plan", `--bundle=${bundle}`, "--updates", "--temporary", "--allow-untrusted", "--json",
    ], { cwd: root, env, encoding: "utf8" }));
    assert.equal(temporary.temporary, true);
    assert.equal(temporary.changes[0].to.identity.sha256, update.digest);
    writeFileSync(join(dir, "status.json"), JSON.stringify({
      ok: true, installed: true, dir: plan.dir, version: plan.version,
      mods: [{ id: "alpha", version: "1.0.0", kind: "mod" }],
    }));
    const refused = spawnSync(process.execPath, [
      command, "install", `--bundle=${bundle}`, "--json",
    ], { cwd: root, env, encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.match(JSON.parse(refused.stdout).error, /installed mods require mod plan and mod apply/);

    const legacyBundle = {
      ...composed,
      meta: { ...composed.meta, mods: composed.meta.mods.map((mod) => ({
        ...mod, files: mod.files.filter((file) => file.path !== "mods/alpha/release.json"),
      })) },
    };
    const legacy = await makePlan(legacyBundle, { mods: ["alpha"], bootStart: false }, null);
    writeFileSync(join(dir, "index"), legacy.index);
    writeFileSync(join(dir, "status.json"), JSON.stringify({
      ok: true, installed: true, dir: legacy.dir, version: legacy.version,
      mods: [{ id: "alpha", version: "1.0.0", kind: "mod" }],
    }));
    const refusedLegacy = spawnSync(process.execPath, [
      command, "install", `--bundle=${bundle}`, "--json",
    ], { cwd: root, env, encoding: "utf8" });
    assert.equal(refusedLegacy.status, 1);
    assert.match(JSON.parse(refusedLegacy.stdout).error, /installed mods require mod plan and mod apply/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mod attest signs the release with the given identity and uploads the bundle to the proxy", async () => {
  const mod = await release("owner", "1.0.0", 1);
  const idToken = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ email: "me@example.com", email_verified: true })).toString("base64url")}.sig`;
  const originalFetch = globalThis.fetch;
  const uploads: { url: string; authorization: string | null; body: unknown }[] = [];
  const dir = mkdtempSync(join(tmpdir(), "tg-mod-attest-"));
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://proxy.example/repos/github.com/owner/tinkerglass-mod-alpha/-/releases/v1.0.0/mods")
        return Response.json({ mods: { alpha: [{ sha256: mod.digest }] } });
      if (url.endsWith(`/variants/${mod.digest}/archive`))
        return new Response(mod.archive, { headers: { "x-mod-tag": mod.tag, "x-mod-sha256": mod.digest, "x-mod-release-id": "1", "x-mod-asset-id": "101" } });
      if (url === "https://fulcio.sigstore.dev/api/v2/signingCert")
        return Response.json({ signedCertificateEmbeddedSct: { chain: { certificates: ["-----BEGIN CERTIFICATE-----\nAAEC\n-----END CERTIFICATE-----\n"] } } });
      if (url === "https://rekor.sigstore.dev/api/v1/log/entries")
        return Response.json({ u: { body: "e30=", integratedTime: 1, logID: "ab".repeat(32), logIndex: 1, verification: { signedEntryTimestamp: "c2V0" } } }, { status: 201 });
      if (url.endsWith("/attestations") && init?.method === "POST") {
        uploads.push({ url, authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
        return Response.json({ sha256: mod.digest, bundles: [], githubIds: [], github: null });
      }
      throw new Error(`unexpected request ${url}`);
    };
    const results: unknown[] = [];
    const out = (_human: string, data?: unknown) => { if (data) results.push(data); };
    const attest = (flags: string[], pos: string[] = [mod.source.url]) => main(["mod", "attest", ...pos, ...flags, "--json"], out);
    const file = join(dir, "bundle.json");
    const selection = [`--id=alpha`, `--tag=${mod.tag}`, `--sha256=${mod.digest}`];
    const code = await attest([...selection, `--identity-token=${idToken}`, "--url=https://proxy.example",
      "--token=admin.jwt.value", `--out=${file}`]);
    assert.equal(code, 0);
    const result = results[0] as { identity: string; uploaded: boolean; sha256: string };
    assert.equal(result.identity, "me@example.com");
    assert.equal(result.uploaded, true);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].url, `https://proxy.example/repos/github.com/owner/tinkerglass-mod-alpha/-/releases/v1.0.0/mods/alpha/variants/${mod.digest}/attestations`);
    assert.equal(uploads[0].authorization, "Bearer admin.jwt.value");
    const statement = JSON.parse(Buffer.from((uploads[0].body as { dsseEnvelope: { payload: string } }).dsseEnvelope.payload, "base64").toString());
    assert.deepEqual(statement.subject[0].digest, { sha256: mod.digest });
    assert.equal(statement.predicate.mod, "alpha");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), uploads[0].body);

    const failures: string[] = [];
    const fails = async (flags: string[], pos?: string[]) => {
      failures.length = 0;
      assert.equal(await main(["mod", "attest", ...(pos ?? [mod.source.url]), ...flags, "--json"], (human) => failures.push(human)), 1);
      return failures[0];
    };
    assert.match(await fails(["--bogus"]), /unknown option '--bogus'/);
    assert.match(await fails([], []), /missing required argument/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mod attest uploads to the public proxy by default, without credentials, unless --no-upload", async () => {
  const mod = await release("owner", "1.0.0", 1);
  const idToken = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ email: "me@example.com", email_verified: true })).toString("base64url")}.sig`;
  const originalFetch = globalThis.fetch;
  const proxy = "https://api.tinkerglass.org";
  const uploads: { url: string; authorization: string | null }[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === `${proxy}/repos/github.com/owner/tinkerglass-mod-alpha/-/releases/v1.0.0/mods`)
        return Response.json({ mods: { alpha: [{ sha256: mod.digest }] } });
      if (url.startsWith(proxy) && url.endsWith(`/variants/${mod.digest}/archive`))
        return new Response(mod.archive, { headers: { "x-mod-tag": mod.tag, "x-mod-sha256": mod.digest, "x-mod-release-id": "1", "x-mod-asset-id": "101" } });
      if (url === "https://fulcio.sigstore.dev/api/v2/signingCert")
        return Response.json({ signedCertificateEmbeddedSct: { chain: { certificates: ["-----BEGIN CERTIFICATE-----\nAAEC\n-----END CERTIFICATE-----\n"] } } });
      if (url === "https://rekor.sigstore.dev/api/v1/log/entries")
        return Response.json({ u: { body: "e30=", integratedTime: 1, logID: "ab".repeat(32), logIndex: 1, verification: { signedEntryTimestamp: "c2V0" } } }, { status: 201 });
      // reading the release straight from GitHub (--no-upload has no proxy to read through)
      if (url === `https://api.github.com/repos/owner/tinkerglass-mod-alpha`) return Response.json({ topics: ["tinkerglass-mod"] });
      if (url.includes("/repos/owner/tinkerglass-mod-alpha/releases/tags/")) return Response.json({
        id: mod.releaseId, url: `https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/${mod.releaseId}`, tag_name: mod.tag,
        draft: false, prerelease: false, assets: [{ id: mod.assetId, name: "tinkerglass-mod.zip", state: "uploaded",
          size: mod.archive.length, digest: `sha256:${mod.digest}`, browser_download_url: "https://github.com/owner/tinkerglass-mod-alpha/releases/download/x/tinkerglass-mod.zip" }] });
      if (url.includes("github.com") && url.includes("tinkerglass-mod.zip")) return new Response(mod.archive);
      if (url.endsWith("/attestations") && init?.method === "POST") {
        uploads.push({ url, authorization: new Headers(init.headers).get("authorization") });
        return Response.json({ sha256: mod.digest, bundles: [], githubIds: [], github: null });
      }
      throw new Error(`unexpected request ${url}`);
    };
    const results: { uploaded: boolean }[] = [];
    let lines = 0;
    const out = (_human: string, data?: unknown) => { lines++; if (data) results.push(data as { uploaded: boolean }); };
    const run = (flags: string[]) => main(["mod", "attest", mod.source.url, "--id=alpha", `--tag=${mod.tag}`, `--sha256=${mod.digest}`,
      `--identity-token=${idToken}`, "--json", ...flags], out);
    assert.equal(await run([]), 0);
    assert.deepEqual(uploads.map((upload) => [upload.url.startsWith(proxy), upload.authorization]), [[true, null]], "the public proxy, no token");
    assert.equal(results[0].uploaded, true);
    assert.equal(lines, 1, "with --json the result is the only output");
    assert.equal(await run(["--no-upload"]), 0);
    assert.equal(uploads.length, 1, "--no-upload sends nothing");
    assert.equal(results[1].uploaded, false);
    assert.equal(await run(["--no-upload", `--url=${proxy}`]), 1);
    assert.match((results[2] as unknown as { error: string }).error, /--no-upload.*cannot be used with option.*--url/);
  } finally { globalThis.fetch = originalFetch; }
});
