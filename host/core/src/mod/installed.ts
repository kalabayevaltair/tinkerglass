import { sha256Hex, type FileEntry } from "../bundle.ts";
import { device, flatLayoutAt } from "../contract.ts";
import { FLAT_INDEX, flatIndexFiles, parseFlatIndex } from "../flat.ts";
import type { LinkGoggles } from "../goggles.ts";
import type { GitHubRelease } from "../github-mod.ts";
import { validateManifest, type Manifest } from "./manifest.ts";
import { modReleaseIdentity, verifyModReleaseIdentity, type ModReleaseIdentity } from "./identity.ts";
import { modSource, type ModSource } from "./source.ts";
import { readModRelease, writeModRelease, type ModReleaseMeta, type PanelFile } from "./release.ts";
import type { LocalModRelease } from "./compose.ts";
import type { TgdStatus } from "../tgd.ts";
import { valid } from "semver";

export interface InstalledMod {
  id: string;
  version: string;
  release: { identity: ModReleaseIdentity; manifest: Manifest; files: FileEntry[];
    panel?: { meta: NonNullable<ModReleaseMeta["panel"]>; stored: boolean } } | null;
  local?: { sha256: string; meta: ModReleaseMeta; images?: FileEntry[] };
  /** Its stored metadata is intact but this host's schema rejects it: built for another tinkerglass
   *  version. Only id, version and the repository it came from are known; no plan keeps it. */
  incompatible?: { reason: string; source?: string };
}

/** Why a plan leaves an incompatible mod out. */
export function incompatibleNote(mod: InstalledMod): string {
  return `${mod.id} ${mod.version} was built for another tinkerglass version and is removed: install its current release`;
}

/** The stored metadata is intact but its format is not this host's: the mod is incompatible, not the install broken. */
class IncompatibleMetadata extends Error {}
const schema = <T>(check: () => T): T => {
  try { return check(); }
  catch (error) { throw new IncompatibleMetadata(error instanceof Error ? error.message : String(error)); }
};
const knownSource = (value: unknown): string | undefined => {
  try { return typeof value === "string" ? modSource(value).url : undefined; } catch { return undefined; }
};

export interface InstalledMods {
  dir: string;
  version: string;
  ram?: boolean;
  mods: InstalledMod[];
  /** flat layout (Goggles N3) only: the mod files that are not below `dir`, by bundle path */
  flat?: Record<string, string>;
}

/** Where an installed file is on the goggles. */
export function installedPath(snapshot: Pick<InstalledMods, "dir" | "flat">, path: string): string {
  return snapshot.flat ? snapshot.flat[path] ?? `${snapshot.dir}/${path}` : `${device.paths.vendor_root}/${snapshot.dir}/${path}`;
}

function sameInstall(a: TgdStatus | null, b: TgdStatus | null): boolean {
  return !!a?.installed && !!b?.installed && a.dir === b.dir && a.version === b.version && !!a.ram === !!b.ram &&
    !!a.mods && !!b.mods && a.mods.length === b.mods.length &&
    a.mods.every((mod, i) => mod.id === b.mods![i].id && mod.version === b.mods![i].version && mod.kind === b.mods![i].kind);
}

/** Read the indexed release identities of the current installed set. Legacy mods have no release identity. */
export async function readInstalledMods(g: LinkGoggles): Promise<InstalledMods | null> {
  return readInstalledModsFrom(() => g.status(), async (path, limit) => {
    const bytes = await g.link.readWhole(path, limit + 1);
    if (!bytes) throw new Error(`installed file missing: ${path}`);
    if (bytes.length > limit) throw new Error(`installed file exceeds size limit: ${path}`);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  });
}

/** Read the same snapshot over a control link or another bounded, read-only transport. */
export async function readInstalledModsFrom(
  readStatus: () => Promise<TgdStatus | null>,
  readText: (path: string, limit: number) => Promise<string>,
): Promise<InstalledMods | null> {
  const bounded = async (path: string, limit: number): Promise<string> => {
    const text = await readText(path, limit);
    if (new TextEncoder().encode(text).length > limit) throw new Error(`installed file exceeds size limit: ${path}`);
    return text;
  };
  const current = await readStatus();
  if (!current) return null;
  if (current.index_error) throw new Error(`installed index: ${current.index_error}`);
  if (!current.installed) return null;
  const flat = flatLayoutAt(current.dir);
  if (!current.dir || !(flat || /^v[A-Za-z0-9._+-]{1,63}-[0-9a-f]{8}$/.test(current.dir)) ||
      !current.version || !Array.isArray(current.mods))
    throw new Error("invalid installed status");
  const root = flat ? current.dir : `${device.paths.vendor_root}/${current.dir}`;
  const index = await bounded(`${root}/${flat ? FLAT_INDEX : device.files.index}`, (device.limits.max_files + 256) * 1024);
  const files = new Map<string, { hash: string; size: number; mode: string; label: string }>();
  const flatFiles = flat && flatIndexFiles(index, flat), flatPaths: Record<string, string> = {};
  const indexMods: { id: string; version: string; kind: string }[] = [];
  let version = "", id = "", header = false;
  if (flatFiles) {
    const info = parseFlatIndex(index);
    if (!info) throw new Error("invalid installed index header");
    ({ version, id } = info);
    indexMods.push(...info.mods);
    header = true;
  } else for (const line of index.split("\n")) {
    if (!line) continue;
    const fields = line.split(" ");
    if (!header) {
      if (line !== `tinkerglass-index ${device.index_format}`) throw new Error("invalid installed index header");
      header = true;
    } else if (fields[0] === "version" && fields.length === 2 && !version) version = fields[1];
    else if (fields[0] === "id" && fields.length === 2 && !id) id = fields[1];
    else if (fields[0] === "mod" && fields.length === 4) indexMods.push({ id: fields[1], version: fields[2], kind: fields[3] });
    else if (fields[0] === "file") {
      const [, path, mode, label, hash, size] = fields;
      if (fields.length !== 6 || !path || path.length > device.limits.max_path ||
          !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path) ||
          path.split("/").some((part) => part === "." || part === "..") ||
          !/^[0-9a-f]{64}$/.test(hash) || !/^\d+$/.test(size) || !Number.isSafeInteger(Number(size)) ||
          files.has(path) || files.size >= device.limits.max_files)
        throw new Error("invalid installed index file");
      files.set(path, { mode, label, hash, size: Number(size) });
    }
  }
  if (!header || version !== current.version || !/^[0-9a-f]{8}$/.test(id) ||
      (!flat && current.dir !== `v${version}-${id}`) || indexMods.length !== current.mods.length ||
      indexMods.some((mod, i) => mod.id !== current.mods![i].id || mod.version !== current.mods![i].version ||
        mod.kind !== current.mods![i].kind))
    throw new Error("installed index does not match status");
  // a flat index has no labels, and its id covers the menu before its paths were rewritten
  const find = (path: string, label: string) => {
    const entry = flatFiles?.find(path);
    if (!entry) return files.get(path);
    if (entry.dest !== `${root}/${path}`) flatPaths[path] = entry.dest;
    return { ...entry, label };
  };
  const indexedPaths = [...(flatFiles?.files ?? files).keys()];
  const list = [...files].map(([path, file]) => `${path} ${file.hash}\n`).join("");
  if (!flat && (await sha256Hex(new TextEncoder().encode(list))).slice(0, 8) !== id)
    throw new Error("installed index identity mismatch");
  const mods: InstalledMod[] = [];
  const seen = new Set<string>();
  for (const mod of current.mods) {
    if (!/^(core\.)?[a-z][a-z0-9_]{1,31}$/.test(mod.id) || seen.has(mod.id) ||
        (mod.kind !== "core" && mod.kind !== "mod") || (mod.id.startsWith("core.") !== (mod.kind === "core")))
      throw new Error("invalid installed mod list");
    seen.add(mod.id);
    if (mod.kind === "core") continue;
    const path = `mods/${mod.id}/${device.files.mod_release}`;
    const entry = find(path, "file");
    if (!entry) { mods.push({ id: mod.id, version: mod.version, release: null }); continue; }
    if (entry.mode !== "0644" || entry.label !== "file" || entry.size > device.limits.ram_bytes)
      throw new Error(`invalid installed metadata entry for ${mod.id}`);
    const text = await bounded(`${root}/${path}`, entry.size);
    const bytes = new TextEncoder().encode(text);
    if (bytes.length !== entry.size || await sha256Hex(bytes) !== entry.hash)
      throw new Error(`installed metadata hash mismatch for ${mod.id}`);
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid installed metadata for ${mod.id}`);
    const data = value as Record<string, unknown>;
    try {
      const paths = new Set<string>();
      const entryFor = (file: Record<string, unknown>, filePath: string, panel = false): FileEntry => {
        if (paths.has(filePath))
          throw new Error(data.local === true ? `invalid local file for ${mod.id}` : `invalid installed files for ${mod.id}`);
        const indexed = find(filePath, panel ? "file" : String(file.label));
        if (!indexed || indexed.hash !== file.sha256 || indexed.size !== file.size ||
            indexed.mode !== (panel ? "0644" : file.mode) || indexed.label !== (panel ? "file" : file.label) ||
            (indexed.mode !== "0644" && indexed.mode !== "0755") ||
            (indexed.label !== "exec" && indexed.label !== "lib" && indexed.label !== "file"))
          throw new Error(`installed file metadata mismatch for ${filePath}`);
        paths.add(filePath);
        return { path: filePath, sha256: indexed.hash, size: indexed.size, mode: indexed.mode, label: indexed.label };
      };
      const nativeFiles = (items: unknown[]): FileEntry[] => items.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item) || !("path" in item) ||
            typeof item.path !== "string" || !item.path.startsWith(`mods/${mod.id}/`) || item.path === path)
          throw new Error(data.local === true ? `invalid local file for ${mod.id}` : `invalid installed files for ${mod.id}`);
        return entryFor(item, item.path);
      });
      if (data.local === true) {
        if (data.schema !== 1 || typeof data.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.sha256) ||
            !data.mod || typeof data.mod !== "object" || Array.isArray(data.mod))
          throw new IncompatibleMetadata("unknown local metadata format");
        const meta = data.mod as Record<string, unknown>;
        if (meta.schema !== 1 || typeof meta.sdk !== "string" || valid(meta.sdk) !== meta.sdk || !Array.isArray(meta.files))
          throw new IncompatibleMetadata("unknown local release format");
        // schema-independent checks first: an old manifest that cannot be validated still must
        // not hide a wrong file list, or a native or panel file that disagrees with the index
        const localFiles = nativeFiles(meta.files);
        let panel: ModReleaseMeta["panel"];
        if (meta.panel !== undefined) {
          if (!meta.panel || typeof meta.panel !== "object" || Array.isArray(meta.panel) ||
              !("entry" in meta.panel) || typeof meta.panel.entry !== "string" ||
              !("files" in meta.panel) || !Array.isArray(meta.panel.files))
            throw new Error(`invalid local panel for ${mod.id}`);
          const panelFiles: PanelFile[] = meta.panel.files.map((item: unknown) => {
            if (!item || typeof item !== "object" || Array.isArray(item) || !("path" in item) || typeof item.path !== "string" ||
                !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(item.path) ||
                item.path.split("/").some((part) => part === "." || part === ".."))
              throw new Error(`invalid local panel file for ${mod.id}`);
            const entry = entryFor(item, `mods/${mod.id}/${device.files.mod_panel}/${item.path}`, true);
            return { path: item.path, size: entry.size, sha256: entry.sha256 };
          });
          const entry = meta.panel.entry;
          if (!panelFiles.some((file) => file.path === entry))
            throw new Error(`local panel entry missing for ${mod.id}`);
          panel = { entry: meta.panel.entry, files: panelFiles };
        }
        const manifest = schema(() => validateManifest(meta.manifest, `installed ${mod.id}`));
        if (manifest.schema !== 3) throw new IncompatibleMetadata(`manifest schema ${manifest.schema}`);
        if (manifest.id !== mod.id || manifest.version !== mod.version)
          throw new Error(`installed local identity mismatch for ${mod.id}`);
        const images: FileEntry[] = (manifest.images ?? []).map((image) => {
          const imagePath = `mods/${mod.id}/${device.files.mod_images}/${image}`;
          const indexed = find(imagePath, "file");
          if (!indexed || indexed.mode !== "0644" || indexed.label !== "file" || indexed.size > device.limits.ram_bytes ||
              paths.has(imagePath)) throw new Error(`invalid local image for ${mod.id}: ${image}`);
          paths.add(imagePath);
          return { path: imagePath, sha256: indexed.hash, size: indexed.size, mode: "0644", label: "file" };
        });
        if (!!manifest.web?.panel !== !!panel ||
            indexedPaths.some((p) => p.startsWith(`mods/${mod.id}/`) && p !== path && !paths.has(p)))
          throw new Error(`unlisted local file or panel mismatch for ${mod.id}`);
        mods.push({ id: mod.id, version: mod.version, release: null,
          local: { sha256: data.sha256, meta: { schema: 1, sdk: meta.sdk, manifest, files: localFiles, ...(panel ? { panel } : {}) },
            ...(images.length ? { images } : {}) } });
        continue;
      }
      if (typeof data.source !== "string" || !data.mod || typeof data.mod !== "object" || Array.isArray(data.mod))
        throw new IncompatibleMetadata("unknown release metadata format");
      const source = schema(() => modSource(data.source as string));
      const identity = schema(() => modReleaseIdentity(data, source));
      const meta = data.mod as Record<string, unknown>;
      if (meta.schema !== 1 || typeof meta.sdk !== "string" || valid(meta.sdk) !== meta.sdk || !Array.isArray(meta.files))
        throw new IncompatibleMetadata("unknown release format");
      const releaseFiles = nativeFiles(meta.files);
      let panel: NonNullable<InstalledMod["release"]>["panel"];
      if (meta.panel !== undefined) {
        if (!meta.panel || typeof meta.panel !== "object" || Array.isArray(meta.panel) ||
            !("entry" in meta.panel) || typeof meta.panel.entry !== "string" ||
            !("files" in meta.panel) || !Array.isArray(meta.panel.files))
          throw new Error(`invalid installed panel for ${mod.id}`);
        const panelPaths = new Set<string>();
        let total = 0, present = 0;
        const panelFiles: PanelFile[] = meta.panel.files.map((item: unknown) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`invalid panel file for ${mod.id}`);
          const file = item as Record<string, unknown>;
          if (typeof file.path !== "string" || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(file.path) ||
              file.path.split("/").some((part) => part === "." || part === "..") || panelPaths.has(file.path) ||
              typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0 ||
              typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256) ||
              (total += file.size) > device.limits.ram_bytes)
            throw new Error(`invalid panel file for ${mod.id}`);
          panelPaths.add(file.path);
          const path = `mods/${mod.id}/${device.files.mod_panel}/${file.path}`;
          if (path.length > device.limits.max_path || paths.has(path)) throw new Error(`invalid panel path for ${mod.id}`);
          const indexed = find(path, "file");
          if (indexed) {
            if (indexed.hash !== file.sha256 || indexed.size !== file.size || indexed.mode !== "0644" || indexed.label !== "file")
              throw new Error(`installed panel metadata mismatch for ${path}`);
            paths.add(path);
            present++;
          }
          return { path: file.path, size: file.size, sha256: file.sha256 };
        });
        if (!panelFiles.length || panelFiles.length > device.limits.max_files ||
            !panelPaths.has(meta.panel.entry) || (present !== 0 && present !== panelFiles.length))
          throw new Error(`incomplete installed panel for ${mod.id}`);
        panel = { meta: { entry: meta.panel.entry, files: panelFiles }, stored: present > 0 };
      }
      const manifest = schema(() => validateManifest(meta.manifest, `installed ${mod.id}`));
      if (manifest.schema !== 3) throw new IncompatibleMetadata(`manifest schema ${manifest.schema}`);
      if (manifest.id !== mod.id || manifest.version !== mod.version ||
          (identity.tag !== manifest.version && identity.tag !== `v${manifest.version}`))
        throw new Error(`installed release identity mismatch for ${mod.id}`);

      if (!!manifest.web?.panel !== !!panel) throw new Error(`installed panel mismatch for ${mod.id}`);
      if (indexedPaths.some((p) => p.startsWith(`mods/${mod.id}/`) && p !== path && !paths.has(p)))
        throw new Error(`unlisted installed file for ${mod.id}`);
      mods.push({ id: mod.id, version: mod.version, release: { identity, manifest, files: releaseFiles, ...(panel ? { panel } : {}) } });
    } catch (error) {
      if (!(error instanceof IncompatibleMetadata)) throw error;
      const source = knownSource(data.source);
      mods.push({ id: mod.id, version: mod.version, release: null,
        incompatible: { reason: error.message, ...(source ? { source } : {}) } });
    }
  }
  if (!sameInstall(current, await readStatus())) throw new Error("installed set changed while reading");
  return { dir: current.dir, version: current.version, ram: !!current.ram, mods, ...(flat ? { flat: flatPaths } : {}) };
}

/** Read only the indexed panel files, without downloading the release or device binaries. */
export async function readInstalledPanel(
  snapshot: InstalledMods,
  mod: InstalledMod,
  read: (path: string, limit: number) => Promise<Uint8Array | null>,
): Promise<{ manifest: Manifest; entry: string; files: Map<string, Uint8Array> }> {
  if (!snapshot.mods.includes(mod)) throw new Error("panel does not belong to the installed snapshot");
  const manifest = mod.local?.meta.manifest ?? mod.release?.manifest;
  const panel = mod.local?.meta.panel ?? mod.release?.panel?.meta;
  if (!manifest || !panel) throw new Error("installed panel is unavailable; reinstall the mod");
  if (mod.release?.panel && !mod.release.panel.stored)
    throw new Error("panel is not stored on the goggles; reinstall the mod");
  const root = `mods/${mod.id}/${device.files.mod_panel}`;
  const files = new Map<string, Uint8Array>();
  let total = 0;
  for (const file of panel.files) {
    if ((total += file.size) > device.limits.ram_bytes) throw new Error("installed panel exceeds size limit");
    const bytes = await read(installedPath(snapshot, `${root}/${file.path}`), file.size);
    if (!bytes || bytes.length !== file.size || await sha256Hex(bytes) !== file.sha256)
      throw new Error(`installed panel hash mismatch for ${file.path}`);
    files.set(file.path, bytes);
  }
  if (!files.has(panel.entry)) throw new Error("installed panel entry missing");
  return { manifest, entry: panel.entry, files };
}

/** Reconstruct and revalidate a local mod from indexed device files. */
export async function readInstalledLocalMod(
  snapshot: InstalledMods,
  mod: InstalledMod,
  read: (path: string, limit: number) => Promise<Uint8Array | null>,
): Promise<LocalModRelease> {
  if (!mod.local) throw new Error(`no local release for ${mod.id}`);
  const { meta, sha256 } = mod.local;
  const fileData = new Map<string, Uint8Array>();
  const panelData = new Map<string, Uint8Array>();
  const imageData = new Map<string, Uint8Array>();
  let total = 0;
  const take = async (path: string, file: { size: number; sha256: string }): Promise<Uint8Array> => {
    if (!Number.isSafeInteger(file.size) || file.size < 0 || (total += file.size) > device.limits.ram_bytes)
      throw new Error(`local mod exceeds size limit: ${mod.id}`);
    const bytes = await read(installedPath(snapshot, path), file.size);
    if (!bytes || bytes.length !== file.size || await sha256Hex(bytes) !== file.sha256)
      throw new Error(`installed file hash mismatch for ${path}`);
    return bytes;
  };
  for (const file of meta.files) fileData.set(file.path, await take(file.path, file));
  for (const file of meta.panel?.files ?? [])
    panelData.set(file.path, await take(`mods/${mod.id}/${device.files.mod_panel}/${file.path}`, file));
  const prefix = `mods/${mod.id}/${device.files.mod_images}/`;
  for (const file of mod.local.images ?? [])
    imageData.set(file.path.slice(prefix.length), await take(file.path, file));
  return { sha256, mod: await readModRelease(writeModRelease(meta, fileData, panelData, imageData)) };
}

export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item);
}

/** Reconstruct the complete installed set from exact downloaded releases, or fail without a partial set. */
export async function fetchInstalledMods(
  snapshot: InstalledMods,
  read: (source: ModSource, identity: ModReleaseIdentity) => Promise<GitHubRelease>,
): Promise<GitHubRelease[]> {
  const legacy = snapshot.mods.filter((mod) => !mod.release).map((mod) => mod.id);
  if (legacy.length) throw new Error(`legacy mods need explicit migration: ${legacy.join(", ")}`);
  const releases: GitHubRelease[] = [];
  for (const mod of snapshot.mods) {
    const installed = mod.release;
    if (!installed) throw new Error(`missing release identity for ${mod.id}`);
    const source = modSource(installed.identity.source);
    let downloaded: GitHubRelease;
    try { downloaded = await read(source, installed.identity); }
    catch (error) {
      throw new Error(`cannot download installed release for ${mod.id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const release = await verifyModReleaseIdentity(source, installed.identity, downloaded.archive);
    // GitHub ids are hints: a recreated release keeps its tag and bytes but gets new ones
    if (downloaded.source.url !== installed.identity.source || downloaded.tag !== installed.identity.tag ||
        downloaded.digest !== installed.identity.sha256)
      throw new Error(`downloaded release identity changed for ${mod.id}`);
    if (release.mod.meta.manifest.id !== mod.id || release.mod.meta.manifest.version !== mod.version ||
        stableJson(release.mod.meta.manifest) !== stableJson(installed.manifest) ||
        stableJson([...release.mod.meta.files].sort((a, b) => a.path.localeCompare(b.path))) !==
        stableJson([...installed.files].sort((a, b) => a.path.localeCompare(b.path))) ||
        (installed.panel && stableJson(release.mod.meta.panel) !== stableJson(installed.panel.meta)))
      throw new Error(`downloaded release differs from installed metadata for ${mod.id}`);
    releases.push(release);
  }
  return releases;
}
