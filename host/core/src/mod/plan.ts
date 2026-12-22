import { sha256Hex, type Bundle, type BundleMod, type FileEntry } from "../bundle.ts";
import { device, targetPlatform } from "../contract.ts";
import type { GitHubRelease } from "../github-mod.ts";
import { isCore } from "./manifest.ts";
import { releaseIdentity, verifyModReleaseIdentity, type ModReleaseIdentity } from "./identity.ts";
import { composeLocalMods, composeMods, readLocalModRelease, type LocalModRelease } from "./compose.ts";
import { fetchInstalledMods, incompatibleNote, stableJson, type InstalledMod, type InstalledMods } from "./installed.ts";
import { modSource, sameModSource, type ModSource } from "./source.ts";
import { IncompatibleModError, readModRelease, writeModRelease, type ModReleaseMeta } from "./release.ts";
import { fitsRamInstall, makePlan, type Plan } from "../plan.ts";
import { lt, prerelease } from "semver";

export interface MarketplaceModSelection {
  source: ModSource;
  id: string;
  tag: string;
  sha256: string;
}

type MarketplaceRequest = ModSource | {
  source: ModSource;
  id: string;
  tag?: string;
  sha256?: string;
};
type MarketplaceRequestSelection = Pick<MarketplaceModSelection, "id"> &
  Partial<Pick<MarketplaceModSelection, "tag" | "sha256">>;
export type MarketplaceUpdateSelection = Pick<MarketplaceModSelection, "id"> & {
  installed?: Pick<MarketplaceModSelection, "tag" | "sha256">;
};

export interface MarketplaceChange {
  id: string;
  action: "keep" | "add" | "update" | "replace-source" | "migrate" | "remove";
  from: { version: string; identity: ModReleaseIdentity | null; localSha256?: string } | null;
  to: { version: string; identity: ModReleaseIdentity | null; localSha256?: string; capabilities: string[]; panel: boolean } | null;
}

export interface MarketplacePlan {
  bundle: Bundle;
  plan: Plan;
  changes: MarketplaceChange[];
}

export interface LocalPlan {
  bundle: Bundle;
  plan: Plan;
  changes: {
    id: string;
    action: "keep" | "add" | "update" | "replace-source" | "migrate" | "add-local" | "replace-with-local" | "remove";
    from: { version: string; identity: ModReleaseIdentity | null; localSha256?: string } | null;
    to: { version: string; identity: ModReleaseIdentity | null; localSha256?: string; capabilities: string[]; panel?: boolean } | null;
  }[];
}

async function resolveRequestedMods(
  sources: MarketplaceRequest[],
  readLatest: (source: ModSource, selection?: MarketplaceRequestSelection) => Promise<GitHubRelease | null>,
  trustedReleases?: WeakSet<GitHubRelease>,
): Promise<Map<string, GitHubRelease>> {
  const keys = new Set<string>();
  const normalized = sources.map((request) => {
    const source = "source" in request ? request.source : request;
    const selection = "source" in request
      ? { id: request.id, ...(request.tag ? { tag: request.tag } : {}),
        ...(request.sha256 ? { sha256: request.sha256 } : {}) }
      : undefined;
    if (!sameModSource(modSource(source.url), source)) throw new Error("invalid requested repository");
    if (selection && (!/^[a-z][a-z0-9_]{1,31}$/.test(selection.id) ||
        (selection.tag !== undefined || selection.sha256 !== undefined) &&
          (!selection.tag || !/^v?\d[0-9A-Za-z.+-]{0,63}$/.test(selection.tag) ||
            !selection.sha256 || !/^[0-9a-f]{64}$/.test(selection.sha256))))
      throw new Error("invalid marketplace mod selection");
    const key = `${source.url}\0${selection?.id ?? ""}`;
    if (keys.has(key)) throw new Error(`duplicate requested mod ${selection?.id ?? source.url}`);
    keys.add(key);
    return { source, selection };
  });
  const requested = new Map<string, GitHubRelease>();
  for (const { source, selection } of normalized) {
    let release: GitHubRelease | null;
    try { release = await readLatest(source, selection); }
    catch (error) {
      throw new Error(`cannot resolve ${source.url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (!release) continue;
    if (!sameModSource(release.source, source))
      throw new Error(`resolved source changed for ${source.url}; select the new source explicitly`);
    const verified = trustedReleases?.has(release)
      ? release
      : await verifyModReleaseIdentity(source, releaseIdentity(release), release.archive);
    if (selection && (verified.mod.meta.manifest.id !== selection.id ||
        selection.tag !== undefined && verified.tag !== selection.tag ||
        selection.sha256 !== undefined && verified.digest !== selection.sha256))
      throw new Error(`${selection.id}: selected marketplace variant changed`);
    trustedReleases?.delete(release);
    const id = verified.mod.meta.manifest.id;
    if (prerelease(verified.mod.meta.manifest.version)) throw new Error(`${id}: latest release is a prerelease`);
    const other = requested.get(id);
    if (other) throw new Error(`mod id ${id} is provided by both ${other.source.url} and ${source.url}`);
    requested.set(id, verified);
  }
  return requested;
}

function releaseAction(mod: InstalledMod, identity: ModReleaseIdentity): "keep" | "update" | "replace-source" | "migrate" {
  const previous = mod.release?.identity;
  if (mod.incompatible) return !mod.incompatible.source ? "migrate"
    : mod.incompatible.source === identity.source ? "update" : "replace-source";
  return mod.local ? "replace-source" : !previous ? "migrate"
    : previous.source !== identity.source ? "replace-source"
    : previous.tag !== identity.tag || previous.sha256 !== identity.sha256 ? "update" : "keep";
}

function installedIdentity(mod: InstalledMod): NonNullable<MarketplaceChange["from"]> {
  return { version: mod.version, identity: mod.release?.identity ?? null,
    ...(mod.local ? { localSha256: mod.local.sha256 } : {}) };
}

function validatePlatform(platform: Bundle): void {
  if (platform.meta.mods.some((mod) => !isCore(mod.manifest.id)))
    throw new Error("marketplace requires a core-only platform bundle");
  for (const [path, mode, label] of [
    [device.files.tgd, "0755", "exec"], [device.files.usbd, "0755", "exec"],
    [device.files.loader, "0644", "lib"], [device.files.boot_rc, "0644", "file"],
  ]) {
    const matches = platform.meta.runtime.files.filter((file) => file.path === path);
    if (matches.length !== 1 || matches[0].mode !== mode || matches[0].label !== label || !platform.files.has(path))
      throw new Error(`platform bundle lacks valid ${path}`);
  }
}

/** Extract the platform portion of a local development bundle. */
export function localPlatformBundle(localBundle: Bundle): Bundle {
  const core = localBundle.meta.mods.filter((mod) => isCore(mod.manifest.id));
  const platformFiles = [...localBundle.meta.runtime.files, ...core.flatMap((mod) => mod.files)];
  return {
    ...localBundle,
    meta: { ...localBundle.meta, mods: core },
    files: new Map(platformFiles.map((file) => {
      const data = localBundle.files.get(file.path);
      if (!data) throw new Error(`bundle lacks ${file.path}`);
      return [file.path, data];
    })),
  };
}

export async function localBuildRelease(bundle: Bundle, mod: BundleMod): Promise<LocalModRelease> {
  const id = mod.manifest.id;
  const metadataPath = `mods/${id}/${device.files.mod_release}`;
  const metadata = bundle.files.get(metadataPath);
  if (!metadata) {
    if (mod.manifest.web?.panel) throw new Error(`${id}: local panel not built; rebuild the local bundle`);
    const native = new Map(mod.files.map((file) => {
      const bytes = bundle.files.get(file.path);
      if (!bytes) throw new Error(`bundle lacks ${file.path}`);
      return [file.path, bytes];
    }));
    const archive = writeModRelease({ schema: 1, sdk: device.sdk, manifest: mod.manifest, files: mod.files }, native);
    return readLocalModRelease(archive);
  }
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(metadata));
  if (!value || typeof value !== "object" || Array.isArray(value) || !("local" in value) || value.local !== true ||
      !("schema" in value) || value.schema !== 1 || !("sha256" in value) || typeof value.sha256 !== "string" ||
      !("mod" in value) || !value.mod || typeof value.mod !== "object" || Array.isArray(value.mod))
    throw new Error(`${id}: invalid local panel metadata`);
  const meta = value.mod as ModReleaseMeta;
  if (!Array.isArray(meta.files) || (meta.panel && !Array.isArray(meta.panel.files)))
    throw new Error(`${id}: invalid local panel metadata`);
  const native = new Map<string, Uint8Array>();
  const panel = new Map<string, Uint8Array>();
  const images = new Map<string, Uint8Array>();
  for (const file of meta.files) {
    if (!file || typeof file.path !== "string") throw new Error(`${id}: invalid local file`);
    const bytes = bundle.files.get(file.path);
    if (!bytes) throw new Error(`bundle lacks ${file.path}`);
    native.set(file.path, bytes);
  }
  for (const file of meta.panel?.files ?? []) {
    if (!file || typeof file.path !== "string") throw new Error(`${id}: invalid local panel file`);
    const bytes = bundle.files.get(`mods/${id}/${device.files.mod_panel}/${file.path}`);
    if (!bytes) throw new Error(`bundle lacks panel file ${file.path}`);
    panel.set(file.path, bytes);
  }
  for (const image of mod.manifest.images ?? []) {
    const bytes = bundle.files.get(`mods/${id}/${device.files.mod_images}/${image}`);
    if (!bytes) throw new Error(`bundle lacks image ${image}`);
    images.set(image, bytes);
  }
  const archive = writeModRelease(meta, native, panel, images);
  const release = await readModRelease(archive);
  if (await sha256Hex(archive) !== value.sha256 || JSON.stringify(release.meta.manifest) !== JSON.stringify(mod.manifest))
    throw new Error(`${id}: local panel release identity mismatch`);
  const expected: FileEntry[] = [
    ...release.meta.files,
    ...(release.meta.panel?.files ?? []).map((file): FileEntry => ({
      ...file, path: `mods/${id}/${device.files.mod_panel}/${file.path}`, mode: "0644", label: "file",
    })),
    ...await Promise.all([...images].map(async ([image, data]): Promise<FileEntry> => ({
      path: `mods/${id}/${device.files.mod_images}/${image}`, sha256: await sha256Hex(data), size: data.length,
      mode: "0644", label: "file",
    }))),
    { path: metadataPath, sha256: await sha256Hex(metadata), size: metadata.length, mode: "0644", label: "file" },
  ];
  const sorted = (files: FileEntry[]) => [...files].sort((a, b) => a.path.localeCompare(b.path));
  if (stableJson(sorted(expected)) !== stableJson(sorted(mod.files)))
    throw new Error(`${id}: local bundle files do not match panel release`);
  return { sha256: value.sha256, mod: release };
}

/** Compose an explicitly selected local RAM try with every other installed release. */
export async function planLocalMods(
  localBundle: Bundle,
  installed: InstalledMods | null,
  localIds: string[],
  firmware: string | null,
  readExact: (source: ModSource, identity: ModReleaseIdentity) => Promise<GitHubRelease>,
  readLocal?: (mod: InstalledMod) => Promise<LocalModRelease>,
  additional?: {
    sources: MarketplaceRequest[];
    readLatest: (source: ModSource, selection?: MarketplaceRequestSelection) => Promise<GitHubRelease>;
  },
  devicePlatform: string = targetPlatform(),
): Promise<LocalPlan> {
  if (localBundle.source !== "local") throw new Error("local development requires a local bundle");
  const selected = new Set(localIds);
  if (!selected.size || selected.size !== localIds.length) throw new Error("select distinct local mods");
  const local = localBundle.meta.mods.filter((mod) => selected.has(mod.manifest.id));
  if (local.length !== selected.size || local.some((mod) => isCore(mod.manifest.id) || mod.manifest.schema !== 3))
    throw new Error("selected local mod is missing or invalid");
  const previous = new Map((installed?.mods ?? []).map((mod) => [mod.id, mod]));
  if (previous.size !== (installed?.mods.length ?? 0)) throw new Error("duplicate installed mod id");
  const requested = additional ? await resolveRequestedMods(additional.sources, additional.readLatest) : new Map<string, GitHubRelease>();
  for (const id of requested.keys())
    if (selected.has(id)) throw new Error(`mod id ${id} is selected from both a local directory and a repository`);
  const kept = (installed?.mods ?? []).filter((mod) => !selected.has(mod.id) && !requested.has(mod.id));
  const dropped = kept.filter((mod) => mod.incompatible);
  const retained = kept.filter((mod) => !mod.incompatible);
  const releases = installed ? await fetchInstalledMods({ ...installed, mods: retained.filter((mod) => !mod.local) }, readExact) : [];
  releases.push(...requested.values());
  const retainedLocal = await retainedLocalMods(retained, readLocal);
  const platform = localPlatformBundle(localBundle);
  validatePlatform(platform);
  const base = await composeMods(platform, releases);
  for (const mod of local) retainedLocal.push(await localBuildRelease(localBundle, mod));
  const bundle = await composeLocalMods(base, retainedLocal);
  const plan = await makePlan(bundle, { mods: [...retained.map((mod) => mod.id), ...requested.keys(), ...localIds], bootStart: false }, firmware, devicePlatform);
  if (!fitsRamInstall(plan))
    throw new Error("install exceeds RAM size limit");
  plan.warnings.push(...dropped.map(incompatibleNote));
  const changes: LocalPlan["changes"] = retained.map((mod) => ({
    id: mod.id, action: "keep",
    from: installedIdentity(mod),
    to: { version: mod.version, identity: mod.release?.identity ?? null,
      ...(mod.local ? { localSha256: mod.local.sha256 } : {}),
      capabilities: mod.release?.manifest.capabilities ?? mod.local?.meta.manifest.capabilities ?? [] },
  }));
  for (const mod of dropped) changes.push({ id: mod.id, action: "remove", from: installedIdentity(mod), to: null });
  for (const [id, release] of requested) {
    const old = previous.get(id);
    const identity = releaseIdentity(release);
    changes.push({
      id, action: old ? releaseAction(old, identity) : "add",
      from: old ? installedIdentity(old) : null,
      to: { version: release.mod.meta.manifest.version, identity,
        capabilities: release.mod.meta.manifest.capabilities ?? [], panel: !!release.mod.meta.panel },
    });
  }
  for (const mod of local) {
    const old = previous.get(mod.manifest.id);
    changes.push({
      id: mod.manifest.id, action: old ? "replace-with-local" : "add-local",
      from: old ? installedIdentity(old) : null,
      to: { version: mod.manifest.version, identity: null, capabilities: mod.manifest.capabilities ?? [], panel: !!mod.manifest.web?.panel },
    });
  }
  return { bundle, plan, changes };
}

/** Preview latest releases from installed sources (an incompatible mod's too); never infer a source for legacy mods. */
export async function planMarketplaceUpdates(
  platform: Bundle,
  installed: InstalledMods | null,
  remove: string[],
  firmware: string | null,
  readExact: (source: ModSource, identity: ModReleaseIdentity) => Promise<GitHubRelease>,
  readLatest: (source: ModSource, selection?: MarketplaceUpdateSelection) => Promise<GitHubRelease>,
  readLocal?: (mod: InstalledMod) => Promise<LocalModRelease>,
  devicePlatform: string = targetPlatform(),
): Promise<MarketplacePlan> {
  const removed = new Set(remove);
  const legacy = (installed?.mods ?? []).filter((mod) => !removed.has(mod.id) && !mod.release && !mod.local && !mod.incompatible);
  if (legacy.length) throw new Error(`legacy mods need an explicit repository or removal: ${legacy.map((mod) => mod.id).join(", ")}`);
  const sourceOf = (mod: InstalledMod) => mod.release?.identity.source ?? mod.incompatible?.source;
  const expected = new Map((installed?.mods ?? []).filter((mod) => !removed.has(mod.id) && sourceOf(mod))
    .map((mod) => [mod.id, mod]));
  const sources = [...expected.values()].map((mod) => ({ source: modSource(sourceOf(mod)!), id: mod.id }));
  const trustedReleases = new WeakSet<GitHubRelease>();
  const readUpdate = async (source: ModSource, selection?: Pick<MarketplaceModSelection, "id">) => {
    const mod = selection && expected.get(selection.id);
    if (!mod) throw new Error("missing installed update selection");
    const previous = mod.release?.identity;
    const retain = async () => {
      if (!installed) throw new Error("installed snapshot unavailable");
      const [retained] = await fetchInstalledMods({ ...installed, mods: [mod] }, readExact);
      trustedReleases.add(retained);
      return retained;
    };
    let release: GitHubRelease;
    try {
      release = await readLatest(source, {
        id: mod.id, ...(previous ? { installed: { tag: previous.tag, sha256: previous.sha256 } } : {}),
      });
    } catch (error) {
      if (!(error instanceof IncompatibleModError)) throw error;
      // no update for this host: a compatible install stays, an incompatible one is dropped with its note
      return previous ? retain() : null;
    }
    if (!sameModSource(release.source, source))
      throw new Error(`resolved source changed for ${source.url}; select the new source explicitly`);
    const verified = await verifyModReleaseIdentity(source, releaseIdentity(release), release.archive);
    if (verified.mod.meta.manifest.id !== mod.id)
      throw new Error(`${source.url}: latest release changed mod ID; select it explicitly instead`);
    // an incompatible mod cannot stay: its source's current release replaces it, whatever its version
    if (!previous) {
      trustedReleases.add(verified);
      return verified;
    }
    if (verified.tag === previous.tag && verified.digest !== previous.sha256)
      throw new Error(`${mod.id}: installed variant is unavailable; select a variant explicitly`);
    if (lt(verified.mod.meta.manifest.version, mod.version)) return retain();
    trustedReleases.add(verified);
    return verified;
  };
  const selection = validateMarketplaceInput(platform, installed, remove);
  const requested = await resolveRequestedMods(sources, readUpdate, trustedReleases);
  return planMarketplaceResolved(platform, installed, requested, selection, firmware, readExact, [], readLocal, devicePlatform);
}

async function retainedLocalMods(mods: InstalledMod[], readLocal?: (mod: InstalledMod) => Promise<LocalModRelease>): Promise<LocalModRelease[]> {
  const result: LocalModRelease[] = [];
  for (const mod of mods.filter((item) => item.local)) {
    if (!readLocal) throw new Error(`cannot read installed local mod ${mod.id}`);
    const local = await readLocal(mod);
    if (local.sha256 !== mod.local!.sha256 || stableJson(local.mod.meta) !== stableJson(mod.local!.meta))
      throw new Error(`installed local mod changed: ${mod.id}`);
    result.push(local);
  }
  return result;
}

function validateMarketplaceInput(
  platform: Bundle, installed: InstalledMods | null, remove: string[],
): { previous: Map<string, InstalledMod>; removed: Set<string> } {
  validatePlatform(platform);
  const previous = new Map((installed?.mods ?? []).map((mod) => [mod.id, mod]));
  if (previous.size !== (installed?.mods.length ?? 0)) throw new Error("duplicate installed mod id");
  const removed = new Set(remove);
  if (removed.size !== remove.length) throw new Error("duplicate removed mod id");
  for (const id of removed)
    if (!previous.has(id)) throw new Error(`cannot remove ${id}: not installed`);
  return { previous, removed };
}

async function planMarketplaceResolved(
  platform: Bundle,
  installed: InstalledMods | null,
  requested: Map<string, GitHubRelease>,
  selection: { previous: Map<string, InstalledMod>; removed: Set<string> },
  firmware: string | null,
  readExact: (source: ModSource, identity: ModReleaseIdentity) => Promise<GitHubRelease>,
  local: LocalModRelease[] = [],
  readLocal?: (mod: InstalledMod) => Promise<LocalModRelease>,
  devicePlatform: string = targetPlatform(),
): Promise<MarketplacePlan> {
  const { previous, removed } = selection;
  for (const id of requested.keys()) {
    if (removed.has(id)) throw new Error(`${id}: cannot remove and select a repository together`);
  }
  const requestedLocal = new Map<string, LocalModRelease>();
  for (const item of local) {
    const id = item.mod.meta.manifest.id;
    if (requested.has(id) || requestedLocal.has(id)) throw new Error(`duplicate requested mod id ${id}`);
    if (removed.has(id)) throw new Error(`${id}: cannot remove and select a ZIP together`);
    requestedLocal.set(id, item);
  }
  const kept = (installed?.mods ?? []).filter((mod) => !removed.has(mod.id) && !requested.has(mod.id) && !requestedLocal.has(mod.id));
  const dropped = new Set(kept.filter((mod) => mod.incompatible).map((mod) => mod.id));
  const retained = kept.filter((mod) => !dropped.has(mod.id));
  const legacy = retained.filter((mod) => !mod.release && !mod.local).map((mod) => mod.id);
  if (legacy.length) throw new Error(`legacy mods need an explicit repository or removal: ${legacy.join(", ")}`);
  const releases = installed
    ? await fetchInstalledMods({ ...installed, mods: retained.filter((mod) => !mod.local) }, readExact)
    : [];
  const locals = [...await retainedLocalMods(retained, readLocal), ...requestedLocal.values()];
  releases.push(...requested.values());
  const bundle = await composeLocalMods(await composeMods(platform, releases), locals);
  const plan = await makePlan(bundle, { mods: [...releases.map((release) => release.mod.meta.manifest.id), ...locals.map((item) => item.mod.meta.manifest.id)], bootStart: false }, firmware, devicePlatform);
  const changes: MarketplaceChange[] = [];
  for (const mod of installed?.mods ?? []) {
    const from = installedIdentity(mod);
    if (dropped.has(mod.id)) plan.warnings.push(incompatibleNote(mod));
    if (removed.has(mod.id) || dropped.has(mod.id)) { changes.push({ id: mod.id, action: "remove", from, to: null }); continue; }
    const local = locals.find((item) => item.mod.meta.manifest.id === mod.id);
    if (local) {
      const manifest = local.mod.meta.manifest;
      changes.push({ id: mod.id, action: mod.local?.sha256 === local.sha256 ? "keep" : mod.release || mod.incompatible?.source ? "replace-source" : mod.local ? "update" : "migrate",
        from, to: { version: manifest.version, identity: null, localSha256: local.sha256,
          capabilities: manifest.capabilities ?? [], panel: !!local.mod.meta.panel } });
      continue;
    }
    const release = releases.find((item) => item.mod.meta.manifest.id === mod.id);
    if (!release) throw new Error(`missing selected release for ${mod.id}`);
    const identity = releaseIdentity(release);
    const to = { version: release.mod.meta.manifest.version, identity,
      capabilities: release.mod.meta.manifest.capabilities ?? [], panel: !!release.mod.meta.panel };
    const action = releaseAction(mod, identity);
    changes.push({ id: mod.id, action, from, to });
  }
  for (const release of releases) {
    if (previous.has(release.mod.meta.manifest.id)) continue;
    changes.push({ id: release.mod.meta.manifest.id, action: "add", from: null, to: {
      version: release.mod.meta.manifest.version, identity: releaseIdentity(release),
      capabilities: release.mod.meta.manifest.capabilities ?? [], panel: !!release.mod.meta.panel,
    } });
  }
  for (const local of locals) {
    const manifest = local.mod.meta.manifest;
    if (!previous.has(manifest.id)) changes.push({ id: manifest.id, action: "add", from: null,
      to: { version: manifest.version, identity: null, localSha256: local.sha256,
        capabilities: manifest.capabilities ?? [], panel: !!local.mod.meta.panel } });
  }
  return { bundle, plan, changes };
}

/** Prepare a complete set for preview; no device writes or implicit mod discovery. */
export async function planMarketplace(
  platform: Bundle,
  installed: InstalledMods | null,
  sources: MarketplaceRequest[],
  remove: string[],
  firmware: string | null,
  readExact: (source: ModSource, identity: ModReleaseIdentity) => Promise<GitHubRelease>,
  readLatest: (source: ModSource, selection?: MarketplaceRequestSelection) => Promise<GitHubRelease>,
  local: LocalModRelease[] = [],
  readLocal?: (mod: InstalledMod) => Promise<LocalModRelease>,
  devicePlatform: string = targetPlatform(),
): Promise<MarketplacePlan> {
  const selection = validateMarketplaceInput(platform, installed, remove);
  const requested = await resolveRequestedMods(sources, readLatest);
  return planMarketplaceResolved(platform, installed, requested, selection, firmware, readExact, local, readLocal, devicePlatform);
}
