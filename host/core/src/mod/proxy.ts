import { device } from "../contract.ts";
import { boundedBody, type GitHubRelease } from "../github-mod.ts";
import { supportsFirmware, supportsPlatform, validateManifest, type Manifest } from "./manifest.ts";
import { verifyModReleaseIdentity } from "./identity.ts";
import { parseAttestationBundle, type SigstoreBundle } from "./attestation.ts";
import { assessTrust, isTrusted, NO_TRUST, untrustedError, UntrustedModError, type ModTrust } from "./trust.ts";
import { modSource, sameModSource, type ModSource } from "./source.ts";
import { IncompatibleModError } from "./release.ts";
import { satisfies } from "semver";

export interface KnownMod {
  source: ModSource;
  tag: string;
  sha256: string;
  /** mod.json id of the listed release; several repositories may use the same one */
  id: string;
  name: string;
  summary: string;
  version: string;
  manifest: Extract<Manifest, { schema: 3 }>;
  downloads: number;
  stars: number | null;
  /** cached attestation bundles for this archive; not a verification result */
  attestations: number;
  yanked?: string;
}

/** The manifest as this host reads it; null when this host's schema rejects it (another release format). */
function hostManifest(value: unknown): Extract<Manifest, { schema: 3 }> | null {
  try {
    const manifest = validateManifest(value, "mod proxy manifest");
    return manifest.schema === 3 ? manifest : null;
  } catch { return null; }
}

export interface ModVariantSelection {
  source: ModSource;
  id: string;
  tag: string;
  sha256: string;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function repoPath(source: ModSource): string {
  const url = new URL(source.url);
  if (url.hostname !== "github.com" || source.owner.includes("/"))
    throw new Error("invalid mod proxy source");
  return `/repos/github.com/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}`;
}

function validTag(value: unknown): value is string {
  return typeof value === "string" && /^v?\d[0-9A-Za-z.+-]{0,63}$/.test(value);
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function modProxyArchiveUrl(proxy: string, source: ModSource, tag: string, id: string, digest: string): string {
  if (!validTag(tag) || !/^[a-z][a-z0-9_]{1,31}$/.test(id) || !/^[0-9a-f]{64}$/.test(digest))
    throw new Error("invalid mod variant");
  return `${modProxyUrl(proxy)}${repoPath(source)}/-/releases/${encodeURIComponent(tag)}/mods/${encodeURIComponent(id)}/variants/${digest}/archive`;
}

async function responseJson(response: Response, max = 1024 * 1024): Promise<unknown> {
  return JSON.parse(new TextDecoder().decode(await boundedBody(response, max)));
}

export function compareModCounts(a: number | null, b: number | null): number {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  return b - a;
}

export function modProxyUrl(input: string): string {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("mod proxy must be an HTTP(S) URL without credentials, query or fragment");
  return url.href.replace(/\/$/, "");
}

class ModProxyHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request(url: string, method: "GET" | "POST" = "GET"): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { method, mode: "cors", credentials: "omit", cache: "no-store", redirect: "error" });
  } catch (error) {
    throw new Error(`cannot reach the mod proxy at ${url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!response.ok) {
    const text = new TextDecoder().decode(await boundedBody(response, 4096));
    let message = `HTTP ${response.status}`;
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === "object" && "error" in value && typeof value.error === "string")
        message = value.error;
    } catch { message += `: ${text.slice(0, 200)}`; }
    throw new ModProxyHttpError(response.status, `mod proxy: ${message}`);
  }
  return response;
}

export async function listKnownMods(proxy: string, allReleases = false): Promise<KnownMod[]> {
  const base = modProxyUrl(proxy);
  const response = await request(`${base}/repos`);
  const value: unknown = JSON.parse(new TextDecoder().decode(await boundedBody(response, 16 * 1024 * 1024)));
  if (!record(value) || !Array.isArray(value.repos))
    throw new Error("invalid mod proxy listing");
  const repos = value.repos.map((item: unknown) => {
    if (!record(item) || typeof item.url !== "string" || !Array.isArray(item.releases))
      throw new Error("invalid mod proxy listing entry");
    let source: ModSource;
    try { source = modSource(item.url); }
    catch (error) { throw new Error("invalid mod proxy source", { cause: error }); }
    if (source.url !== item.url || source.owner.includes("/")) throw new Error("invalid mod proxy source");
    const tags = new Set<string>();
    const releases = item.releases.map((release: unknown) => {
      if (!record(release) || !validTag(release.tag) || !validCount(release.releaseId) || release.releaseId === 0 ||
          !record(release.mods)) throw new Error("invalid mod proxy release listing");
      const tag = release.tag;
      if (tags.has(tag)) throw new Error("duplicate mod proxy release tag");
      tags.add(tag);
      const mods = Object.entries(release.mods).map(([id, variants]) => {
        if (!/^[a-z][a-z0-9_]{1,31}$/.test(id) || !Array.isArray(variants))
          throw new Error("invalid mod proxy release listing");
        return [id, variants.flatMap((variant: unknown) => {
          if (!record(variant) || !validCount(variant.assetId) || variant.assetId === 0 ||
              typeof variant.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(variant.sha256) ||
              !validCount(variant.size) || !("manifest" in variant) ||
              (variant.yanked !== undefined && typeof variant.yanked !== "string"))
            throw new Error("invalid mod proxy variant listing");
          const manifest = hostManifest(variant.manifest);
          // a release format this host does not know (older or newer) is not offered
          if (!manifest) return [];
          if (manifest.id !== id ||
              (manifest.description !== undefined && typeof manifest.description !== "string") ||
              (manifest.license !== undefined && typeof manifest.license !== "string"))
            throw new Error("invalid mod proxy release listing");
          return [{
            id, source, tag, sha256: variant.sha256, manifest, version: manifest.version,
            name: manifest.name, summary: manifest.summary,
            ...(variant.yanked !== undefined ? { yanked: variant.yanked } : {}),
          }];
        })] as const;
      });
      return { tag, mods: mods.filter(([, variants]) => variants.length) };
    });
    return { source, releases };
  });
  const chosen: (Omit<KnownMod, "downloads" | "stars" | "attestations">)[] = [];
  for (const { releases } of repos) {
    const seen = new Set<string>();
    for (const release of releases) for (const [id, variants] of release.mods) {
      if (!allReleases && seen.has(id)) continue;
      if (!allReleases) seen.add(id);
      for (const variant of variants) chosen.push(variant);
    }
  }
  const starsByRepo = new Map<string, number | null>();
  const downloads = new Map<string, number>();
  const attestationCounts = new Map<string, number>();
  const missingRepos = new Set<string>();
  const missingPackages = new Set<string>();
  const missingVariants = new Set<string>();
  const packages = new Map<string, (typeof chosen)[number]>();
  const variantKeys = new Map<string, (typeof chosen)[number]>();
  for (const mod of chosen) {
    packages.set(`${mod.source.url}\0${mod.id}`, mod);
    variantKeys.set(`${mod.source.url}\0${mod.tag}\0${mod.id}\0${mod.sha256}`, mod);
  }
  await Promise.all(repos.map(async ({ source }) => {
    try {
      const starsResponse = await request(`${base}${repoPath(source)}/-/stars`);
      const starsValue = await responseJson(starsResponse);
      if (!record(starsValue) || !(starsValue.stars === null || validCount(starsValue.stars)))
        throw new Error("invalid mod proxy stars response");
      starsByRepo.set(source.url, starsValue.stars);
    } catch (error) {
      if (!(error instanceof ModProxyHttpError) || error.status !== 404) throw error;
      missingRepos.add(source.url);
      console.warn(`mod proxy: ${source.url} disappeared during catalog loading`);
    }
  }));
  await Promise.all([...packages].map(async ([key, { source, id }]) => {
    if (missingRepos.has(source.url)) return;
    try {
      const response = await request(`${base}${repoPath(source)}/-/mods/${encodeURIComponent(id)}/downloads`);
      const value = await responseJson(response);
      if (!record(value) || !validCount(value.downloads)) throw new Error("invalid mod proxy downloads response");
      downloads.set(key, value.downloads);
    } catch (error) {
      if (!(error instanceof ModProxyHttpError) || error.status !== 404) throw error;
      missingPackages.add(key);
      console.warn(`mod proxy: ${source.url} ${id} disappeared during catalog loading`);
    }
  }));
  await Promise.all([...variantKeys].map(async ([key, mod]) => {
    if (missingRepos.has(mod.source.url) || missingPackages.has(`${mod.source.url}\0${mod.id}`)) return;
    try {
      const bundles = await fetchProxiedAttestations(base, mod.source, mod.tag, mod.id, mod.sha256);
      attestationCounts.set(key, bundles.length);
    } catch (error) {
      if (!(error instanceof ModProxyHttpError) || error.status !== 404) throw error;
      missingVariants.add(key);
      console.warn(`mod proxy: ${mod.source.url}@${mod.tag} ${mod.id} ${mod.sha256} disappeared during catalog loading`);
    }
  }));
  return chosen.filter((mod) => !missingRepos.has(mod.source.url) &&
    !missingPackages.has(`${mod.source.url}\0${mod.id}`) &&
    !missingVariants.has(`${mod.source.url}\0${mod.tag}\0${mod.id}\0${mod.sha256}`)).map((mod) => ({
    ...mod, downloads: downloads.get(`${mod.source.url}\0${mod.id}`) ?? 0,
    stars: starsByRepo.get(mod.source.url) ?? null,
    attestations: attestationCounts.get(`${mod.source.url}\0${mod.tag}\0${mod.id}\0${mod.sha256}`) ?? 0,
  }));
}

/** Resolve a repository without counting an archive download. */
export async function announceProxiedMod(
  proxy: string, input: ModSource, requestedTag?: string,
): Promise<string> {
  const source = modSource(input.url);
  if (!sameModSource(source, input)) throw new Error("invalid mod source");
  const path = repoPath(source);
  if (requestedTag !== undefined && !validTag(requestedTag)) throw new Error("invalid mod release tag");
  const endpoint = requestedTag === undefined ? "latest" : `releases/${encodeURIComponent(requestedTag)}`;
  const response = await request(`${modProxyUrl(proxy)}${path}/-/${endpoint}`, "POST");
  const value: unknown = JSON.parse(new TextDecoder().decode(await boundedBody(response, 16 * 1024 * 1024)));
  const tag = requestedTag ?? (record(value) ? value.tag : undefined);
  const repo = requestedTag === undefined && record(value) ? value.repo : value;
  if (!validTag(tag) || !record(repo) || repo.url !== source.url || !Array.isArray(repo.releases))
    throw new Error("invalid mod proxy announcement");
  const release = repo.releases.find((item: unknown) => record(item) && item.tag === tag);
  if (!release)
    throw new Error("invalid mod proxy announcement");
  return tag;
}

export interface ProxiedDownloadOptions {
  /** accept archives that are not built by the organization or trusted by maintainers */
  allowUntrusted?: boolean;
  modId?: string;
  sha256?: string;
  installed?: { tag: string; sha256: string };
  compatibility?: { platform: string; firmware: string | null; sdk: string };
}


/**
 * The proxy supplies release identity; archive contents are verified against it locally. Unless
 * `allowUntrusted`, the hash of the downloaded bytes must also be vouched for by Sigstore signatures
 * that GitHub Actions issued (see `assessTrust`), so the proxy cannot substitute an archive.
 */
export async function downloadProxiedMod(proxy: string, input: ModSource, tag?: string, options: ProxiedDownloadOptions = {}): Promise<GitHubRelease> {
  const source = modSource(input.url);
  if (!sameModSource(source, input))
    throw new Error("invalid mod source");
  const base = modProxyUrl(proxy);
  const path = repoPath(source);
  const selectedTag = tag ?? await announceProxiedMod(base, source);
  let modsResponse: Response;
  try {
    modsResponse = await request(`${base}${path}/-/releases/${encodeURIComponent(selectedTag)}/mods`);
  } catch (error) {
    if (tag === undefined || !(error instanceof ModProxyHttpError) || error.status !== 404) throw error;
    await announceProxiedMod(base, source, selectedTag);
    modsResponse = await request(`${base}${path}/-/releases/${encodeURIComponent(selectedTag)}/mods`);
  }
  const modsValue = await responseJson(modsResponse);
  if (!record(modsValue) || !record(modsValue.mods)) throw new Error("invalid mod proxy release mods");
  const candidates = Object.entries(modsValue.mods).flatMap(([id, variants]) => {
    if (!Array.isArray(variants)) throw new Error("invalid mod proxy release mods");
    return variants.map((variant: unknown) => {
      if (!record(variant) || typeof variant.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(variant.sha256))
        throw new Error("invalid mod proxy variant listing");
      if (variant.yanked !== undefined && typeof variant.yanked !== "string")
        throw new Error("invalid mod proxy variant listing");
      return { id, sha256: variant.sha256, yanked: variant.yanked, manifest: variant.manifest };
    });
  });
  const manifestOf = (candidate: (typeof candidates)[number]) => {
    const manifest = validateManifest(candidate.manifest, "mod proxy variant");
    if (manifest.schema !== 3 || manifest.id !== candidate.id)
      throw new Error("invalid mod proxy variant manifest");
    return manifest;
  };
  // a release has an archive for each goggles model: take the connected goggles', also when their firmware is unknown
  const forPlatform = (list: typeof candidates) => {
    if (list.length < 2 || !options.compatibility) return list;
    const { platform } = options.compatibility;
    return list.filter((candidate) => supportsPlatform(manifestOf(candidate), platform));
  };
  let eligible = candidates;
  if (!options.sha256 && options.modId) {
    // not an incompatible variant (which an update skips): a release without the ID changed it
    if (!candidates.some((candidate) => candidate.id === options.modId))
      throw new Error(`the release has no mod ${options.modId}; if its mod ID changed, select it explicitly`);
    eligible = forPlatform(candidates.filter((candidate) => {
      if (candidate.id !== options.modId || candidate.yanked !== undefined) return false;
      if (!options.compatibility) return true;
      const manifest = hostManifest(candidate.manifest);
      if (!manifest) return false;
      if (manifest.id !== candidate.id) throw new Error("invalid mod proxy variant manifest");
      const { platform, firmware, sdk } = options.compatibility;
      return satisfies(sdk, manifest.sdk) && (firmware === null || supportsFirmware(manifest, platform, firmware));
    }));
    if (!eligible.length) throw new IncompatibleModError(`no compatible non-yanked variant for ${options.modId}`);
    if (eligible.length > 1 && (!options.compatibility || options.compatibility.firmware === null))
      throw new Error(`multiple variants for ${options.modId}; select a variant explicitly`);
  }
  const single = () => {
    const fitting = candidates.length > 1 && options.compatibility
      ? forPlatform(candidates.filter((candidate) => candidate.yanked === undefined)) : candidates;
    return fitting.length === 1 ? fitting : [];
  };
  const selected = options.sha256
    ? candidates.filter((candidate) => candidate.sha256 === options.sha256 && (!options.modId || candidate.id === options.modId))
    : options.modId ? eligible : single();
  if (!selected.length) {
    if (!candidates.length) throw new Error("mod proxy release contains no mods");
    throw new Error(options.modId || options.sha256
      ? "mod proxy release does not contain the selected variant"
      : "release contains multiple mod variants; select a mod from the marketplace");
  }
  const installed = options.installed?.tag === selectedTag
    ? selected.find((candidate) => candidate.sha256 === options.installed?.sha256) : undefined;
  const ordered = installed ? [installed, ...selected.filter((candidate) => candidate !== installed)] : selected;
  const rejected: { sha256: string; error: Error }[] = [];
  let usable: GitHubRelease | undefined;
  for (const candidate of ordered) {
    let result: GitHubRelease;
    try { result = await downloadCandidate(candidate); }
    catch (error) {
      if (!(error instanceof IncompatibleModError) && !(error instanceof UntrustedModError)) throw error;
      if (ordered.length === 1) throw error;
      rejected.push({ sha256: candidate.sha256, error });
      continue;
    }
    if (candidate === installed) return result;
    if (usable) throw new Error(`multiple variants for ${options.modId}; select a variant explicitly`);
    usable = result;
  }
  if (usable) return usable;
  const reasons = `no usable variant for ${options.modId}: ${rejected.map(({ sha256, error }) => `${sha256}: ${error.message}`).join("; ")}`;
  throw rejected.every(({ error }) => error instanceof IncompatibleModError) ? new IncompatibleModError(reasons) : new Error(reasons);

  async function downloadCandidate(selected: (typeof candidates)[number]): Promise<GitHubRelease> {
    const response = await request(`${base}${path}/-/releases/${encodeURIComponent(selectedTag)}/mods/${encodeURIComponent(selected.id)}/variants/${selected.sha256}/archive`);
    const resolved = response.headers.get("x-mod-tag");
    const sha256 = response.headers.get("x-mod-sha256");
    const releaseId = response.headers.get("x-mod-release-id");
    const assetId = response.headers.get("x-mod-asset-id");
    if (resolved !== selectedTag) throw new Error("mod proxy returned a different release tag");
    if (sha256 !== selected.sha256) throw new Error("mod proxy returned a different variant digest");
    const positiveId = (value: string | null) =>
      value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
    const release = positiveId(releaseId);
    const asset = positiveId(assetId);
    if (release === null || asset === null) throw new Error("mod proxy returned invalid release identity");
    const archive = await boundedBody(response, device.limits.ram_bytes);
    const verified = await verifyModReleaseIdentity(source, {
      schema: 1, source: source.url, tag: resolved, releaseId: release, assetId: asset, sha256,
    }, archive);
    const manifest = verified.mod.meta.manifest;
    if (manifest.id !== selected.id) throw new Error("mod proxy returned a different mod ID");
    if (!options.sha256 && options.compatibility &&
        (manifest.schema !== 3 || !satisfies(options.compatibility.sdk, manifest.sdk) ||
          options.compatibility.firmware !== null &&
          !supportsFirmware(manifest, options.compatibility.platform, options.compatibility.firmware)))
      throw new Error("mod proxy returned an incompatible variant");
    if (options.allowUntrusted) return verified;
    const { trust, reasons } = await assessTrust(
      await fetchProxiedAttestations(proxy, source, verified.tag, selected.id, verified.digest), source, verified.tag, verified.digest);
    if (!isTrusted(trust)) throw untrustedError(source, verified.tag, reasons);
    return verified;
  }
}

/** What the proxy's stored attestations of a listed archive prove; an archive with none is not trusted. */
export async function proxiedTrust(proxy: string, mod: Pick<KnownMod, "source" | "tag" | "id" | "sha256" | "attestations">): Promise<ModTrust> {
  if (!mod.attestations) return NO_TRUST;
  const bundles = await fetchProxiedAttestations(proxy, mod.source, mod.tag, mod.id, mod.sha256);
  return (await assessTrust(bundles, mod.source, mod.tag, mod.sha256)).trust;
}

/** The proxy's stored bundles for an archive digest; each one is checked to attest that digest. */
export async function fetchProxiedAttestations(
  proxy: string, source: ModSource, tag: string, modId: string, digest: string,
): Promise<{ bundle: SigstoreBundle; githubId?: number }[]> {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("invalid archive digest");
  const path = `${modProxyUrl(proxy)}${repoPath(source)}/-/releases/${encodeURIComponent(tag)}/mods/${encodeURIComponent(modId)}/variants/${digest}/attestations`;
  const result: { bundle: SigstoreBundle; githubId?: number }[] = [];
  let after: string | undefined;
  do {
    const response = await request(`${path}?after=${encodeURIComponent(after ?? "")}`);
    const value: unknown = JSON.parse(new TextDecoder().decode(await boundedBody(response, 16 * 1024 * 1024)));
    if (!record(value) || !Array.isArray(value.bundles) || !Array.isArray(value.githubIds) ||
        value.githubIds.length !== value.bundles.length ||
        !(value.next === undefined || value.next === null || typeof value.next === "string"))
      throw new Error("invalid mod proxy attestation set");
    if (typeof value.next === "string" &&
        (!/^[0-9a-f]{64}$/.test(value.next) || after !== undefined && value.next <= after))
      throw new Error("invalid mod proxy attestation cursor");
    for (let i = 0; i < value.bundles.length; i++) {
      const githubId = value.githubIds[i];
      if (!(githubId === null || typeof githubId === "number" && Number.isSafeInteger(githubId) && githubId > 0))
        throw new Error("invalid mod proxy attestation set");
      result.push({ bundle: parseAttestationBundle(value.bundles[i], digest),
        ...(githubId !== null ? { githubId } : {}) });
    }
    after = typeof value.next === "string" ? value.next : undefined;
  } while (after !== undefined);
  return result;
}
