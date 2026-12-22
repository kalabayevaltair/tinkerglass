// Flat /vendor install plan for firmware whose selinux policy stays enforcing (Goggles N3, zv300):
// preload libraries, programs and the boot files (rc, starter) live as flat files in /vendor (no new
// dirs), everything else under /data/tinkerglass/current. Pure (no device access). See docs/architecture.md, "Two layouts, two backends".
import { sha256Hex } from "./bundle.ts";
import { device, type FlatInstallConfig, type FirmwareInfo } from "./contract.ts";
import type { Plan } from "./plan.ts";
import { dirName } from "./mod/manifest.ts";
import { flatVendorPath } from "./vendorpush.ts";

const VENDOR_ROOT = "/vendor/";

/** The index below data_current, in the flat format (tgd reads it: index.c). */
export const FLAT_INDEX = "flat.index";

export interface FlatStageFile {
  /** path inside the bundle/version (as in Plan.files) */
  path: string;
  /** device path: /vendor/<file> for preload libraries, <data_current>/<path> otherwise */
  dest: string;
  data: Uint8Array;
  mode: string;
  sha256: string;
  kind: "vendor" | "data";
}

export interface FlatPlan {
  version: string;
  id: string;
  /** data directory on the device: <data_current> */
  dir: string;
  files: FlatStageFile[];
  /** preload libraries in load order: source path in the bundle and flat /vendor path */
  preload: { src: string; dest: string }[];
  /** manifest written to <data_current>/flat.index */
  index: string;
  mods: Plan["mods"];
  /** per-mod dir names under <run>/ and <data>/ (tgd creates these on versioned installs) */
  modDirs: string[];
  warnings: string[];
  bootStart: boolean;
  /** files written by the two-domain push (kind === "vendor") */
  vendor: FlatStageFile[];
  /** files written as su under /data (kind === "data") */
  data: FlatStageFile[];
}

/** Preload path in Plan.index (`preload <path>` lines, loader first). */
function preloadPaths(index: string): string[] {
  const out: string[] = [];
  for (const line of index.split("\n")) {
    if (line.startsWith("preload ")) out.push(line.slice("preload ".length).trim());
  }
  return out;
}

/** Flat name in /vendor for a preload library: core/<name>.so -> tg_core_<name>.so,
 *  mods/<id>/<id>.so -> tg_<id>.so, anything else tg_<sanitised stem>.so. */
export function flatLibName(path: string, cfg: Pick<FlatInstallConfig, "vendor_prefix" | "loader">): string {
  if (path === "lib/loader.so") return cfg.loader;
  const core = /^core\/([A-Za-z0-9_.-]+)\.so$/.exec(path);
  if (core) return `${cfg.vendor_prefix}core_${core[1].replace(/[^A-Za-z0-9_]/g, "_")}.so`;
  const mod = /^mods\/([A-Za-z0-9_.-]+)\/[^/]+\.so$/.exec(path);
  if (mod) return `${cfg.vendor_prefix}${mod[1].replace(/[^A-Za-z0-9_]/g, "_")}.so`;
  const stem = path.replace(/^.*\//, "").replace(/\.so$/, "").replace(/[^A-Za-z0-9_]/g, "_");
  return `${cfg.vendor_prefix}${stem}.so`;
}

/** Flat name in /vendor for an executable under core/bin or mods/<id>/bin. Enforcing N3:
 *  dji_services may only execute vendor_file files, not binaries under /data (system_data_file). */
export function flatBinName(path: string, cfg: Pick<FlatInstallConfig, "vendor_prefix">): string | null {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");
  const core = /^core\/bin\/([A-Za-z0-9_.-]+)$/.exec(path);
  if (core) return `${cfg.vendor_prefix}${safe(core[1])}`;
  const rt = /^bin\/([A-Za-z0-9_.-]+)$/.exec(path);
  if (rt) return `${cfg.vendor_prefix}${safe(rt[1])}`;
  const mod = /^mods\/([A-Za-z0-9_.-]+)\/bin\/([A-Za-z0-9_.-]+)$/.exec(path);
  if (mod) return `${cfg.vendor_prefix}${safe(mod[1])}_${safe(mod[2])}`;
  return null;
}

export interface FlatIndexFile { dest: string; mode: string; hash: string; size: number }

/** The installed files of a flat.index by their path in the bundle. An executable's entry names only
 *  its /vendor file, so `find` gets there from the bundle path; `files` lists the others. */
export function flatIndexFiles(text: string, cfg: FlatInstallConfig): { files: Map<string, FlatIndexFile>; all: FlatIndexFile[]; find: (path: string) => FlatIndexFile | undefined } {
  const lines = text.split("\n").map((line) => line.split(" "));
  const source = new Map([[cfg.boot_so, "lib/bootstrap.so"], [cfg.boot_rc, device.files.boot_rc]]);
  for (const f of lines) if (f[0] === "preload" && f.length === 3) source.set(f[1], f[2]);
  const files = new Map<string, FlatIndexFile>(), vendor = new Map<string, FlatIndexFile>();
  const safe = (path: string) => /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path) && !path.split("/").some((part) => part === "." || part === "..");
  for (const f of lines) {
    if (f[0] !== "file") continue;
    const [, kind, dest, mode, hash, size] = f;
    const data = kind === "data" && !!dest?.startsWith(`${cfg.data_current}/`);
    if (f.length !== 6 || !(data || (kind === "vendor" && /^\/vendor\/[A-Za-z0-9._-]+$/.test(dest))) ||
        !/^[0-9a-f]{64}$/.test(hash) || !/^\d+$/.test(size) || !Number.isSafeInteger(Number(size)))
      throw new Error("invalid installed index file");
    const path = data ? dest.slice(cfg.data_current.length + 1) : source.get(dest);
    if ((path !== undefined && (!safe(path) || files.has(path))) || vendor.has(dest) ||
        files.size + vendor.size > device.limits.max_files)
      throw new Error("invalid installed index file");
    const entry = { dest, mode, hash, size: Number(size) };
    if (path !== undefined) files.set(path, entry);
    else vendor.set(dest, entry);
  }
  return { files, all: [...files.values(), ...vendor.values()], find: (path) => files.get(path) ?? vendor.get(flatBinName(path, cfg) ?? "") };
}

export interface FlatIndexInfo {
  version: string;
  id: string;
  mods: { id: string; version: string; kind: "core" | "mod" }[];
  vendor: string[];
  preload: string[];
}

/** Parse flat.index (written by makeFlatPlan): version, id, file/preload/mod lines. */
export function parseFlatIndex(text: string): FlatIndexInfo | null {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.includes("tinkerglass-flat 1")) return null;
  let version = "", id = "";
  const mods: FlatIndexInfo["mods"] = [], vendor: string[] = [], preload: string[] = [];
  for (const line of lines) {
    const f = line.split(/\s+/);
    if (f[0] === "version") version = f[1] ?? "";
    else if (f[0] === "id") id = f[1] ?? "";
    else if (f[0] === "mod" && f[1] && f[2]) mods.push({ id: f[1], version: f[2], kind: f[1].startsWith("core.") ? "core" : "mod" });
    else if (f[0] === "file" && f[1] === "vendor" && f[2]) vendor.push(f[2]);
    else if (f[0] === "preload" && f[1]) preload.push(f[1]);
  }
  return { version, id, mods, vendor, preload };
}

/** menu file runs whose program moved to flat /vendor become absolute /vendor/... paths. */
function rewriteMenuRuns(data: Uint8Array, vendorBySrc: Map<string, string>): Uint8Array {
  const text = new TextDecoder().decode(data);
  const out = text.split("\n").map((line) => {
    if (!line) return line;
    const f = line.split("\t");
    if (f.length >= 7) {
      const v = vendorBySrc.get(f[5]);
      if (v) f[5] = v;
    }
    return f.join("\t");
  }).join("\n");
  return new TextEncoder().encode(out);
}

/** Flat /vendor device path for a non-preload bundle asset: boot starter and boot rc. */
export function flatAssetDest(path: string, cfg: Pick<FlatInstallConfig, "boot_so" | "boot_rc">): string | null {
  if (path === "lib/bootstrap.so") return cfg.boot_so;
  if (path === device.files.boot_rc) return cfg.boot_rc;
  return null;
}

/** Build the flat plan from a normal (versioned) Plan. Requires a firmware with `install_flat`. */
export async function makeFlatPlan(plan: Plan, fw: FirmwareInfo): Promise<FlatPlan> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg)
    throw new Error(`${fw.platform} firmware ${fw.version ?? "unknown"} does not use the flat /vendor layout`);
  if (!cfg.vendor_prefix.startsWith("/vendor/") || cfg.vendor_prefix.slice("/vendor/".length).includes("/"))
    throw new Error(`flat vendor_prefix must name files directly in /vendor: ${cfg.vendor_prefix}`);
  for (const need of ["lib/bootstrap.so", device.files.boot_rc]) {
    if (!plan.files.some((f) => f.path === need))
      throw new Error(`flat /vendor plan needs ${need} in the bundle; build with --platform=${fw.platform} (a zv902 bundle has no N3 boot assets)`);
  }
  const preloadSrc = preloadPaths(plan.index);
  if (preloadSrc[0] !== "lib/loader.so") throw new Error("plan index does not start its preload list with lib/loader.so");
  const preload = preloadSrc.map((src) => ({ src, dest: flatLibName(src, cfg) }));
  const seen = new Map<string, string>();
  for (const p of preload) {
    if (!p.dest.startsWith(cfg.vendor_prefix) || p.dest.slice(cfg.vendor_prefix.length).includes("/"))
      throw new Error(`flat preload name is not a flat /vendor file: ${p.dest}`);
    const other = seen.get(p.dest);
    if (other) throw new Error(`flat /vendor name collision: ${p.dest} (${other} and ${p.src})`);
    seen.set(p.dest, p.src);
  }
  const vendorBySrc = new Map(preload.map((p) => [p.src, p.dest]));
  for (const f of plan.files) {
    const adest = flatAssetDest(f.path, cfg);
    if (!adest) continue;
    if (!adest.startsWith(VENDOR_ROOT) || adest.slice(VENDOR_ROOT.length).includes("/") || adest.slice(VENDOR_ROOT.length).startsWith("."))
      throw new Error(`flat boot asset is not a flat /vendor file: ${adest}`);
    const other = seen.get(adest);
    if (other) throw new Error(`flat /vendor name collision: ${adest} (${other} and ${f.path})`);
    seen.set(adest, f.path);
    vendorBySrc.set(f.path, adest);
  }
  // Executables too: dji_services (the UI's domain) cannot execute system_data_file under
  // /data, only vendor_file flat in /vendor.
  for (const f of plan.files) {
    if (f.entry.label !== "exec" || vendorBySrc.has(f.path)) continue;
    const bdest = flatBinName(f.path, cfg);
    if (!bdest) throw new Error(`flat /vendor plan has no flat name for executable ${f.path}`);
    flatVendorPath(bdest);
    const other = seen.get(bdest);
    if (other) throw new Error(`flat /vendor name collision: ${bdest} (${other} and ${f.path})`);
    seen.set(bdest, f.path);
    vendorBySrc.set(f.path, bdest);
  }
  const files: FlatStageFile[] = [];
  for (const f of plan.files) {
    const vdest = vendorBySrc.get(f.path);
    const dest = vdest ?? `${cfg.data_current}/${f.path}`;
    let data = f.data, sha256 = f.entry.sha256;
    if (!vdest && f.path === device.files.menu) {
      data = rewriteMenuRuns(f.data, vendorBySrc);
      sha256 = await sha256Hex(data);
    }
    files.push({ path: f.path, dest, data, mode: f.entry.mode, sha256, kind: vdest ? "vendor" : "data" });
    if (f.path === device.files.tgd) files.push({ path: f.path, dest: `${cfg.data_current}/${f.path}`, data, mode: f.entry.mode, sha256, kind: "data" });
  }
  for (const p of preload) {
    if (!plan.files.some((f) => f.path === p.src)) throw new Error(`plan has no file for preload ${p.src}`);
  }
  const index = new TextEncoder().encode(flatIndex(plan, cfg, files, preload));
  files.push({
    path: FLAT_INDEX, dest: `${cfg.data_current}/${FLAT_INDEX}`, data: index, mode: "0644",
    sha256: await sha256Hex(index), kind: "data",
  });
  const text = new TextDecoder().decode(index);
  return {
    version: plan.version, id: plan.id, dir: cfg.data_current, files, preload,
    index: text, mods: plan.mods, modDirs: plan.mods.map((m) => dirName(m.manifest.id)),
    warnings: plan.warnings, bootStart: plan.bootStart,
    vendor: files.filter((f) => f.kind === "vendor"),
    data: files.filter((f) => f.kind === "data"),
  };
}

function flatIndex(plan: Plan, cfg: FlatInstallConfig, files: FlatStageFile[], preload: { src: string; dest: string }[]): string {
  const lines = ["tinkerglass-flat 1", `version ${plan.version}`, `id ${plan.id}`, `sdk ${device.sdk}`, "layout vendor_flat",
    `data ${cfg.data_current}`, `boot_so ${cfg.boot_so}`, `boot_rc ${cfg.boot_rc}`];
  for (const f of files) lines.push(`file ${f.kind} ${f.dest} ${f.mode} ${f.sha256} ${f.data.length}`);
  for (const p of preload) lines.push(`preload ${p.dest} ${p.src}`);
  for (const m of plan.mods) lines.push(`mod ${m.manifest.id} ${m.manifest.version} ${m.manifest.id.startsWith("core.") ? "core" : "mod"}`);
  for (const m of plan.mods) lines.push(`dir ${dirName(m.manifest.id)}`);
  return lines.join("\n") + "\n";
}
