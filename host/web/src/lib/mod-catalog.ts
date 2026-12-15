import { authorNames, modMaturity, supportsFirmware, type Manifest, type ModMaturity } from "#core/mod/manifest.ts";
import type { Bundle } from "#core/bundle.ts";
import { device } from "#core/contract.ts";
import { compareModCounts, type KnownMod } from "#core/mod/proxy.ts";
import type { ModSource } from "#core/mod/source.ts";
import type { InstalledMod } from "#core/mod/installed.ts";
import { matchesTrust, type ModTrust, type TrustRole } from "#core/mod/trust.ts";
import { gt, prerelease, rcompare, satisfies, valid } from "semver";

export interface LocalCheckout { id: string; directory: string; manifest?: Manifest; sha256?: string }

export type ListedMod =
  | { kind: "local"; mod: LocalCheckout }
  | { kind: "installed"; mod: InstalledMod }
  | { kind: "remote"; mod: KnownMod & { trust?: ModTrust }; local?: LocalCheckout };

export const LOCAL_VERSION = "local";
export const INSTALLED_LOCAL_VERSION = "installed-local";

export interface VersionOption { value: string; label: string; disabled?: boolean }

export function localCheckoutSha256(bundle: Bundle | null, id: string): string | undefined {
  const bytes = bundle?.files.get(`mods/${id}/${device.files.mod_release}`);
  if (!bytes) return undefined;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
        "local" in parsed && parsed.local === true &&
        "sha256" in parsed && typeof parsed.sha256 === "string") {
      return parsed.sha256;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function isSameLocalBuild(
  installed: Pick<InstalledMod, "local"> | undefined,
  local: Pick<LocalCheckout, "sha256"> | undefined,
): boolean {
  return !!installed?.local?.sha256 && !!local?.sha256 && installed.local.sha256 === local.sha256;
}

export function hasLocalUpdate(
  installed: Pick<InstalledMod, "version" | "local"> | undefined,
  local: Pick<LocalCheckout, "manifest" | "sha256"> | undefined,
): boolean {
  if (!installed?.local || !local?.manifest) return false;
  if (local.sha256) return installed.local.sha256 !== local.sha256;
  return installed.version !== local.manifest.version;
}

/** Dropdown entries: the releases of one mod (newest first), then its local checkout / installed local build. */
export function versionOptions(
  releases: (Pick<KnownMod, "tag" | "version" | "sha256"> & { yanked?: string })[],
  isInstalled: (release: Pick<KnownMod, "tag" | "sha256">) => boolean,
  local?: { manifest?: Manifest; sha256?: string },
  installedLocal?: Pick<InstalledMod, "version" | "local">,
): VersionOption[] {
  const latest = releases.find((mod) => mod.yanked === undefined && !prerelease(mod.version));
  const options = releases.map((mod): VersionOption => {
    const notes = [mod === latest ? "latest" : "", isInstalled(mod) ? "installed" : ""].filter(Boolean);
    const variant = releases.filter((other) => other.tag === mod.tag).length > 1 ? ` · ${mod.sha256}` : "";
    return { value: modVariantKey(mod), label: `v${mod.version}${notes.length ? ` (${notes.join(", ")})` : ""}${variant}` };
  });
  if (local && installedLocal?.local && isSameLocalBuild(installedLocal, local)) {
    options.push({ value: LOCAL_VERSION, label: `v${local.manifest?.version ?? installedLocal.version} (local, installed)` });
  } else {
    if (local) {
      const rebuilt = !!installedLocal?.local && local.manifest?.version === installedLocal.version;
      options.push({
        value: LOCAL_VERSION,
        label: local.manifest ? `v${local.manifest.version} (${rebuilt ? "local, rebuilt" : "local"})` : "Local checkout",
      });
    }
    if (installedLocal?.local) {
      options.push({ value: INSTALLED_LOCAL_VERSION, label: `v${installedLocal.version} (installed, local)` });
    }
  }
  return options;
}

export const modSelectionKey = (mod: Pick<KnownMod, "source" | "id">) => `${mod.source.url}\0${mod.id}`;
export const modVariantKey = (mod: Pick<KnownMod, "tag" | "sha256">) => `${mod.tag}:${mod.sha256}`;

export function isInstalledRelease(mod: KnownMod, installed: InstalledMod[]): boolean {
  return installed.some((item) => item.id === mod.id && item.release?.identity.source === mod.source.url &&
    item.release.identity.tag === mod.tag && item.release.identity.sha256 === mod.sha256);
}

export function availableUpdates(mod: InstalledMod, choices: KnownMod[]): KnownMod[] {
  if (!mod.release || !valid(mod.version)) return [];
  const updates = choices.filter((choice) => choice.id === mod.id &&
    choice.source.url === mod.release!.identity.source && choice.yanked === undefined &&
    !prerelease(choice.version) && gt(choice.version, mod.version));
  if (!updates.length) return [];
  updates.sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag) || a.sha256.localeCompare(b.sha256));
  return updates.filter((choice) => choice.version === updates[0].version);
}

/** Installed without a release source (an install from before the marketplace): it must be migrated or removed. */
export const isLegacyMod = (mod: InstalledMod): boolean => !mod.release && !mod.local;

export function marketplaceSelection(
  mod: KnownMod, selected: boolean, installed: InstalledMod[], requests: KnownMod[], removed: string[],
): { requests: KnownMod[]; removed: string[] } {
  const previous = installed.find((item) => item.id === mod.id);
  const next = requests.filter((item) => item.id !== mod.id);
  // unselecting a mod that is installed from this source, locally, or as a legacy mod removes it
  if (selected) return { requests: next, removed: previous && (isLegacyMod(previous) || !!previous.local || previous.release?.identity.source === mod.source.url)
    ? [...new Set([...removed, mod.id])] : removed };
  return {
    requests: isInstalledRelease(mod, installed) ? next : [...next, mod],
    removed: removed.filter((id) => id !== mod.id),
  };
}

export function catalogChoices<T extends KnownMod & { trusted: boolean }>(
  mods: T[], installed: InstalledMod[], allowUntrusted: boolean, platform: string, firmware: string, allowUnknown = false, sdk = device.sdk,
): T[] {
  const permitted = mods.filter((mod) => allowUntrusted || mod.trusted);
  const compatible = compatibleReleases(permitted, platform, firmware, allowUnknown, sdk);
  const selected = new Set(compatible);
  return mods.filter((mod) => selected.has(mod) || permitted.includes(mod) && isInstalledRelease(mod, installed))
    .sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag));
}

export function compatibleManifest(manifest: Manifest, platform: string, firmware: string, allowUnknown = false, sdk = device.sdk): boolean {
  if (!firmware) return allowUnknown;
  if (manifest.schema === 2) return !manifest.firmware || manifest.firmware.includes(firmware);
  if (!satisfies(sdk, manifest.sdk)) return false;
  const normalized = firmware.split(".").map((part) => String(Number(part))).join(".");
  if (!valid(normalized)) throw new Error("The connected goggles have an invalid firmware version.");
  return supportsFirmware(manifest, platform, firmware);
}

export function compatibleReleases<T extends KnownMod>(mods: T[], platform: string, firmware: string, allowUnknown = false, sdk = device.sdk): T[] {
  return mods.filter((mod) => mod.yanked === undefined &&
    compatibleManifest(mod.manifest, platform, firmware, allowUnknown, sdk))
    .sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag));
}

export function catalogReleases(mods: KnownMod[], variants: Record<string, string>): KnownMod[] {
  const grouped = new Map<string, KnownMod[]>();
  for (const mod of mods) {
    const key = modSelectionKey(mod);
    const releases = grouped.get(key) ?? [];
    releases.push(mod);
    grouped.set(key, releases);
  }
  return [...grouped.entries()].map(([key, releases]) =>
    releases.find((mod) => modVariantKey(mod) === variants[key]) ?? releases[0]);
}

export function spdxLicenseUrl(license: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(license) ||
      /^(?:LicenseRef-|DocumentRef-|NONE$|NOASSERTION$)/i.test(license)) return null;
  return `https://spdx.org/licenses/${license}.html`;
}

export function safeModLink(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function isGitHubSource(source: ModSource | undefined, url: string | null): boolean {
  return !!source || !!url && new URL(url).hostname === "github.com";
}

type OneOrMany<T extends string> = T | "all" | readonly T[];

/** The values a filter allows; null when it allows everything ("all", or nothing checked). */
const allowed = <T extends string>(value: OneOrMany<T>): readonly T[] | null =>
  typeof value === "string" ? value === "all" ? null : [value as T] : value.length ? value : null;

/** A filter takes one value or several; a mod passes when it matches any of them. */
export function filterMods(
  mods: ListedMod[], query: string, origin: OneOrMany<"local" | "remote">,
  status: OneOrMany<ModMaturity>, sort: "name" | "stars" | "downloads" | "attestations" | "author",
  attested: "all" | "yes" | "no" = "all",
  trust: OneOrMany<TrustRole> = "all",
): ListedMod[] {
  const origins = allowed(origin), statuses = allowed(status), trusts = allowed(trust);
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return mods.filter((item) => {
    const { kind, mod } = item;
    const local = item.kind === "remote" ? item.local : undefined;
    const itemOrigin = kind === "installed" ? (mod.release ? "remote" : "local") : kind;
    const hasLocal = kind === "remote" && !!local;
    if (origins && !origins.some((wanted) => wanted === itemOrigin || wanted === "local" && hasLocal)) return false;
    const manifest = kind === "installed" ? mod.release?.manifest ?? mod.local?.meta.manifest : mod.manifest;
    if (statuses && (!manifest || !statuses.includes(modMaturity(manifest)))) return false;
    const count = kind === "remote" ? mod.attestations : 0;
    if (attested === "yes" && !count || attested === "no" && count) return false;
    if (trusts && !(kind === "remote" && mod.trust && trusts.some((wanted) => matchesTrust(mod.trust!, wanted)))) return false;
    const text = [
      mod.id, manifest?.name, manifest?.summary, manifest?.description, manifest?.version,
      manifest?.license, ...(manifest ? authorNames(manifest) : []),
      ...(manifest?.schema === 3 ? Object.entries(manifest.platforms).flat() : manifest?.firmware ?? []),
      ...(manifest?.capabilities ?? []), manifest?.schema === 3 ? manifest.sdk : undefined,
      ...Object.entries(manifest?.requires ?? {}).flat(), ...Object.entries(manifest?.conflicts ?? {}).flat(),
      kind === "remote" ? mod.source.url : undefined,
    ].filter((value): value is string => typeof value === "string").join(" ").toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  }).sort((a, b) => {
    if (sort === "attestations") {
      const order = compareModCounts(a.kind === "remote" ? a.mod.attestations : null, b.kind === "remote" ? b.mod.attestations : null);
      if (order) return order;
    }
    if (sort === "stars" || sort === "downloads") {
      const order = compareModCounts(a.kind === "remote" ? a.mod[sort] : null, b.kind === "remote" ? b.mod[sort] : null);
      if (order) return order;
    }
    const manifestFor = (item: ListedMod) => item.kind === "installed"
      ? item.mod.release?.manifest ?? item.mod.local?.meta.manifest : item.mod.manifest;
    if (sort === "author") {
      const aManifest = manifestFor(a), bManifest = manifestFor(b);
      const aAuthor = aManifest && authorNames(aManifest)[0];
      const bAuthor = bManifest && authorNames(bManifest)[0];
      if (!aAuthor && bAuthor) return 1;
      if (aAuthor && !bAuthor) return -1;
      if (aAuthor && bAuthor) {
        const order = aAuthor.localeCompare(bAuthor);
        if (order) return order;
      }
    }
    return (manifestFor(a)?.name ?? a.mod.id).localeCompare(manifestFor(b)?.name ?? b.mod.id)
      || a.mod.id.localeCompare(b.mod.id)
      || a.kind.localeCompare(b.kind)
      || (a.kind === "remote" && b.kind === "remote" ? a.mod.source.url.localeCompare(b.mod.source.url) : 0);
  });
}

export const maturityLabel = (maturity: ModMaturity) =>
  maturity === "eol" ? "End of Life" : maturity[0].toUpperCase() + maturity.slice(1);

/** Repositories of the mods preselected on the first installation. */
export const DEFAULT_MODS = [
  "https://github.com/tinkerglass-org/tinkerglass-mod-analog",
  "https://github.com/tinkerglass-org/tinkerglass-mod-osd-fonts",
  "https://github.com/tinkerglass-org/tinkerglass-mod-background",
  "https://github.com/tinkerglass-org/tinkerglass-mod-sounds",
];
