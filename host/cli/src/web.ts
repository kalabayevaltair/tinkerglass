// tg web — the one command to try a branch: bundle the working tree (or this
// commit's CI bundle when there is no NDK) into the site and start it.
// --build writes the static site instead (what CI deploys).
// --pr=<n> serves the site CI built for a pull request, unchanged, on a
// localhost port of its own (WebUSB grants and the stored ADB key are per
// origin, so a PR never shares them with your own dev server).
// The app talks to the public mod proxy unless --local-proxy starts one with
// the dev server (host/cli/src/proxy-dev.ts).
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, relative, sep } from "node:path";
import { promisify } from "node:util";
import { bundleFileName, readBundle } from "../../core/src/bundle.ts";
import { device, KNOWN_PLATFORMS, platformName, targetPlatform } from "../../core/src/contract.ts";
import proxyContract from "../../../contract/mod-proxy.json" with { type: "json" };
import { isCore } from "../../core/src/mod/manifest.ts";
import { build, findNdk, localBuildModDirs, selectBuildMods } from "./build.ts";
import { headCiBundle } from "./ci.ts";
import { watchLocalMods } from "./local-watch.ts";
import { proxyDirOptions, proxyOptions, type ProxyOpts } from "./proxy-options.ts";
import { embeddedSite } from "./packaged.ts";
import { act, allowEmpty, csv, ghRepo, INSTALLED, int, packageVersion, program, requireCheckout, ROOT } from "./registry.ts";
import { InvalidArgumentError, Option } from "commander";

const WEB = join(ROOT, "host/web");

export function selectedLocalMods(root: string) {
  const localDirs = new Set(localBuildModDirs(root));
  return selectBuildMods(root, {}).filter(({ dir }) => localDirs.has(dir))
    .map((mod) => ({ ...mod, directory: relative(join(root, "mods-external"), mod.dir) }));
}

export function devServerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, NODE_ENV: "development" };
}

export function launchVite(env: NodeJS.ProcessEnv): ChildProcess {
  const vite = join(ROOT, "node_modules/vite/bin/vite.js");
  return spawn(process.execPath, [vite, "dev", "--open", "/app/"], { cwd: WEB, env, stdio: "inherit" });
}

async function serveLocalMods(dirs: string[], env: NodeJS.ProcessEnv, out: (s: string) => void, experimental: boolean, platform: string): Promise<number> {
  const updateLocalIds = () => {
    const mods = selectedLocalMods(ROOT);
    env.VITE_TG_LOCAL_MODS = JSON.stringify(mods.map(({ manifest, directory }) => ({ id: manifest.id, directory })));
    env.TG_LIVE_PANEL_MODS = JSON.stringify(mods.map(({ manifest, dir }) => ({ id: manifest.id, dir, panel: manifest.web?.panel })));
  };
  updateLocalIds();
  const tmp = mkdtempSync(join(tmpdir(), "tg-local-mods-"));
  env.TG_LIVE_BUNDLE_DIR = tmp;
  env.TG_PLATFORM = platform;   // for the rebuilds
  writeFileSync(join(tmp, "changed"), "initial");
  writeFileSync(join(tmp, "ready"), "initial");
  copyFileSync(join(WEB, "static/bundle", bundleFileName(platform)), join(tmp, "bundle.zip"));
  const controller = new AbortController();
  const vite = join(ROOT, "node_modules/vite/bin/vite.js");
  let stopping = false, restarting = false;
  let child = launchVite(env);
  let active: Promise<void> = Promise.resolve();
  let finish: (code: number) => void = () => { };
  const ended = new Promise<number>((resolve) => { finish = resolve; });
  const monitor = () => {
    child.once("error", (error) => { out(`dev server failed: ${error.message}`); finish(1); });
    child.once("exit", (code) => { if (!restarting && !stopping) finish(code ?? 1); });
  };
  monitor();
  let closeWatch: () => void;
  try {
    closeWatch = watchLocalMods(dirs, (webOnly) => {
      active = (async () => {
        const revision = readFileSync(join(tmp, "changed"), "utf8");
        out("local mod changed; rebuilding…");
        try {
          const { stdout } = await promisify(execFile)(process.execPath, [
            join(ROOT, "bin/tg.js"), "dev", "build", "--json", `--out=${tmp}`,
            ...(experimental ? ["--experimental"] : []),
          ], { cwd: ROOT, env, signal: controller.signal, maxBuffer: 2 * 1024 * 1024 });
          const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { ok?: boolean; zip?: string; error?: string };
          if (!result.ok || !result.zip) throw new Error(result.error ?? "local mod build returned no bundle");
          updateLocalIds();
          if (stopping) return;
          if (webOnly) {
            copyFileSync(join(ROOT, result.zip), join(tmp, "bundle.zip"));
            writeFileSync(join(tmp, "ready"), revision);
            out("local mod bundle rebuilt; preview again to use it");
            return;
          }
          restarting = true;
          if (child.exitCode === null && child.signalCode === null) {
            const exited = once(child, "exit");
            if (!child.kill("SIGTERM")) throw new Error("could not stop dev server for reload");
            await exited;
          }
          if (stopping) return;
          copyFileSync(join(ROOT, result.zip), join(WEB, "static/bundle", bundleFileName(platform)));
          copyFileSync(join(ROOT, result.zip), join(tmp, "bundle.zip"));
          writeFileSync(join(tmp, "ready"), revision);
          child = spawn(process.execPath, [vite, "dev"], { cwd: WEB, env, stdio: "inherit" });
          restarting = false;
          monitor();
          out("local mod bundle rebuilt; reload the app to use it");
        } catch (error) {
          if (!stopping) {
            const e = error as Error & { stdout?: string; stderr?: string };
            writeFileSync(join(tmp, "failure"), JSON.stringify({ revision, message: e.stdout?.trim() || e.stderr?.trim() || e.message }));
          }
          throw error;
        }
      })();
      return active;
    }, (error) => {
      if (!stopping) {
        const e = error as Error & { stdout?: string; stderr?: string };
        out(`local mod rebuild/watch failed: ${e.stdout?.trim() || e.stderr?.trim() || e.message}`);
        if (restarting) finish(1);
      }
    }, (error) => {
      out(`local mod watcher failed: ${error instanceof Error ? error.message : String(error)}`);
      finish(1);
    });
  } catch (error) {
    child.kill("SIGTERM");
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
  const interrupt = () => finish(0);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try { return await ended; }
  finally {
    stopping = true;
    closeWatch();
    controller.abort();
    const exited = child.exitCode === null && child.signalCode === null ? once(child, "exit") : null;
    if (exited) child.kill("SIGTERM");
    await active.catch(() => { });
    if (exited) await exited;
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Put the bundles into the site, each under its platform's name, instead of those there. */
async function placeBundles(zips: string[], coreOnly: boolean): Promise<void> {
  const dir = join(WEB, "static/bundle"), files = new Map<string, Uint8Array>();
  for (const zip of zips) {
    const data = new Uint8Array(readFileSync(zip)), bundle = await readBundle(data, "local");
    if (coreOnly && bundle.meta.mods.some(({ manifest }) => !isCore(manifest.id)))
      throw new Error("static sites require a core-only bundle; build one with tg dev build --core-only");
    const name = bundleFileName(bundle.meta.platform ?? device.platform);
    if (files.has(name)) throw new Error(`two bundles for ${bundle.meta.platform ?? device.platform}`);
    files.set(name, data);
  }
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) if (/^tinkerglass(-\w+)?\.zip$/.test(f)) rmSync(join(dir, f));
  for (const [name, data] of files) writeFileSync(join(dir, name), data);
}

/** Download an artifact of the newest successful CI run of a PR into a temp dir. */
function prArtifact(pr: string, name: string, repo: string[]): { dir: string; sha: string } {
  const sha = execFileSync("gh", ["pr", "view", pr, ...repo, "--json", "headRefOid", "-q", ".headRefOid"]).toString().trim();
  const runs = JSON.parse(execFileSync("gh", ["run", "list", ...repo, "--commit", sha, "--workflow", "ci.yml",
    "--json", "databaseId,conclusion,event"]).toString()) as { databaseId: number; conclusion: string; event: string }[];
  // the pull_request run labels its site as a preview ("Try" first, journal says which PR)
  const ok = runs.filter((r) => r.conclusion === "success");
  const run = ok.find((r) => r.event === "pull_request") ?? ok[0];
  if (!run) throw new Error(`no successful CI run for PR #${pr} (${sha.slice(0, 8)}) yet`);
  const dir = mkdtempSync(join(tmpdir(), `tg-pr${pr}-`));
  execFileSync("gh", ["run", "download", String(run.databaseId), ...repo, "-n", name, "-D", dir]);
  return { dir, sha };
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".zip": "application/zip", ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

/** Minimal static server for a prerendered SvelteKit site. */
export function staticServer(dir: string) {
  const root = normalize(dir + sep);
  return createServer((req, res) => {
    let url: string;
    try { url = decodeURIComponent((req.url ?? "/").split("?")[0]); }
    catch { res.writeHead(400).end("bad request"); return; }
    let p = normalize(join(root, url));
    if (!p.startsWith(root)) { res.writeHead(403).end(); return; }
    if (existsSync(p) && statSync(p).isDirectory()) p = join(p, "index.html");
    if (!existsSync(p) && existsSync(`${p}.html`)) p = `${p}.html`;
    if (!existsSync(p) && /^\/mod\/(?:local(?:\/[^/]+)?|installed\/[^/]+|[^/]*\.[^/]+\/[^/]+\/[^/]+(?:\/[^/]+)?)\/?$/.test(url)) p = join(root, "fallback.html");
    if (!existsSync(p)) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "content-type": TYPES[extname(p)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(p));
  });
}

/** Serves `dir` until Ctrl-C; `ready` runs once the port is bound, and a failure to bind (port taken) rejects. */
export function serveStatic(dir: string, port: number, ready: () => void): Promise<number> {
  const server = staticServer(dir);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", ready);
    process.on("SIGINT", () => { server.close(); resolve(0); });
  });
}

export interface WebOpts extends ProxyOpts {
  bundle?: string[];
  platform?: string[];
  build?: boolean;
  base?: string;
  experimental?: boolean;
  pr?: number;
  repo?: string;
  port?: number;
  localProxy?: boolean;
  sourcePr?: string;
}

/** Point the app at the public mod proxy (or VITE_TG_MOD_PROXY), or with --local-proxy at one the dev server starts. */
export function setProxyEnv(opts: ProxyOpts & { localProxy?: boolean }, env: NodeJS.ProcessEnv) {
  const given = (["proxyPort", "proxyDir", "proxyConfig"] as const).find((k) => opts[k] !== undefined);
  if (!opts.localProxy) {
    if (given) throw new Error(`--${given.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} needs --local-proxy`);
    delete env.TG_MOD_PROXY_LOCAL;
    env.VITE_TG_MOD_PROXY ||= proxyContract.public_url;
    return;
  }
  const o = proxyOptions(opts);
  env.TG_MOD_PROXY_LOCAL = "1";
  env.TG_MOD_PROXY_PORT = String(o.port);
  if (o.dir) env.TG_MOD_PROXY_DIR = o.dir;
  if (o.configFile) env.TG_MOD_PROXY_CONFIG = o.configFile;
}

function platformIds(value: string, previous: string[] = []): string[] {
  const ids = csv(value, previous);
  const unknown = ids.find((id) => !KNOWN_PLATFORMS.includes(id));
  if (unknown) throw new InvalidArgumentError(`unknown platform ${unknown}; known: ${KNOWN_PLATFORMS.join(", ")}`);
  return ids;
}

const web = program.command("web").description("start the web app with this tree's mods; an installed copy, without a checkout, serves the site it carries. The app uses the public mod proxy, or with --local-proxy one the dev server runs")
  .addOption(new Option("--bundle <zips>", "serve these built bundles (comma-separated) instead of building").argParser(csv).conflicts("platform"))
  .addOption(new Option("--platform <ids>", "build for each of these goggles, e.g. zv902,zv300 (comma-separated)").argParser(platformIds).conflicts("bundle"))
  .option("--build", "write the static site (host/web/build) instead of starting a server")
  .addOption(allowEmpty(new Option("--base <path>", "base path of the static site")))
  .option("--experimental", "include experimental mods")
  .addOption(new Option("--pr <n>", "serve the site CI built for this pull request, on a port of its own").argParser(int(1)))
  .option("--repo <owner/name>", "repository of --pr")
  .addOption(new Option("--port <n>", "port of the installed site (default 5199)").argParser(int(1, 65535)))
  .addOption(new Option("--local-proxy", "run a mod proxy with the dev server").conflicts(["build", "pr"]))
  .addOption(new Option("--source-pr <n>", "label the build as a preview of this pull request").hideHelp());
proxyDirOptions(web, { port: true });
web.action(act<WebOpts>(async ({ opts, out, json }) => {
    let env = { ...process.env };
    if (INSTALLED && opts.pr === undefined) {
      const needs = (["build", "bundle", "platform", "base", "experimental", "localProxy"] as const).find((k) => opts[k] !== undefined);
      if (needs) requireCheckout(`tg web --${needs === "localProxy" ? "local-proxy" : needs}`);
      // the site of this package's version, as released; 5199 is also the port of the release zip's own server
      const port = opts.port ?? 5199;
      const site = embeddedSite(ROOT);
      if (!existsSync(join(site, "index.html"))) throw new Error(`this tinkerglass package has no site (${site}): reinstall it with npm i -g tinkerglass`);
      const url = `http://localhost:${port}/app/`, version = packageVersion();
      return await serveStatic(site, port, () => out(`tinkerglass ${version} at ${url} ; Ctrl-C to stop`, { ok: true, url, version }));
    }
    setProxyEnv(opts, env);
    const staticBuild = !!opts.build;
    const modsRoot = join(ROOT, "mods-external");
    const ndk = !!findNdk();
    const found = staticBuild || opts.bundle || opts.pr !== undefined ? [] : localBuildModDirs(ROOT);
    if (found.length && !ndk) out("no Android NDK: local mods in ./mods-external are not built");
    const localMods = ndk ? found : [];
    const dirs = localMods.length ? [modsRoot] : [];
    if (opts.pr !== undefined) {
      const pr = String(opts.pr);
      const repo = ghRepo(opts.repo);
      out(`downloading the site CI built for PR #${pr}…`);
      const { dir, sha } = prArtifact(pr, "site", repo);
      const port = 20000 + (Number(pr) % 10000);
      const ready = () => out(`PR #${pr} (${sha.slice(0, 8)}) at http://localhost:${port}/app/ — its own origin; Ctrl-C to stop`,
        { ok: true, url: `http://localhost:${port}/app/`, sha });
      try { return await serveStatic(dir, port, ready); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    const zips = [...(opts.bundle ?? [])], platforms = [...(opts.platform ?? [])];
    if (!platforms.length) platforms.push(targetPlatform());
    if (!zips.length) {
      if (ndk) {
        out("building the mods…");
        for (const platform of platforms) zips.push(join(ROOT, (await build(ROOT, { platform, coreOnly: staticBuild, experimental: !!opts.experimental, log: json ? undefined : (s) => out(`  ${s}`) })).zip));
      } else {
        out("no Android NDK: using the CI bundle of this commit…");
        for (const platform of platforms) zips.push(headCiBundle(ROOT, undefined, platform).zip);
      }
    }
    await placeBundles(zips, staticBuild);

    if (opts.base !== undefined) env.TG_BASE = opts.base;
    if (opts.sourcePr !== undefined) { env.VITE_TG_SOURCE = "preview"; env.VITE_TG_PR = opts.sourcePr; }
    // vite's own entry through this Node (node_modules/.bin/vite is a shell script, vite.cmd on Windows)
    const vite = [join(ROOT, "node_modules/vite/bin/vite.js")];
    if (staticBuild) {
      rmSync(join(WEB, "build"), { recursive: true, force: true });
      execFileSync(process.execPath, [...vite, "build"], { cwd: WEB, env, stdio: json ? "ignore" : "inherit" });
      out("static site in host/web/build", { ok: true, dir: "host/web/build" });
      return 0;
    }
    env = devServerEnv(env);
    out("starting http://localhost:5173/app/ (WebUSB works on localhost); Ctrl-C to stop");
    if (localMods.length && !opts.bundle) return await serveLocalMods(dirs, env, (s) => out(s), !!opts.experimental, platforms[0]);
    const p = launchVite(env);
    return await new Promise<number>((res) => {
      p.once("error", (error) => { out(`dev server failed: ${error.message}`); res(1); });
      p.once("exit", (code, signal) => res(code ?? (signal === "SIGINT" ? 0 : 1)));
    });
}));
