import { prerelease, valid } from "semver";
import { sha256Hex } from "./bundle.ts";
import { device } from "./contract.ts";
import { MOD_RELEASE_ASSET, modReleaseAsset, readModRelease, type ModRelease } from "./mod/release.ts";
import { githubModSource, requireGitHubModTopic, sameModSource, type ModSource } from "./mod/source.ts";

type Fetch = typeof fetch;

export async function boundedBody(response: Response, max: number): Promise<Uint8Array> {
  const length = response.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > max)) throw new Error("response exceeds size limit");
  if (!response.body) throw new Error("response has no body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new Error("response exceeds size limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export interface GitHubRelease {
  source: ModSource;
  tag: string;
  releaseId: number;
  assetId: number;
  digest: string;
  archive: Uint8Array;
  mod: ModRelease;
}

export interface GitHubModTransport {
  repository(source: ModSource): Promise<Response>;
  release(source: ModSource, tag?: string): Promise<Response>;
  asset(source: ModSource, tag: string, assetId: number, name: string): Promise<Response>;
  allowApiAsset?: boolean;
}

function validateAssetUrl(response: Response, source: ModSource, id: number, allowApiAsset?: boolean): void {
  if (!response.url) return;
  const final = new URL(response.url);
  const apiAsset = allowApiAsset && final.origin === "https://api.github.com" &&
    final.pathname === `/repos/${source.owner}/${source.repo}/releases/assets/${id}` && !final.search && !final.hash;
  if (final.protocol !== "https:" || !apiAsset && !["github.com", "release-assets.githubusercontent.com"].includes(final.hostname))
    throw new Error("unexpected GitHub release download host");
}

/** Which of a release's archives to take: the one with this digest, else the one for this goggles model. */
export interface ArchiveChoice { sha256?: string; platform?: string }

/** Validate a latest release and its asset independently of the transport's credentials. */
export async function fetchGitHubMod(source: ModSource, transport: GitHubModTransport, tag?: string, choice: ArchiveChoice = {}): Promise<GitHubRelease> {
  if (!sameModSource(githubModSource(source.url), source))
    throw new Error("invalid mod source");
  const repository = await transport.repository(source);
  if (!repository.ok) throw new Error(`GitHub repository lookup failed: HTTP ${repository.status}`);
  requireGitHubModTopic(
    JSON.parse(new TextDecoder().decode(await boundedBody(repository, 2 * 1024 * 1024))), source.url,
  );
  const response = await transport.release(source, tag);
  if (!response.ok) throw new Error(`GitHub release lookup failed: HTTP ${response.status}`);
  const release: unknown = JSON.parse(new TextDecoder().decode(await boundedBody(response, 2 * 1024 * 1024)));
  if (!record(release) || typeof release.url !== "string" || typeof release.tag_name !== "string" ||
      typeof release.id !== "number" || !Number.isSafeInteger(release.id) || release.id <= 0 ||
      release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets))
    throw new Error("invalid GitHub stable release response");
  const apiUrl = new URL(release.url);
  const match = /^\/repos\/([^/]+)\/([^/]+)\/releases\/([0-9]+)$/.exec(apiUrl.pathname);
  if (apiUrl.origin !== "https://api.github.com" || apiUrl.search || apiUrl.hash || !match ||
      match[3] !== String(release.id)) throw new Error("invalid GitHub release identity");
  const canonical = githubModSource(`https://github.com/${match[1]}/${match[2]}`);
  if (canonical.owner !== source.owner || canonical.repo !== source.repo)
    throw new Error(`repository moved to ${canonical.url}; confirm the new source explicitly`);
  const version = release.tag_name.startsWith("v") ? release.tag_name.slice(1) : release.tag_name;
  if (!/^\d/.test(version) || !valid(version)) throw new Error("release tag is not a SemVer version");
  if (prerelease(version)) throw new Error("latest release has a prerelease SemVer tag");
  if (tag !== undefined && tag !== release.tag_name) throw new Error("GitHub release tag changed");
  const assets = release.assets.filter(record);
  const own = choice.platform === undefined ? MOD_RELEASE_ASSET : modReleaseAsset(choice.platform);
  const name = assets.find((asset) => choice.sha256 !== undefined && asset.digest === `sha256:${choice.sha256}` &&
    typeof asset.name === "string" && /^tinkerglass-mod(-[\w.-]+)?\.zip$/.test(asset.name))?.name as string | undefined
    ?? (assets.some((asset) => asset.name === own) ? own : MOD_RELEASE_ASSET);
  const candidates = assets.filter((asset) => asset.name === name);
  if (candidates.length !== 1) throw new Error(`release must have one ${name} asset`);
  const asset = candidates[0];
  if (typeof asset.id !== "number" || !Number.isSafeInteger(asset.id) || asset.id <= 0 ||
      asset.state !== "uploaded" || typeof asset.size !== "number" || !Number.isSafeInteger(asset.size) ||
      asset.size < 0 || asset.size > device.limits.ram_bytes ||
      !(asset.digest === null || typeof asset.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(asset.digest)))
    throw new Error("invalid GitHub release asset metadata");
  const download = await transport.asset(source, release.tag_name, asset.id, name);
  if (!download.ok) throw new Error(`GitHub release download failed: HTTP ${download.status}`);
  validateAssetUrl(download, source, asset.id, transport.allowApiAsset);
  const archive = await boundedBody(download, device.limits.ram_bytes);
  if (archive.length !== asset.size) throw new Error("GitHub release asset size mismatch");
  const digest = await sha256Hex(archive);
  if (asset.digest && asset.digest !== `sha256:${digest}`) throw new Error("GitHub release asset digest mismatch");
  const mod = await readModRelease(archive, release.tag_name);
  return { source: canonical, tag: release.tag_name, releaseId: release.id, assetId: asset.id, digest, archive, mod };
}

/** Fetch a public repository's latest stable release without GitHub credentials. */
export async function fetchPublicMod(source: ModSource, fetcher: Fetch = fetch, tag?: string, choice: ArchiveChoice = {}): Promise<GitHubRelease> {
  return fetchGitHubMod(source, {
    repository: (repo) => fetcher(`https://api.github.com/repos/${repo.owner}/${repo.repo}`, {
      headers: { Accept: "application/vnd.github+json" }, credentials: "omit", redirect: "error",
    }),
    release: (repo, requested) => fetcher(`https://api.github.com/repos/${repo.owner}/${repo.repo}/releases/${requested === undefined ? "latest" : `tags/${encodeURIComponent(requested)}`}`, {
      headers: { Accept: "application/vnd.github+json" }, credentials: "omit",
    }),
    asset: (repo, releaseTag, _id, name) => fetcher(
      `https://github.com/${repo.owner}/${repo.repo}/releases/download/${encodeURIComponent(releaseTag)}/${name}`,
      { credentials: "omit" },
    ),
  }, tag, choice);
}
