import { lte, major, prerelease, valid } from "semver";
import { strFromU8, strToU8, Unzip, UnzipInflate, UnzipPassThrough, zipSync } from "fflate";
import { sha256Hex, type FileEntry } from "../bundle.ts";
import { device, KNOWN_PLATFORMS } from "../contract.ts";
import { validateManifest, type Manifest } from "./manifest.ts";
import { validateReleaseSchema } from "../schema.ts";

export const MOD_RELEASE_ASSET = "tinkerglass-mod.zip";

/** The release asset with the build for one goggles model; the Goggles 3's keeps the name from before there were others. */
export const modReleaseAsset = (platform: string): string =>
  platform === device.platform ? MOD_RELEASE_ASSET : `tinkerglass-mod-${platform}.zip`;

/** The manifests of a mod's archives, one for each goggles model. A build has one model's addresses and limits compiled
 *  in, so its archive names that model only: every reader then refuses it on the others. */
export function platformManifests(manifest: Manifest, only?: string): { platform: string; manifest: Manifest }[] {
  if (manifest.schema !== 3) throw new Error("standalone mods require manifest schema 3");
  const { platforms } = manifest;
  const ids = only === undefined ? Object.keys(platforms) : [only];
  return ids.map((platform) => {
    if (!Object.hasOwn(platforms, platform)) throw new Error(`${manifest.id} does not list platform ${platform}`);
    if (!KNOWN_PLATFORMS.includes(platform)) throw new Error(`${manifest.id} lists platform ${platform}, which this tinkerglass cannot build for; known: ${KNOWN_PLATFORMS.join(", ")}`);
    return { platform, manifest: { ...manifest, platforms: { [platform]: platforms[platform] } } };
  });
}

/** A release's mod archives: `tinkerglass-mod.zip`, or `tinkerglass-mod-<variant>.zip` for several variants. */
export const isModArchiveName = (name: string) => name === MOD_RELEASE_ASSET || /^tinkerglass-mod-.+\.zip$/.test(name);

/** A release tag the marketplace accepts: a stable SemVer version such as `v1.2.3` or `1.2.3`, at most 64 characters. */
export function isStableTag(tag: string): boolean {
  const version = tag.replace(/^v/, "");
  return tag.length <= 64 && /^v?\d/.test(tag) && !!valid(version) && !prerelease(version);
}

export interface PanelFile {
  path: string;
  size: number;
  sha256: string;
}

export interface ModReleaseMeta {
  schema: 1;
  sdk: string;
  manifest: Manifest;
  files: FileEntry[];
  panel?: { entry: string; files: PanelFile[] };
}

export interface ModRelease {
  meta: ModReleaseMeta;
  files: Map<string, Uint8Array>;
  images: Map<string, Uint8Array>;
  panel: Map<string, Uint8Array>;
}

const safePath = (path: string) =>
  path.length <= device.limits.max_path && /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path) &&
  !path.split("/").some((part) => part === "." || part === "..");
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function panelFile(value: unknown): PanelFile {
  if (!object(value) || typeof value.path !== "string" || !safePath(value.path) ||
      typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0 ||
      typeof value.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sha256))
    throw new Error("invalid release file entry");
  return { path: value.path, size: value.size, sha256: value.sha256 };
}

export function writeModRelease(
  meta: ModReleaseMeta,
  files: Map<string, Uint8Array>,
  panel = new Map<string, Uint8Array>(),
  images = new Map<string, Uint8Array>(),
): Uint8Array {
  const entries: Record<string, Uint8Array> = { "release.json": strToU8(JSON.stringify(meta, null, 2) + "\n") };
  for (const [path, data] of files) entries[`files/${path}`] = data;
  for (const [path, data] of panel) entries[`panel/${path}`] = data;
  for (const [path, data] of images) entries[`images/${path}`] = data;
  return zipSync(entries, { level: 6, mtime: new Date(2026, 0, 1, 0, 0, 0) });
}

interface ZipEntry {
  compression: number;
  flags: number;
  compressedSize: number;
  originalSize: number;
}

function zipEntries(zip: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const invalid = () => new Error("invalid archive entry sizes or compression");
  const has = (offset: number, size: number, limit = zip.length) =>
    Number.isSafeInteger(offset) && Number.isSafeInteger(size) && offset >= 0 && size >= 0 && offset + size <= limit;
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  if (zip.length < 22) throw invalid();
  const minEnd = Math.max(0, zip.length - 22 - 0xffff);
  let end = -1;
  for (let offset = zip.length - 22; offset >= minEnd; offset--) {
    if (u32(offset) === 0x06054b50 && has(offset, 22) && offset + 22 + u16(offset + 20) === zip.length) {
      end = offset;
      break;
    }
  }
  if (end < 0 || u16(end + 4) !== 0 || u16(end + 6) !== 0 ||
      u16(end + 8) !== u16(end + 10) || u16(end + 10) === 0xffff)
    throw invalid();
  const count = u16(end + 10);
  const directorySize = u32(end + 12);
  const directoryOffset = u32(end + 16);
  if (directorySize === 0xffffffff || directoryOffset === 0xffffffff ||
      !has(directoryOffset, directorySize, end))
    throw invalid();

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries = new Map<string, ZipEntry>();
  const ranges: { start: number; end: number }[] = [];
  let offset = directoryOffset;
  for (let i = 0; i < count; i++) {
    if (!has(offset, 46, directoryOffset + directorySize) || u32(offset) !== 0x02014b50)
      throw invalid();
    const flags = u16(offset + 8);
    const compression = u16(offset + 10);
    const crc = u32(offset + 16);
    const compressedSize = u32(offset + 20);
    const originalSize = u32(offset + 24);
    const nameLength = u16(offset + 28);
    const extraLength = u16(offset + 30);
    const commentLength = u16(offset + 32);
    const disk = u16(offset + 34);
    const localOffset = u32(offset + 42);
    const headerSize = 46 + nameLength + extraLength + commentLength;
    if (disk !== 0 || compressedSize === 0xffffffff || originalSize === 0xffffffff ||
        localOffset === 0xffffffff || !has(offset, headerSize, directoryOffset + directorySize))
      throw invalid();
    let name: string;
    try { name = decoder.decode(zip.subarray(offset + 46, offset + 46 + nameLength)); }
    catch { throw invalid(); }
    if (entries.has(name) || !has(localOffset, 30, directoryOffset))
      throw invalid();

    const localNameLength = u16(localOffset + 26);
    const localExtraLength = u16(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (u32(localOffset) !== 0x04034b50 ||
        !has(localOffset, 30 + localNameLength + localExtraLength, directoryOffset) ||
        !has(dataOffset, compressedSize, directoryOffset) ||
        u16(localOffset + 6) !== flags || u16(localOffset + 8) !== compression)
      throw invalid();
    let localName: string;
    try { localName = decoder.decode(zip.subarray(localOffset + 30, localOffset + 30 + localNameLength)); }
    catch { throw invalid(); }
    if (localName !== name) throw invalid();
    const descriptor = (flags & 0x8) !== 0;
    const localCrc = u32(localOffset + 14);
    const localCompressedSize = u32(localOffset + 18);
    const localOriginalSize = u32(localOffset + 22);
    if (descriptor
      ? (localCrc !== 0 && localCrc !== crc) ||
        (localCompressedSize !== 0 && localCompressedSize !== compressedSize) ||
        (localOriginalSize !== 0 && localOriginalSize !== originalSize)
      : localCrc !== crc || localCompressedSize !== compressedSize || localOriginalSize !== originalSize)
      throw invalid();

    entries.set(name, { compression, flags, compressedSize, originalSize });
    ranges.push({ start: localOffset, end: dataOffset + compressedSize });
    offset += headerSize;
  }
  if (offset !== directoryOffset + directorySize) throw invalid();
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++)
    if (ranges[i - 1].end > ranges[i].start) throw invalid();
  return entries;
}

function unzipBounded(zip: Uint8Array, maxBytes: number): { raw: Record<string, Uint8Array>; names: Set<string> } {
  const raw: Record<string, Uint8Array> = Object.create(null);
  const names = new Set<string>();
  const expected = zipEntries(zip);
  let total = 0;
  let declaredTotal = 0;
  let failure: Error | undefined;
  const fail = (error: Error): never => {
    failure ??= error;
    throw failure;
  };
  const stream = new Unzip((file) => {
    if (!safePath(file.name) || names.has(file.name)) fail(new Error(`bad or duplicate archive entry ${file.name}`));
    names.add(file.name);
    if (names.size > device.limits.max_files) fail(new Error("mod archive exceeds unpacked limits"));
    const entry = expected.get(file.name);
    if (!entry) throw new Error(`invalid archive entry sizes or compression: ${file.name}`);
    if (entry.compression !== file.compression || (file.compression !== 0 && file.compression !== 8) ||
        (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > zip.length)) ||
        (file.originalSize !== undefined && (!Number.isSafeInteger(file.originalSize) || file.originalSize < 0)) ||
        (!(entry.flags & 0x8) && (file.size !== entry.compressedSize || file.originalSize !== entry.originalSize)) ||
        (file.compression === 0 && entry.compressedSize !== entry.originalSize))
      fail(new Error(`invalid archive entry sizes or compression: ${file.name}`));
    if (entry.originalSize > maxBytes || (declaredTotal += entry.originalSize) > maxBytes)
      fail(new Error("mod archive exceeds unpacked limits"));

    const chunks: Uint8Array[] = [];
    let size = 0;
    file.ondata = (error, data, final) => {
      if (failure) throw failure;
      if (error) fail(new Error(`invalid compressed archive entry ${file.name}`));
      if (data.length) {
        if (data.length > maxBytes - size || data.length > maxBytes - total)
          fail(new Error("mod archive exceeds unpacked limits"));
        size += data.length;
        total += data.length;
        chunks.push(data);
      }
      if (final) {
        if (size !== entry.originalSize) fail(new Error(`invalid archive entry sizes: ${file.name}`));
        const output = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          output.set(chunk, offset);
          offset += chunk.length;
        }
        raw[file.name] = output;
      }
    };
    file.start();
  });
  stream.register(UnzipPassThrough);
  stream.register(UnzipInflate);
  const chunkSize = 64 * 1024;
  for (let offset = 0; offset < zip.length; offset += chunkSize) {
    stream.push(zip.subarray(offset, Math.min(offset + chunkSize, zip.length)), offset + chunkSize >= zip.length);
  }
  if (!zip.length) stream.push(zip, true);
  if (names.size !== expected.size) throw new Error("invalid archive entry sizes or compression");
  return { raw, names };
}

/** Whether a release built with SDK `release` loads with this app's SDK `app`: the loader's rule, same
 *  major and no newer than the app (docs/mods.md, "Version compatibility"). */
export function sdkCompatible(release: string, app: string = device.sdk): boolean {
  return valid(release) === release && valid(app) === app && major(release) === major(app) && lte(release, app);
}

/** A release this host cannot load: built with an incompatible SDK, or a release.json or manifest that this host's
 *  schemas reject (an older or newer format). */
export class IncompatibleModError extends Error {}

const incompatible = (error: unknown) =>
  new IncompatibleModError(error instanceof Error ? error.message : String(error), { cause: error });

/** Unpack untrusted release data with bounded sizes before validating every listed file. */
export async function readModRelease(zip: Uint8Array, tag?: string): Promise<ModRelease> {
  const maxBytes = device.limits.ram_bytes;
  if (zip.length > maxBytes) throw new Error("mod archive exceeds size limit");
  const { raw, names } = unzipBounded(zip, maxBytes);
  if (!raw["release.json"]) throw new Error("release.json missing");
  const value: unknown = JSON.parse(strFromU8(raw["release.json"]));
  try { validateReleaseSchema(value); }
  catch (error) { throw incompatible(error); }
  if (!sdkCompatible(value.sdk))
    throw new IncompatibleModError(`release.json: SDK ${value.sdk} is not compatible with ${device.sdk} (same major, not newer)`);
  let manifest: Manifest;
  try { manifest = validateManifest(value.manifest, "release manifest"); }
  catch (error) { throw incompatible(error); }
  if (manifest.schema !== 3) throw new IncompatibleModError("standalone mod requires a schema 3 manifest");
  if (tag !== undefined && tag !== manifest.version && tag !== `v${manifest.version}`)
    throw new Error(`release tag ${tag} does not match mod version ${manifest.version}`);
  if (!!manifest.web?.panel !== (value.panel !== undefined))
    throw new Error("release panel must match the manifest");
  const images = new Map<string, Uint8Array>();
  const imagePaths = manifest.images ?? [];
  for (const path of imagePaths) {
    if (!safePath(path)) throw new Error(`invalid release image path ${path}`);
    const data = raw[`images/${path}`];
    if (!data) throw new Error(`release image missing: ${path}`);
    images.set(path, data);
  }
  const files = new Map<string, Uint8Array>();
  const entries: FileEntry[] = [];
  const seen = new Set<string>();
  const root = `mods/${manifest.id}/`;
  for (const item of value.files) {
    const file = panelFile(item);
    if (!object(item) || seen.has(file.path) || !file.path.startsWith(root))
      throw new Error(`invalid mod file ${file.path}`);
    seen.add(file.path);
    const relative = file.path.slice(root.length);
    const preload = relative === `${manifest.id}.so` && !!manifest.build?.preload;
    const bin = relative.startsWith("bin/") && !!manifest.build?.bins &&
      Object.hasOwn(manifest.build.bins, relative.slice(4));
    const asset = relative.startsWith("assets/") && (
      !!manifest.assets?.length ||
      !!manifest.build?.images && Object.hasOwn(manifest.build.images, relative.slice(7))
    );
    if (!(preload || bin || asset) ||
        item.mode !== (bin ? "0755" : "0644") || item.label !== (bin ? "exec" : preload ? "lib" : "file"))
      throw new Error(`invalid mode, label or path for ${file.path}`);
    const data = raw[`files/${file.path}`];
    if (!data || data.length !== file.size || await sha256Hex(data) !== file.sha256)
      throw new Error(`hash mismatch for ${file.path}`);
    files.set(file.path, data);
    entries.push({ ...file, mode: bin ? "0755" : "0644", label: bin ? "exec" : preload ? "lib" : "file" });
  }
  if (manifest.build?.preload && !seen.has(`${root}${manifest.id}.so`)) throw new Error("preload library missing");
  for (const bin of Object.keys(manifest.build?.bins ?? {}))
    if (!seen.has(`${root}bin/${bin}`)) throw new Error(`binary ${bin} missing`);

  let panelMeta: ModReleaseMeta["panel"];
  const panel = new Map<string, Uint8Array>();
  if (value.panel !== undefined) {
    if (!object(value.panel) || typeof value.panel.entry !== "string" || !Array.isArray(value.panel.files))
      throw new Error("invalid panel metadata");
    const panelEntries = value.panel.files.map(panelFile);
    for (const file of panelEntries) {
      if (panel.has(file.path)) throw new Error(`duplicate panel file ${file.path}`);
      const data = raw[`panel/${file.path}`];
      if (!data || data.length !== file.size || await sha256Hex(data) !== file.sha256)
        throw new Error(`hash mismatch for panel/${file.path}`);
      panel.set(file.path, data);
    }
    if (!panel.has(value.panel.entry)) throw new Error("panel entry missing");
    panelMeta = { entry: value.panel.entry, files: panelEntries };
  }
  const expected = new Set([
    "release.json", ...entries.map((f) => `files/${f.path}`), ...[...panel.keys()].map((p) => `panel/${p}`),
    ...[...images.keys()].map((p) => `images/${p}`),
  ]);
  for (const name of names) if (!expected.has(name)) throw new Error(`unlisted archive entry ${name}`);
  return {
    meta: { schema: 1, sdk: value.sdk, manifest, files: entries, ...(panelMeta ? { panel: panelMeta } : {}) },
    files, images, panel,
  };
}
