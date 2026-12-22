import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import proxyContract from "../../../contract/mod-proxy.json" with { type: "json" };
import { device } from "../../core/src/contract.ts";
import { isModArchiveName, isStableTag, readModRelease, type ModRelease } from "../../core/src/mod/release.ts";
import { githubModSource, ModRepositoryError, requireGitHubModTopic, type ModSource } from "../../core/src/mod/source.ts";
import { assessBundle, TRUST_POLICY } from "../../core/src/mod/trust.ts";
import { JSON_LIMIT, makeForge, type Forge } from "../../proxy/src/forge.ts";
import { act, mod } from "./registry.ts";

export type CheckStatus = "pass" | "fail" | "warn" | "skip";

export interface Check {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
}

export interface ReviewedArchive {
  name: string;
  size: number;
  sha256: string;
  mod?: string;
  version?: string;
  /** what the verified provenance attestation of this archive says; each archive is attested on its own */
  commit?: string;
  signer?: string;
  runUrl?: string;
}

export interface Review {
  ok: boolean;
  source: string;
  tag: string;
  checks: Check[];
  archives: ReviewedArchive[];
}

export interface ReviewDeps {
  get: Forge["get"];
  attestations: Forge["attestations"];
  assess?: typeof assessBundle;
}

const TITLES: Record<string, string> = {
  topic: "Repository topic",
  release: "Release",
  assets: "Release archives",
  size: "Archive size",
  valid: "Archive contents",
  provenance: "Build provenance",
  "build-workflow": "Build workflow",
};

const API = "https://api.github.com";
const MAX_BYTES = device.limits.ram_bytes;
const SHARED_WORKFLOW = `https://github.com/${TRUST_POLICY.org}/tinkerglass/.github/workflows/mod-release.yml@`;

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const mib = (bytes: number) => `${(bytes / 1048576).toFixed(2)} MiB`;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

interface Asset {
  id: number;
  name: string;
  size: number;
  digest?: string;
}

interface Archive extends Asset {
  bytes: Uint8Array;
  sha256: string;
  release?: ModRelease;
  provenance?: { commit?: string; signer?: string; runUrl?: string };
}

/** Everything the marketplace requires of a mod release, with the same functions it uses; nothing in the archive is executed. */
export async function reviewModRelease(
  source: ModSource, tag: string, deps: ReviewDeps,
): Promise<{ review: Review; releases: { name: string; release: ModRelease }[] }> {
  const path = `${source.owner}/${source.repo}`;
  const results = new Map<string, Check>();
  const set = (id: string, status: CheckStatus, detail: string) => { results.set(id, { id, title: TITLES[id], status, detail }); };
  const skip = (ids: string[], why: string) => { for (const id of ids) if (!results.has(id)) set(id, "skip", why); };
  const assess = deps.assess ?? assessBundle;
  const review: Review = { ok: false, source: source.url, tag, checks: [], archives: [] };
  const releases: { name: string; release: ModRelease }[] = [];

  const json = async (url: string): Promise<{ status: number; body?: unknown }> => {
    const res = await deps.get(url, "application/vnd.github+json", JSON_LIMIT, 502);
    if (res.status !== 200) return { status: res.status };
    return { status: 200, body: JSON.parse(new TextDecoder().decode(res.body)) as unknown };
  };

  try {
    const repository = await json(`${API}/repos/${path}`);
    if (repository.status !== 200) set("topic", "fail", repository.status === 404 ? "repository not found" : `GitHub answered HTTP ${repository.status}`);
    else {
      try { requireGitHubModTopic(repository.body, source.url); set("topic", "pass", 'has the "tinkerglass-mod" topic'); }
      catch (error) {
        if (!(error instanceof ModRepositoryError)) throw error;
        set("topic", "fail", 'add the "tinkerglass-mod" topic in the repository\'s About settings');
      }
    }
  } catch (error) { set("topic", "fail", message(error)); }

  const later = ["assets", "size", "valid", "provenance", "build-workflow"];
  let assets: Asset[] = [];
  try {
    const found = await json(`${API}/repos/${path}/releases/tags/${encodeURIComponent(tag)}`);
    const release = found.body;
    if (found.status !== 200) {
      set("release", "fail", found.status === 404 ? `no published release for tag ${tag}` : `GitHub answered HTTP ${found.status}`);
    } else if (!record(release) || typeof release.url !== "string" || typeof release.tag_name !== "string" ||
        !Number.isSafeInteger(release.id) || !Array.isArray(release.assets) ||
        typeof release.draft !== "boolean" || typeof release.prerelease !== "boolean") {
      set("release", "fail", "GitHub sent an invalid release response");
    } else {
      const url = new URL(release.url);
      const identity = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/releases\/([0-9]+)$/);
      if (url.origin !== API || url.search || url.hash || !identity || identity[2] !== String(release.id))
        set("release", "fail", "invalid release identity");
      else if (identity[1].toLowerCase() !== path) set("release", "fail", `the repository moved to ${identity[1]}; review it there`);
      else if (release.draft || release.prerelease) set("release", "fail", `${tag} is a ${release.draft ? "draft" : "prerelease"}; only stable releases are accepted`);
      else if (release.tag_name !== tag || !isStableTag(tag)) set("release", "fail", `${tag} is not a stable SemVer tag such as v1.2.3`);
      else {
        set("release", "pass", `${tag}, release ${release.id}`);
        const named = release.assets.filter((a) => record(a) && typeof a.name === "string" && isModArchiveName(a.name));
        const seen = new Set<string>();
        const ids = new Set<number>();
        const problems: string[] = [];
        for (const a of named) {
          const name = String((a as { name: unknown }).name);
          const value = a as Record<string, unknown>;
          if (value.state !== "uploaded" || !Number.isSafeInteger(value.id)) problems.push(`${name} is not uploaded`);
          else if (seen.has(name) || ids.has(value.id as number)) problems.push(`${name} is listed twice`);
          else if (typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0) problems.push(`${name} has no valid size`);
          else {
            seen.add(name);
            ids.add(value.id as number);
            assets.push({
              id: value.id as number, name, size: value.size,
              ...(typeof value.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(value.digest) ? { digest: value.digest.slice(7) } : {}),
            });
          }
        }
        if (!named.length) {
          const others = release.assets.flatMap((a) => record(a) && typeof a.name === "string" ? [a.name] : []);
          problems.push(`no tinkerglass-mod.zip or tinkerglass-mod-<variant>.zip among ${others.length ? others.join(", ") : "no assets"}`);
        } else if (named.length > proxyContract.limits.release_archives) problems.push(`more than ${proxyContract.limits.release_archives} archives`);
        if (problems.length) { set("assets", "fail", problems.join("; ")); assets = []; }
        else set("assets", "pass", assets.map((a) => a.name).join(", "));
      }
    }
    if (results.get("release")?.status !== "pass") skip(later, "no valid release");
  } catch (error) { set("release", "fail", message(error)); skip(later, "no valid release"); }
  if (results.get("assets")?.status === "fail") skip(later.slice(1), "no valid archives");

  if (assets.length) {
    const largest = Math.max(...assets.map((a) => a.size));
    const over = assets.filter((a) => a.size > MAX_BYTES);
    if (over.length) set("size", "fail", over.map((a) => `${a.name} is ${mib(a.size)}`).join(", ") + `; the limit is ${mib(MAX_BYTES)}`);
    else set("size", "pass", `largest ${mib(largest)} of ${mib(MAX_BYTES)}`);
    assets = assets.filter((a) => a.size <= MAX_BYTES);
  }
  if (results.get("size")?.status === "fail") skip(["valid", "provenance", "build-workflow"], "an archive is too large to download");

  const archives: Archive[] = [];
  if (assets.length && !results.has("valid")) {
    const problems: string[] = [];
    for (const asset of assets) {
      try {
        const res = await deps.get(`${API}/repos/${path}/releases/assets/${asset.id}`, "application/octet-stream", MAX_BYTES, 413);
        if (res.status !== 200) { problems.push(`${asset.name}: download answered HTTP ${res.status}`); continue; }
        const sha256 = createHash("sha256").update(res.body).digest("hex");
        if (res.body.length !== asset.size) problems.push(`${asset.name}: ${res.body.length} bytes downloaded, GitHub lists ${asset.size}`);
        else if (asset.digest !== undefined && asset.digest !== sha256) problems.push(`${asset.name}: digest differs from the one GitHub lists`);
        else {
          const archive: Archive = { ...asset, bytes: res.body, sha256 };
          archives.push(archive);
          try { archive.release = await readModRelease(res.body, tag); }
          catch (error) { problems.push(`${asset.name}: not a valid mod release: ${message(error)}`); }
        }
      } catch (error) { problems.push(`${asset.name}: ${message(error)}`); }
    }
    const variants = new Set<string>();
    for (const a of archives) {
      const m = a.release?.meta.manifest;
      if (m && variants.has(`${m.id}:${a.sha256}`)) problems.push(`${a.name}: duplicate mod variant`);
      if (m) variants.add(`${m.id}:${a.sha256}`);
    }
    if (problems.length) set("valid", "fail", problems.join("; "));
    else set("valid", "pass", archives.map((a) => {
      const m = a.release!.meta.manifest;
      return `${a.name}: ${m.id} ${m.version}, ${a.release!.files.size} files`;
    }).join("; "));
  }

  if (archives.length) {
    const failures: string[] = [];
    const foreign: string[] = [];
    for (const archive of archives) {
      try {
        const bundles = await deps.attestations(path, archive.sha256);
        if (!bundles.length) { failures.push(`${archive.name}: no attestation found for sha256:${archive.sha256}`); continue; }
        const reasons: string[] = [];
        let found = false;
        for (const { bundle } of bundles) {
          const { verdict, roles } = await assess(bundle, source, tag, archive.sha256);
          if (!verdict.verified) reasons.push(verdict.error ?? "not verified");
          else if (!roles.includes("provenance"))
            reasons.push(`signed by ${verdict.identity?.repository ?? verdict.identity?.subject ?? "an unknown signer"}, not by ${source.url} at ${tag}`);
          else if (!found) {
            found = true;
            archive.provenance = {
              commit: verdict.identity?.repositoryDigest, signer: verdict.identity?.signer, runUrl: verdict.identity?.runUrl,
            };
            if (!verdict.identity?.signer?.startsWith(SHARED_WORKFLOW))
              foreign.push(`${archive.name} (${verdict.identity?.signer ?? "unknown workflow"})`);
          }
        }
        if (!found) failures.push(`${archive.name}: ${reasons.join("; ")}`);
      } catch (error) { failures.push(`${archive.name}: ${message(error)}`); }
    }
    if (failures.length) {
      set("provenance", "fail", failures.join("; "));
      skip(["build-workflow"], "no verified provenance");
    } else {
      set("provenance", "pass", `${archives.length === 1 ? "archive" : "every archive"} built by GitHub Actions in ${source.owner}/${source.repo} at ${tag}`);
      set("build-workflow", foreign.length ? "warn" : "pass", foreign.length
        ? `${foreign.join(", ")} not built by the shared ${TRUST_POLICY.org}/tinkerglass mod-release.yml: review the repository's own .github/workflows too`
        : "built by the shared mod-release.yml");
    }
  }
  skip(Object.keys(TITLES), "an earlier check failed");

  review.checks = Object.keys(TITLES).map((id) => results.get(id)!);
  review.archives = archives.map((a) => ({
    name: a.name, size: a.size, sha256: a.sha256,
    ...(a.release ? { mod: a.release.meta.manifest.id, version: a.release.meta.manifest.version } : {}),
    ...(a.provenance?.commit ? { commit: a.provenance.commit } : {}),
    ...(a.provenance?.signer ? { signer: a.provenance.signer } : {}),
    ...(a.provenance?.runUrl ? { runUrl: a.provenance.runUrl } : {}),
  }));
  review.ok = review.checks.every((c) => c.status !== "fail");
  for (const a of archives) if (a.release) releases.push({ name: a.name, release: a.release });
  return { review, releases };
}

const ICONS: Record<CheckStatus, string> = { pass: "✅", fail: "❌", warn: "⚠️", skip: "⏭️" };
const cell = (text: string) => text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");

export function reviewMarkdown(review: Review): string {
  const lines = [
    `**${review.ok ? "All checks passed" : "Checks failed"}** for ${review.source}/releases/tag/${review.tag}`, "",
    "| | Check | Result |", "|---|---|---|",
    ...review.checks.map((c) => `| ${ICONS[c.status]} | ${c.title} | ${cell(c.detail)} |`),
  ];
  if (review.archives.length) {
    lines.push("", "| Archive | Mod | Size | SHA-256 | Built from |", "|---|---|---|---|---|",
      ...review.archives.map((a) => {
        const built = a.commit ? `\`${a.commit}\`${a.runUrl ? ` ([run](${a.runUrl}))` : ""}` : "";
        return `| ${cell(a.name)} | ${a.mod ? `${a.mod} ${a.version}` : "invalid"} | ${mib(a.size)} | \`${a.sha256}\` | ${built} |`;
      }));
  }
  lines.push("", "These checks run against GitHub only. The marketplace proxy pins a tag's archives on first sight and refuses a different set under the same tag; this review does not ask it.");
  return lines.join("\n") + "\n";
}

/** Extraction only ever makes a new tree, so a directory of an earlier review is never mixed with this one. */
export function requireFreshDirectory(dir: string): void {
  if (!existsSync(dir)) return;
  if (!statSync(dir).isDirectory() || readdirSync(dir).length)
    throw new Error(`${dir} exists and is not empty; extract into a new or empty directory`);
}

/** On a case-insensitive filesystem two paths that differ only in case would overwrite each other: refuse them. */
function requireDistinctCase(releases: { name: string; release: ModRelease }[]): void {
  const seen = new Map<string, string>();
  const add = (path: string) => {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const other = seen.get(prefix.toLowerCase());
      if (other !== undefined && other !== prefix) throw new Error(`${other} and ${prefix} differ only in case; refusing to extract`);
      seen.set(prefix.toLowerCase(), prefix);
    }
  };
  for (const { name, release } of releases) {
    const root = name.replace(/\.zip$/, "");
    add(`${root}/release.json`);
    for (const file of release.files.keys()) add(`${root}/files/${file}`);
    for (const file of release.panel.keys()) add(`${root}/panel/${file}`);
    for (const file of release.images.keys()) add(`${root}/images/${file}`);
  }
}

/** The release tree for reading: release.json, files/, panel/ and images/ of each verified archive. */
export function extractReleases(dir: string, releases: { name: string; release: ModRelease }[]): void {
  requireFreshDirectory(dir);
  requireDistinctCase(releases);
  const stage = join(dirname(dir), `.${basename(dir)}-${randomUUID().slice(0, 8)}`);
  const write = (file: string, data: Uint8Array | string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(stage);
  try {
    for (const { name, release } of releases) {
      const root = join(stage, name.replace(/\.zip$/, ""));
      write(join(root, "release.json"), JSON.stringify(release.meta, null, 2) + "\n");
      for (const [file, data] of release.files) write(join(root, "files", file), data);
      for (const [file, data] of release.panel) write(join(root, "panel", file), data);
      for (const [file, data] of release.images) write(join(root, "images", file), data);
    }
    if (existsSync(dir)) rmdirSync(dir);
    renameSync(stage, dir);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

/** `https://github.com/<owner>/<repo>/releases/tag/<tag>` or a repository URL with an explicit tag. */
export function parseReleaseRef(input: string, tag?: string): { source: ModSource; tag: string } {
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("invalid URL"); }
  const m = /^\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)\/?$/.exec(url.pathname);
  const repository = m ? `https://${url.host}/${m[1]}/${m[2]}` : input;
  const found = m ? decodeURIComponent(m[3]) : tag;
  if (!found) throw new Error("give a release URL such as https://github.com/<owner>/<repo>/releases/tag/<tag>, or a repository URL with --tag");
  if (m && tag !== undefined && tag !== found) throw new Error("--tag differs from the release URL");
  return { source: githubModSource(repository), tag: found };
}

mod.command("review").description("check a mod release against the marketplace's rules (topic, release, archives, size, contents, build provenance) as GitHub shows it, without asking the proxy; exit 1 if one fails")
  .argument("<url>", "release URL (…/releases/tag/<tag>), or a repository URL with --tag")
  .option("--tag <tag>", "release tag (with a repository URL)")
  .option("--markdown <file>", "write the report here as Markdown")
  .option("--extract <dir>", "extract the verified archives into this new or empty directory")
  .action(act<{ tag?: string; markdown?: string; extract?: string }>(async ({ opts, args, out }) => {
  const extract = opts.extract ? resolve(opts.extract) : undefined;
  if (extract) requireFreshDirectory(extract);
  const { source, tag } = parseReleaseRef(args[0], opts.tag);
  const controller = new AbortController();
  const forge = makeForge({ fetch, signal: controller.signal, timeoutMs: 60_000, env: process.env });
  try {
    const { review, releases } = await reviewModRelease(source, tag, forge);
    const markdown = reviewMarkdown(review);
    // extract first: a report written into the extraction directory would make it non-empty
    if (review.ok && extract) extractReleases(extract, releases);
    if (opts.markdown) writeFileSync(resolve(opts.markdown), markdown);
    out(markdown.trimEnd(), review);
    return review.ok ? 0 : 1;
  } finally { controller.abort(); }
}));
