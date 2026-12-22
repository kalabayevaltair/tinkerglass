// The npm package (host/release/pack-npm.mjs): the compiled CLI beside the site of its version, run away from
// the checkout the way `npm i -g tinkerglass` leaves it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUNDLE_SCHEMA, writeBundle } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";
import { embeddedBundle } from "../src/packaged.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "tg-pack-npm-"));
after(() => rmSync(work, { recursive: true, force: true }));
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;

function site(bundleVersion: string, others: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(work, "site-"));
  mkdirSync(join(dir, "bundle"));
  mkdirSync(join(dir, "app"));
  writeFileSync(join(dir, "index.html"), "<h1>site</h1>");
  writeFileSync(join(dir, "app/index.html"), "<h1>app</h1>");
  const bundle = (v: string) => writeBundle({ schema: BUNDLE_SCHEMA, name: "tinkerglass", version: v, sdk: device.sdk, runtime: { files: [] }, mods: [] }, new Map());
  writeFileSync(join(dir, "bundle/tinkerglass.zip"), bundle(bundleVersion));
  for (const [platform, v] of Object.entries(others)) writeFileSync(join(dir, `bundle/tinkerglass-${platform}.zip`), bundle(v));
  return dir;
}

function pack(siteDir: string) {
  const out = mkdtempSync(join(work, "pkg-"));
  const r = spawnSync(process.execPath, [join(root, "host/release/pack-npm.mjs"), `--site=${siteDir}`, `--out=${out}`], { cwd: root, encoding: "utf8" });
  return { out, ...r };
}

const tg = (pkg: string, ...args: string[]) =>
  spawnSync(process.execPath, [join(pkg, "dist/tg.js"), ...args], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, NODE_PATH: "" } });

test("the package holds the compiled CLI, the site and the notices, at the bundle's version", () => {
  const r = pack(site(`${version}-dev-abc12345`));
  assert.equal(r.status, 0, r.stderr);
  const pkg = JSON.parse(readFileSync(join(r.out, "package.json"), "utf8"));
  assert.equal(pkg.name, "tinkerglass");
  assert.equal(pkg.version, `${version}-dev-abc12345`);
  assert.deepEqual(pkg.bin, { tg: "dist/tg.js" });
  assert.equal(pkg.publishConfig.provenance, true);
  assert.deepEqual(Object.keys(pkg.optionalDependencies).sort(), ["koffi", "usb"]);
  assert.equal(pkg.dependencies, undefined);
  for (const f of ["dist/tg.js", "site/index.html", "site/bundle/tinkerglass.zip", "LICENSE", "NOTICE", "THIRD-PARTY-NOTICES", "README.md"])
    assert.ok(existsSync(join(r.out, f)), f);
  const js = readFileSync(join(r.out, "dist/tg.js"), "utf8");
  assert.ok(js.startsWith("#!/usr/bin/env node\n"));
  assert.match(js, /from "usb"|import\("usb"\)/);   // native: installed beside it, not bundled
  assert.ok(!/from "vite"|from "@sveltejs\/vite-plugin-svelte"/.test(js), "no vite at start-up");
});

test("every bundle of the site must be of the one version", () => {
  const r = pack(site(version, { zv300: `${version}-dev-other` }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /different versions/);
  assert.equal(pack(site(version, { zv300: version })).status, 0);
  assert.equal(pack(site(version, { zv300: "0.0.1" })).status, 1);
});

test("a bundle of another version than package.json's is refused", () => {
  const r = pack(site("0.0.1"));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is a bundle of tinkerglass 0\.0\.1/);
  const bare = mkdtempSync(join(work, "bare-"));
  assert.match(pack(bare).stderr, /is no built site with a bundle/);
});

test("the compiled CLI runs away from the checkout, and refuses what needs one", () => {
  const { out } = pack(site(version));
  assert.match(tg(out, "--help").stdout, /^Usage: tg /);
  const doctor = tg(out, "doctor", "--json");
  assert.match(doctor.stdout, /"dependencies"/);
  // Node 24.11 (the CI container) says "SQLite is experimental" on stderr: only git's complaint is meant
  assert.doesNotMatch(doctor.stderr, /fatal|not a git repository/, "no git noise away from a checkout");
  for (const args of [["dev", "build"], ["web", "--build"], ["web", "--bundle=x.zip"], ["dev", "proto"], ["dev", "test"], ["dev", "check"]]) {
    const r = tg(out, ...args, "--json");
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stdout, /needs a checkout/, args.join(" "));
  }
  assert.match(tg(out, "web", "--port=abc", "--json").stdout, /--port.*must be an integer/);
  assert.equal(tg(out, "self-update").status, 2);   // gone: `npm i -g tinkerglass@latest`
});

test("tg web serves the site the package carries", async () => {
  const { out } = pack(site(version));
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
  const child = spawn(process.execPath, [join(out, "dist/tg.js"), "web", `--port=${port}`], { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
  try {
    let text = "";
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (d: Buffer) => { text += d; if (text.includes("Ctrl-C")) resolve(); });
      child.once("exit", () => reject(new Error(`exited: ${text}`)));
      setTimeout(() => reject(new Error(`no start: ${text}`)), 15000).unref();
    });
    assert.match(text, new RegExp(`tinkerglass ${version.replace(/\./g, "\\.")} at http://localhost:${port}/app/`));
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "<h1>site</h1>");
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/bundle/tinkerglass.zip`)).status, 200);
  } finally { child.kill("SIGINT"); }
});

test("the bundle of a package is the one in its site for these goggles", async () => {
  const dir = site("0.5.0", { zv300: "0.5.0" });
  const platform = device.platform;
  await assert.rejects(embeddedBundle(mkdtempSync(join(work, "empty-")), platform), /has no bundle for/);
  const root2 = mkdtempSync(join(work, "root-"));
  mkdirSync(join(root2, "site/bundle"), { recursive: true });
  for (const f of ["tinkerglass.zip", "tinkerglass-zv300.zip"]) writeFileSync(join(root2, "site/bundle", f), readFileSync(join(dir, "bundle", f)));
  const ok = await embeddedBundle(root2, platform);
  assert.equal(ok.meta.version, "0.5.0");
  assert.equal(ok.source, "official");
  await assert.rejects(embeddedBundle(root2, "zv999"), /has no bundle for zv999/);
});
