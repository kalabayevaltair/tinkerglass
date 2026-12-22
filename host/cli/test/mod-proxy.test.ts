import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import proxyContract from "../../../contract/mod-proxy.json" with { type: "json" };
import {
  ATTESTATIONS_WRITE_SCOPE, CACHE_DELETE_SCOPE, createAdminToken, YANKS_WRITE_SCOPE,
  readAdminPublicKey, verifyAdminToken,
} from "../../proxy/src/admin-auth.ts";
import { modProxy } from "../src/proxy-dev.ts";
import { main } from "../src/cli.ts";
import { setProxyEnv } from "../src/web.ts";

const cli = fileURLToPath(new URL("../src/main.ts", import.meta.url));

test("tg mod proxy is registered and validates its options", () => {
  const options = spawnSync(process.execPath, [cli, "mod", "proxy", "--help"], { encoding: "utf8" });
  assert.equal(options.status, 0, options.stderr);
  assert.match(options.stdout, /\$XDG_CACHE_HOME\/tinkerglass\/mods/);
  for (const group of ["token", "yank", "attestation", "drop"]) assert.match(options.stdout, new RegExp(`^  ${group}\\b`, "m"));
  for (const [group, command] of [["yank", "add"], ["attestation", "remove"], ["drop", "variant"]]) {
    const page = spawnSync(process.execPath, [cli, "mod", "proxy", group, "--help"], { encoding: "utf8" });
    assert.match(page.stdout, new RegExp(`^  ${command}\\b`, "m"), `${group} ${command}`);
  }
  const invalid = spawnSync(process.execPath, [cli, "mod", "proxy", "--unexpected", "--json"], { encoding: "utf8" });
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(JSON.parse(invalid.stdout).error, /unknown option '--unexpected'/);
});

test("tg mod proxy token creates a one-hour Ed25519 JWT", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-token-"));
  const keys = generateKeyPairSync("ed25519");
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const keyPath = join(dir, "admin-private.pem");
  writeFileSync(keyPath, privateKey, { mode: 0o600 });
  try {
    const result = spawnSync(process.execPath, [cli, "mod", "proxy", "token", `--key=${keyPath}`, "--json"], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const response = JSON.parse(result.stdout) as { token: string; expiresIn: number; scope: string };
    assert.equal(response.expiresIn, 3600);
    assert.equal(response.scope, "attestations:write");
    const publicKeyObject = readAdminPublicKey(publicKey);
    assert.ok(verifyAdminToken(response.token, publicKeyObject));

    const deleteOnly = spawnSync(process.execPath, [
      cli, "mod", "proxy", "token", `--key=${keyPath}`, `--scope=${CACHE_DELETE_SCOPE}`, "--json",
    ], { encoding: "utf8" });
    assert.equal(deleteOnly.status, 0, deleteOnly.stderr);
    const deleteResponse = JSON.parse(deleteOnly.stdout) as { token: string; scope: string };
    assert.equal(deleteResponse.scope, CACHE_DELETE_SCOPE);
    assert.ok(verifyAdminToken(deleteResponse.token, publicKeyObject, Date.now(), CACHE_DELETE_SCOPE));
    assert.ok(!verifyAdminToken(deleteResponse.token, publicKeyObject));

    const yankOnly = spawnSync(process.execPath, [
      cli, "mod", "proxy", "token", `--key=${keyPath}`, `--scope=${YANKS_WRITE_SCOPE}`, "--json",
    ], { encoding: "utf8" });
    assert.equal(yankOnly.status, 0, yankOnly.stderr);
    const yankResponse = JSON.parse(yankOnly.stdout) as { token: string; scope: string };
    assert.equal(yankResponse.scope, YANKS_WRITE_SCOPE);
    assert.ok(verifyAdminToken(yankResponse.token, publicKeyObject, Date.now(), YANKS_WRITE_SCOPE));
    assert.ok(!verifyAdminToken(yankResponse.token, publicKeyObject));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("proxy admin commands use scoped JWTs and send matching requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-admin-"));
  const keys = generateKeyPairSync("ed25519");
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const keyPath = join(dir, "admin-private.pem");
  const bundlePath = join(dir, "bundle.json");
  writeFileSync(keyPath, privateKey, { mode: 0o600 });
  writeFileSync(bundlePath, JSON.stringify({ bundle: true }));
  const requests: { method?: string; url?: string; authorization?: string; body: string }[] = [];
  const originalFetch = globalThis.fetch;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
      if (req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(204);
        res.end();
      }
    });
  });
  try {
    globalThis.fetch = (input, init) => {
      assert.ok(init?.signal instanceof AbortSignal, "admin requests have a deadline");
      return originalFetch(input, init);
    };
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/mounted/`;
    const publicKeyObject = readAdminPublicKey(publicKey);
    const sha256 = "a".repeat(64);
    const shared = {
      url, repo: "owner/repo", tag: "v1.2.3", mod: "example", sha256,
    };
    const argv = (name: string, flags: Record<string, string | true>) => [
      ...name.split(" "), ...Object.entries(flags).map(([key, value]) => value === true ? `--${key}` : `--${key}=${value}`), "--json",
    ];
    const invoke = async (name: string, flags: Record<string, string | true>) => {
      assert.equal(await main(argv(name, flags), () => {}), 0);
    };
    const verifyScope = (index: number, scope: typeof ATTESTATIONS_WRITE_SCOPE | typeof CACHE_DELETE_SCOPE | typeof YANKS_WRITE_SCOPE) => {
      const token = requests[index]?.authorization?.replace(/^Bearer /, "");
      assert.ok(token);
      assert.ok(verifyAdminToken(token, publicKeyObject, Date.now(), scope));
    };

    await invoke("mod proxy yank add", { ...shared, key: keyPath, reason: "superseded" });
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.url, `/mounted/repos/github.com/owner/repo/-/releases/v1.2.3/mods/example/variants/${sha256}/yank`);
    assert.deepEqual(JSON.parse(requests[0]?.body ?? ""), { reason: "superseded" });
    verifyScope(0, YANKS_WRITE_SCOPE);

    const yanksToken = createAdminToken(privateKey, Date.now(), 300, [YANKS_WRITE_SCOPE]);
    await invoke("mod proxy yank remove", { ...shared, token: yanksToken });
    assert.equal(requests[1]?.method, "DELETE");
    assert.equal(requests[1]?.url, `/mounted/repos/github.com/owner/repo/-/releases/v1.2.3/mods/example/variants/${sha256}/yank`);
    verifyScope(1, YANKS_WRITE_SCOPE);

    const attestationToken = createAdminToken(privateKey, Date.now(), 300, [ATTESTATIONS_WRITE_SCOPE]);
    await invoke("mod proxy attestation add", { ...shared, token: attestationToken, bundle: bundlePath });
    assert.equal(requests[2]?.method, "POST");
    assert.deepEqual(JSON.parse(requests[2]?.body ?? ""), { bundle: true });
    verifyScope(2, ATTESTATIONS_WRITE_SCOPE);

    await invoke("mod proxy attestation remove", { ...shared, key: keyPath });
    assert.equal(requests[3]?.method, "DELETE");
    assert.equal(requests[3]?.url, `/mounted/repos/github.com/owner/repo/-/releases/v1.2.3/mods/example/variants/${sha256}/attestations`);
    verifyScope(3, CACHE_DELETE_SCOPE);
    await invoke("mod proxy attestation remove", { ...shared, key: keyPath, "log-index": "123" });
    assert.equal(requests[4]?.url, `/mounted/repos/github.com/owner/repo/-/releases/v1.2.3/mods/example/variants/${sha256}/attestations?log-index=123`);
    const failures: string[] = [];
    assert.equal(await main(argv("mod proxy attestation remove", { ...shared, key: keyPath, "log-index": "x" }), (human) => failures.push(human)), 1);
    assert.match(failures[0], /--log-index/);

    const deleteToken = createAdminToken(privateKey, Date.now(), 300, [CACHE_DELETE_SCOPE]);
    await invoke("mod proxy drop repo", { url, repo: "owner/repo", token: deleteToken });
    await invoke("mod proxy drop release", { url, repo: "owner/repo", tag: "v1.2.3", key: keyPath });
    await invoke("mod proxy drop mod", { url, repo: "owner/repo", tag: "v1.2.3", mod: "example", token: deleteToken });
    await invoke("mod proxy drop variant", { ...shared, key: keyPath });
    assert.deepEqual(requests.slice(5).map(({ method, url: path }) => [method, path]), [
      ["DELETE", "/mounted/repos/github.com/owner/repo"],
      ["DELETE", "/mounted/repos/github.com/owner/repo/-/releases/v1.2.3"],
      ["DELETE", "/mounted/repos/github.com/owner/repo/-/releases/v1.2.3/mods/example"],
      ["DELETE", `/mounted/repos/github.com/owner/repo/-/releases/v1.2.3/mods/example/variants/${sha256}`],
    ]);
    verifyScope(4, CACHE_DELETE_SCOPE);
    verifyScope(5, CACHE_DELETE_SCOPE);
    verifyScope(6, CACHE_DELETE_SCOPE);
    verifyScope(7, CACHE_DELETE_SCOPE);
    verifyScope(8, CACHE_DELETE_SCOPE);

    const child = spawn(process.execPath, [
      cli, "mod", "proxy", "drop", "repo", `--url=${url}`, `--token=${deleteToken}`,
      "--repo=owner/repo", "--json",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const [code] = await once(child, "close") as [number | null];
    assert.equal(code, 0, stderr);
    assert.equal(JSON.parse(stdout).ok, true);
    assert.equal(requests[9]?.url, "/mounted/repos/github.com/owner/repo");

    const destinations: string[] = [];
    globalThis.fetch = async (input) => {
      destinations.push(String(input));
      return new Response(null, { status: 204 });
    };
    const origin = new URL(url).origin;
    await invoke("mod proxy drop repo", { url: `${origin}//evil/`, repo: "owner/repo", token: deleteToken });
    assert.equal(new URL(destinations[0]).origin, origin);
    assert.equal(new URL(destinations[0]).pathname, "//evil/repos/github.com/owner/repo");
    await invoke("mod proxy drop repo", { repo: "owner/repo", token: deleteToken });
    assert.equal(destinations[1], "https://api.tinkerglass.org/repos/github.com/owner/repo");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tg web uses the public proxy unless --local-proxy asks for one", () => {
  const env: NodeJS.ProcessEnv = { TG_MOD_PROXY_LOCAL: "1" };
  setProxyEnv({}, env);
  assert.deepEqual(env, { VITE_TG_MOD_PROXY: proxyContract.public_url });
  const own: NodeJS.ProcessEnv = { VITE_TG_MOD_PROXY: "http://127.0.0.1:9000" };
  setProxyEnv({}, own);
  assert.equal(own.VITE_TG_MOD_PROXY, "http://127.0.0.1:9000");
  const local: NodeJS.ProcessEnv = {};
  setProxyEnv({ localProxy: true, proxyPort: 9001, proxyDir: "/x/mods" }, local);
  assert.deepEqual(local, { TG_MOD_PROXY_LOCAL: "1", TG_MOD_PROXY_PORT: "9001", TG_MOD_PROXY_DIR: resolve("/x/mods") });
  for (const [args, error] of [
    [["--proxy-port=9001"], /--proxy-port needs --local-proxy/],
    [["--proxy-config=p.json"], /--proxy-config needs --local-proxy/],
    [["--local-proxy", "--build"], /--local-proxy.*cannot be used with option.*--build/],
    [["--local-proxy", "--pr=1"], /--local-proxy.*cannot be used with option.*--pr/],
  ] as const) {
    const r = spawnSync(process.execPath, [cli, "web", ...args, "--json"], { encoding: "utf8" });
    assert.equal(r.status, 1, r.stderr);
    assert.match(JSON.parse(r.stdout).error, error);
  }
});

test("the dev server starts a mod proxy only when TG_MOD_PROXY_LOCAL=1", async () => {
  const keys = ["TG_MOD_PROXY_LOCAL", "TG_MOD_PROXY_PORT", "TG_MOD_PROXY_DIR"];
  const saved = keys.map((k) => process.env[k]);
  const dir = mkdtempSync(join(tmpdir(), "tg-proxy-dev-"));
  const server = () => {
    const s = { listen: async () => s, config: { env: {} as Record<string, string> } };
    return s;
  };
  try {
    delete process.env.TG_MOD_PROXY_LOCAL;
    const plain = server();
    const listen = plain.listen;
    (modProxy().configureServer as unknown as (s: unknown) => void)(plain);
    assert.equal(plain.listen, listen);
    Object.assign(process.env, { TG_MOD_PROXY_LOCAL: "1", TG_MOD_PROXY_PORT: "0", TG_MOD_PROXY_DIR: dir });
    const plugin = modProxy();
    const local = server();
    (plugin.configureServer as unknown as (s: unknown) => void)(local);
    await local.listen();
    assert.match(local.config.env.VITE_TG_MOD_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/);
    await (plugin.closeBundle as unknown as () => Promise<void>)();
  } finally {
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    rmSync(dir, { recursive: true, force: true });
  }
});
