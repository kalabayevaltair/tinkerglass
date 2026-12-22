// Mod compatibility framework. Checks a mod (checkout, manifest or built release archive)
// against a target profile: the manifest's platform/SDK contract, source-level constraints
// (hard-coded device paths, SELinux/kernel-memory access, vendor writes, data-tree exec,
// N3 USB mode, G3-only symbols) and the built ELF artifacts (arch, dependencies, exports, SDK).
//
// Rules are small objects with a stable id, a severity and a check(ctx); COMPAT_RULES is the
// catalogue and new target rules can be added there. Everything is static: no device, NDK or
// adb is needed. Node-only (fs); the browser-safe ELF reader lives in elf.ts.
import { globSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { lte, major, satisfies, valid } from "semver";
import { device, firmware, firmwareInfo, platformName, type FlatInstallConfig } from "../contract.ts";
import { inspectElf, ALLOWED_NEEDED, EM_AARCH64, ET_DYN, type ElfInfo } from "./elf.ts";
import { preloadPath, modRoot, supportsFirmware, validateManifest, type Manifest } from "./manifest.ts";
import { readModRelease } from "./release.ts";

export type CompatTarget = "n3" | "g3";

export interface CompatProfile {
  target: CompatTarget;
  name: string;
  /** DJI platform ID, e.g. zv300 (N3) or zv902 (G3). */
  platform: string;
  /** Formal firmware version, e.g. 01.00.0900. */
  firmware: string;
  /** Bundle/app SDK version the mod is selected and built for. */
  sdk: string;
  /** SELinux stays enforcing on this target (no permissive switch, no /dev/mem). */
  enforcing: boolean;
  /** N3 flat layout: flat /vendor/tg_* files and data under /data/tinkerglass/current. */
  flatVendor: boolean;
  /** RAM try (tg dev push) is available on this target. */
  ram: boolean;
  /** The tinkerglass USB mode is available on this target. */
  usbMode: boolean;
  bootStart: boolean;
  vendorRoot: string;
  dataRoot: string;
}

interface PlatformFirmwareContract {
  latest: string | null;
  install?: string;
  install_flat?: FlatInstallConfig;
  firmware: Record<string, unknown>;
}

const platforms = firmware.platforms as Record<string, PlatformFirmwareContract>;
const n3Platform = Object.keys(platforms).find((id) => platforms[id].install_flat !== undefined);
if (!n3Platform) throw new Error("contract/firmware.json has no platform with install_flat (Goggles N3)");
const N3_PLATFORM: string = n3Platform;
const n3Flat = platforms[N3_PLATFORM].install_flat;
if (!n3Flat) throw new Error(`contract/firmware.json platform ${N3_PLATFORM} has no install_flat config`);
const N3_FLAT: FlatInstallConfig = n3Flat;

function platformFirmware(platform: string): string {
  const p = platforms[platform];
  if (!p) throw new Error(`unknown platform ${JSON.stringify(platform)}`);
  if (p.latest) return p.latest;
  const versions = Object.keys(p.firmware);
  if (!versions.length) throw new Error(`contract/firmware.json has no firmware for ${platform}`);
  return versions[versions.length - 1];
}

/** The target profile (and the firmware it checks against), from contract/*.json. */
export function getCompatProfile(target: CompatTarget = "n3", firmwareVersion?: string): CompatProfile {
  if (target === "n3") {
    const fw = firmwareVersion ?? platformFirmware(N3_PLATFORM);
    if (!Object.hasOwn(platforms[N3_PLATFORM].firmware, fw))
      throw new Error(`firmware ${fw} is not ${N3_PLATFORM} (${platformName(N3_PLATFORM)})`);
    const info = firmwareInfo(fw, N3_PLATFORM);
    const flatVendor = info.flat !== null;
    return {
      target, name: platformName(info.platform), platform: info.platform, firmware: fw, sdk: device.sdk,
      enforcing: flatVendor, flatVendor, ram: !flatVendor,
      usbMode: !flatVendor, bootStart: info.bootStart,
      vendorRoot: info.flat?.data_current ?? device.paths.vendor_root,
      dataRoot: device.paths.data_root,
    };
  }
  if (target === "g3") {
    const platform = device.platform;
    const fw = firmwareVersion ?? platformFirmware(platform);
    if (!Object.hasOwn(platforms[platform].firmware, fw))
      throw new Error(`firmware ${fw} is not ${platform} (${platformName(platform)})`);
    const info = firmwareInfo(fw, platform);
    const flatVendor = info.flat !== null;
    return {
      target, name: platformName(info.platform), platform: info.platform, firmware: fw, sdk: device.sdk,
      enforcing: flatVendor, flatVendor, ram: !flatVendor,
      usbMode: !flatVendor, bootStart: info.bootStart,
      vendorRoot: device.paths.vendor_root, dataRoot: device.paths.data_root,
    };
  }
  throw new Error(`unknown compatibility target ${JSON.stringify(target)} (expected n3 or g3)`);
}

export type CompatSeverity = "error" | "warning" | "info";

export interface CompatIssue {
  rule: string;
  severity: CompatSeverity;
  message: string;
  hint?: string;
  /** Mod-relative source path or install-relative artifact path. */
  file?: string;
  line?: number;
}

export interface CompatSource {
  /** Path relative to the mod checkout, with / separators. */
  path: string;
  text: string;
}

export interface CompatArtifact {
  /** Install-relative path, e.g. mods/my_mod/bin/tool or mods/my_mod/my_mod.so. */
  path: string;
  data: Uint8Array;
  mode?: string;
  label?: string;
}

export interface CompatContext {
  profile: CompatProfile;
  manifest: Manifest;
  sourceKind: "checkout" | "release";
  sources: CompatSource[];
  artifacts: CompatArtifact[];
}

export interface CompatRule {
  id: string;
  title: string;
  description: string;
  /** Default severity (a rule may return a different severity for a specific issue). */
  severity: CompatSeverity;
  /** Profile targets the rule applies to; omitted means every target. */
  targets?: CompatTarget[];
  /** Needs built artifacts; skipped for a source-only checkout with no artifacts. */
  artifactRule?: boolean;
  check(ctx: CompatContext): CompatIssue[];
}

export interface CompatReport {
  mod: { id: string; name: string; version: string; dir?: string } | null;
  target: CompatTarget;
  profile: CompatProfile;
  source: "checkout" | "release";
  ok: boolean;
  issues: CompatIssue[];
  summary: { errors: number; warnings: number; info: number };
}

export interface CompatCheckOptions {
  target?: CompatTarget;
  firmware?: string;
}

export interface CompatManifestOptions extends CompatCheckOptions {
  sourceKind?: "checkout" | "release";
  sources?: CompatSource[];
  artifacts?: CompatArtifact[];
  dir?: string;
}

const issue = (rule: string, severity: CompatSeverity, message: string, extra: Omit<CompatIssue, "rule" | "severity" | "message"> = {}): CompatIssue =>
  ({ rule, severity, message, ...extra });

// ---- source helpers -------------------------------------------------------

/** Replace C/C++ comments with spaces, keeping newlines so line numbers stay exact. Strings
 *  and character literals are kept (path literals are what several rules look for). */
export function stripComments(text: string): string {
  const out: string[] = [];
  let i = 0;
  let state: "code" | "line" | "block" | "string" | "char" = "code";
  while (i < text.length) {
    const c = text[i], d = text[i + 1];
    if (state === "code") {
      if (c === "/" && d === "/") { out.push(" ", " "); i += 2; state = "line"; continue; }
      if (c === "/" && d === "*") { out.push(" ", " "); i += 2; state = "block"; continue; }
      if (c === '"') { out.push(c); i++; state = "string"; continue; }
      if (c === "'") { out.push(c); i++; state = "char"; continue; }
      out.push(c); i++; continue;
    }
    if (state === "line") {
      if (c === "\n") { out.push("\n"); state = "code"; } else out.push(" ");
      i++; continue;
    }
    if (state === "block") {
      if (c === "*" && d === "/") { out.push(" ", " "); i += 2; state = "code"; continue; }
      out.push(c === "\n" ? "\n" : " ");
      i++; continue;
    }
    out.push(c);
    if (c === "\\" && i + 1 < text.length) { out.push(text[i + 1]); i += 2; continue; }
    if ((state === "string" && c === '"') || (state === "char" && c === "'")) state = "code";
    i++;
  }
  return out.join("");
}

interface SourceHit { source: CompatSource; line: number; text: string; }

function scanSources(ctx: CompatContext, pattern: RegExp): SourceHit[] {
  const hits: SourceHit[] = [];
  for (const source of ctx.sources) {
    const lines = stripComments(source.text).split("\n");
    for (let i = 0; i < lines.length; i++)
      if (pattern.test(lines[i])) hits.push({ source, line: i + 1, text: lines[i] });
  }
  return hits;
}

function uniqueMatches(line: string, pattern: RegExp): string[] {
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  return [...new Set(line.match(re) ?? [])];
}

function findAscii(data: Uint8Array, token: string): boolean {
  const pat = new TextEncoder().encode(token);
  if (!pat.length || data.length < pat.length) return false;
  let from = 0;
  while (from <= data.length - pat.length) {
    const idx = data.indexOf(pat[0], from);
    if (idx < 0 || idx + pat.length > data.length) return false;
    let ok = true;
    for (let k = 1; k < pat.length; k++) if (data[idx + k] !== pat[k]) { ok = false; break; }
    if (ok) return true;
    from = idx + 1;
  }
  return false;
}

// ---- source patterns ------------------------------------------------------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const G3_PLATFORM = device.platform;
const G3_PLATFORM_UP = G3_PLATFORM.toUpperCase();
const HARDCODED_PATH = new RegExp([
  `${escapeRe(device.paths.vendor_root)}(?!\\w)`,
  `${escapeRe(device.paths.data_root)}(?!\\w)`,
  escapeRe(N3_FLAT.vendor_prefix),
  escapeRe(N3_FLAT.boot_so),
].join("|"));
const SELINUX_TOKEN = new RegExp(`(?<!\\w)${escapeRe(device.paths.dev_mem)}(?!\\w)|\\bsetenforce\\b|\\/sys\\/fs\\/selinux|\\bselinux_state\\b|\\bruncon\\b|\\bsetcon\\s*\\(|\\bdevmem\\b`);
const BOOT_TRIGGER = new RegExp(`\\b${escapeRe(device.init.payload_marker)}\\b|${escapeRe(device.files.cache_block)}`);
const MUTATE_CALL = /\b(?:mkdir|mkdirat|symlink|symlinkat|link|linkat|unlink|unlinkat|rename|renameat|renameat2|chmod|fchmodat|chown|fchownat|lchown|mount|umount|umount2|chcon|lsetxattr|setxattr|removexattr)\s*\(/;
const OPEN_CALL = /\b(?:open|openat|fopen|freopen|creat)\s*\(/;
const WRITE_FLAG = /\b(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND)\b|["'](?:w|a|w\+|a\+|wb|ab|wb\+|ab\+)["']/;
const PROTECTED_PATH = /(?:^|[\s"'(=,])\/(?:vendor|system)(?:\/|["'\s,)]|$)/;
const EXEC_CALL = /\b(?:execl|execlp|execle|execv|execvp|execvpe|execve|fexecve|posix_spawnp?|system|popen|dlopen)\s*\(/;
const DATA_PATH = new RegExp(`TG_PATH_KIND_(?:RUN|DATA|FILES)\\b|TG_RUN_ROOT|TG_RUN_DIR|TG_DATA_DIR|TG_MOD_DIR|${escapeRe(device.paths.data_root)}(?!\\w)`);
const USB_MODE_SOURCE = /\/dev\/usb-ffs|\busb-ffs\b|sys\.usb\.config|TG_USB_FUNCTIONS|TG_USB_CONFIG_MODE|TG_USB_MODE_BCD/;
const G3_SYMBOL = new RegExp(`\\b${escapeRe(G3_PLATFORM_UP)}[A-Za-z0-9_]*\\b|\\b${escapeRe(G3_PLATFORM)}[A-Za-z0-9_]*\\b`);

// ---- artifact helpers -----------------------------------------------------

interface ExpectedArtifact { path: string; kind: "preload" | "bin"; }

function expectedArtifacts(manifest: Manifest): ExpectedArtifact[] {
  const out: ExpectedArtifact[] = [];
  if (manifest.build?.preload) out.push({ path: preloadPath(manifest.id), kind: "preload" });
  for (const name of Object.keys(manifest.build?.bins ?? {}))
    out.push({ path: `${modRoot(manifest.id)}/bin/${name}`, kind: "bin" });
  return out;
}

const elfCache = new WeakMap<Uint8Array, ElfInfo | Error>();

function artifactElf(data: Uint8Array): ElfInfo | Error {
  let cached = elfCache.get(data);
  if (!cached) {
    try { cached = inspectElf(data); } catch (e) { cached = e instanceof Error ? e : new Error(String(e)); }
    elfCache.set(data, cached);
  }
  return cached;
}

function artifactMap(ctx: CompatContext): Map<string, CompatArtifact> {
  return new Map(ctx.artifacts.map((a) => [a.path, a]));
}

// ---- rules ----------------------------------------------------------------

const RULES: CompatRule[] = [
  // manifest
  {
    id: "manifest.legacy",
    title: "Schema 2 manifest",
    description: "Schema 2 manifests cannot declare platforms; a schema 3 manifest is required to state firmware compatibility. A legacy firmware list that omits the target firmware is also reported.",
    severity: "warning",
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 2) return [];
      const base = { rule: "manifest.legacy", severity: "warning" as const, file: "mod.json" };
      const out: CompatIssue[] = [{
        ...base,
        message: `schema 2 manifest cannot declare platforms.${ctx.profile.platform}; upgrade to schema 3 to declare support explicitly`,
        hint: `add "platforms": { "${ctx.profile.platform}": "${firmwareSemver(ctx.profile.firmware)}" } after verifying on the device`,
      }];
      if (m.firmware?.length && !m.firmware.includes(ctx.profile.firmware))
        out.push({ ...base, message: `legacy firmware list (${m.firmware.join(", ")}) does not include ${ctx.profile.firmware}` });
      return out;
    },
  },
  {
    id: "manifest.sdk",
    title: "Mod SDK range",
    description: "The manifest's sdk range must accept the SDK version of the bundle/loader the mod is checked against.",
    severity: "error",
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 3) return [];
      if (satisfies(ctx.profile.sdk, m.sdk)) return [];
      return [issue("manifest.sdk", "error", `requires mod SDK ${m.sdk}, but this SDK is ${ctx.profile.sdk}`, {
        file: "mod.json", hint: `widen "sdk" to include ${ctx.profile.sdk} (keeping the APIs you use)`,
      })];
    },
  },
  {
    id: "manifest.platform-missing",
    title: "Target platform not declared",
    description: "A schema 3 mod must list the target platform in platforms; otherwise installation on that platform is blocked.",
    severity: "error",
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 3 || Object.hasOwn(m.platforms, ctx.profile.platform)) return [];
      const declared = Object.keys(m.platforms).join(", ") || "none";
      const fw = firmwareSemver(ctx.profile.firmware);
      return [issue("manifest.platform-missing", "error", `platforms has no "${ctx.profile.platform}" entry (declared: ${declared}); installation on ${ctx.profile.name} firmware ${ctx.profile.firmware} is blocked`, {
        file: "mod.json",
        hint: `verify on the device, then add "platforms": { "${ctx.profile.platform}": "${fw}" } (or a range like "^${fw}")`,
      })];
    },
  },
  {
    id: "manifest.platform-range",
    title: "Target firmware outside platform range",
    description: "The platforms range for the target platform must include the checked firmware version.",
    severity: "error",
    check(ctx) {
      const m = ctx.manifest;
      if (m.schema !== 3 || !Object.hasOwn(m.platforms, ctx.profile.platform)) return [];
      if (supportsFirmware(m, ctx.profile.platform, ctx.profile.firmware)) return [];
      return [issue("manifest.platform-range", "error", `platforms.${ctx.profile.platform} (${m.platforms[ctx.profile.platform]}) does not include firmware ${ctx.profile.firmware}; installation is blocked`, {
        file: "mod.json", hint: `include ${firmwareSemver(ctx.profile.firmware)} in the range after verifying on the device`,
      })];
    },
  },

  // source
  {
    id: "source.hardcoded-path",
    title: "Hard-coded tinkerglass device path",
    description: `Mods must resolve paths through tg_host.path(), the TG_* environment variables or tgc_file_path()/tgc_exec_path(). On N3 files live flat as ${N3_FLAT.vendor_prefix}* in /vendor and under ${N3_FLAT.data_current}, so hard-coded G3 paths break.`,
    severity: "error",
    check(ctx) {
      return scanSources(ctx, HARDCODED_PATH).map((hit) => {
        const paths = uniqueMatches(hit.text, new RegExp(HARDCODED_PATH.source, "g"));
        const n3 = ctx.profile.flatVendor;
        return issue("source.hardcoded-path", n3 ? "error" : "warning",
          `hard-coded device path ${paths.map((p) => JSON.stringify(p)).join(", ")}${n3 ? " does not resolve on N3" : ""}`, {
            file: hit.source.path, line: hit.line,
            hint: n3
              ? `use h->path(TG_PATH_KIND_*), $TG_RUN_ROOT/$TG_DATA_DIR/$TG_CONFIG_FILE, or tgc_file_path()/tgc_exec_path() (executables/libs live as flat ${N3_FLAT.vendor_prefix}* files)`
              : "use h->path(TG_PATH_KIND_*) or the TG_* environment variables",
          });
      });
    },
  },
  {
    id: "n3.selinux-bypass",
    title: "SELinux or kernel-memory access",
    description: "N3 keeps SELinux enforcing and returns EPERM for /dev/mem; mods run in u:r:dji_services:s0 and cannot change the mode.",
    severity: "error",
    targets: ["n3"],
    check(ctx) {
      return scanSources(ctx, SELINUX_TOKEN).map((hit) =>
        issue("n3.selinux-bypass", "error", "N3 keeps SELinux enforcing; mods cannot change SELinux mode or write kernel memory", {
          file: hit.source.path, line: hit.line,
          hint: "remove setenforce//dev/mem/devmem/runcon/setcon access; use tg_host APIs and the Enforcing-compatible paths",
        }));
    },
  },
  {
    id: "n3.boot-trigger",
    title: "Upgrade-test boot trigger access",
    description: "/cache/upgrade_test and its saved command are the stock update-test boot trigger; a mod must not read or write it.",
    severity: "error",
    targets: ["n3"],
    check(ctx) {
      return scanSources(ctx, BOOT_TRIGGER).map((hit) =>
        issue("n3.boot-trigger", "error", `${device.paths.cache_dir} is the stock boot trigger; a mod must not touch it`, {
          file: hit.source.path, line: hit.line, hint: "boot start is managed by tinkerglass (tg boot on|off)",
        }));
    },
  },
  {
    id: "n3.vendor-write",
    title: "Write or namespace change in /vendor or /system",
    description: "On N3 /vendor is a flat read-only directory: no directories/symlinks may be created, nothing relabeled, and no stock or system partition may be modified.",
    severity: "error",
    targets: ["n3"],
    check(ctx) {
      const out: CompatIssue[] = [];
      for (const hit of scanSources(ctx, PROTECTED_PATH)) {
        const mutates = MUTATE_CALL.test(hit.text);
        const writes = OPEN_CALL.test(hit.text) && WRITE_FLAG.test(hit.text);
        if (!mutates && !writes) continue;
        out.push(issue("n3.vendor-write", "error", "direct write or directory/mount/relabel operation on /vendor or /system", {
          file: hit.source.path, line: hit.line,
          hint: "write only under run/data/config from h->path(); tgd owns /vendor installation and boot files",
        }));
      }
      return out;
    },
  },
  {
    id: "n3.data-exec",
    title: "Execute or dlopen from a data/run path",
    description: `On N3 Enforcing, dji_services may read /data (run/, data/) but cannot execute or mmap binaries from it; only flat ${N3_FLAT.vendor_prefix}* files in /vendor are executable and core.menu/tgd resolve those.`,
    severity: "warning",
    targets: ["n3"],
    check(ctx) {
      const out: CompatIssue[] = [];
      for (const source of ctx.sources) {
        const text = stripComments(source.text);
        if (!EXEC_CALL.test(text) || !DATA_PATH.test(text)) continue;
        const lines = text.split("\n");
        const line = Math.max(1, lines.findIndex((l) => EXEC_CALL.test(l)) + 1);
        out.push(issue("n3.data-exec", "warning", "exec or dlopen is used together with a mod data/run path; /data is not executable by dji_services on N3", {
          file: source.path, line,
          hint: `install helpers through build.bins and start them via a menu entry (flat ${N3_FLAT.vendor_prefix}* file), or resolve shared tinkerglass binaries with tgc_exec_path()`,
        }));
      }
      return out;
    },
  },
  {
    id: "n3.usb-mode",
    title: "Tinkerglass USB mode usage",
    description: "The tinkerglass USB mode is unavailable on the N3 (flat /vendor backend), so /dev/usb-ffs endpoints cannot be created or used.",
    severity: "error",
    targets: ["n3"],
    check(ctx) {
      const out: CompatIssue[] = scanSources(ctx, USB_MODE_SOURCE).map((hit) =>
        issue("n3.usb-mode", "error", "tinkerglass USB mode is unavailable on N3; /dev/usb-ffs cannot be used", {
          file: hit.source.path, line: hit.line,
          hint: "guard or disable USB-dependent code on N3; keep the mod usable without USB video/control endpoints",
        }));
      for (const a of ctx.artifacts)
        if (findAscii(a.data, "/dev/usb-ffs"))
          out.push(issue("n3.usb-mode", "error", "built file contains /dev/usb-ffs (tinkerglass USB mode is unavailable on N3)", {
            file: a.path, hint: "guard or disable USB-dependent code on N3",
          }));
      return out;
    },
  },
  {
    id: "n3.g3-symbol",
    title: "G3-specific symbol or name",
    description: `Names containing ${G3_PLATFORM_UP}/${G3_PLATFORM} refer to Goggles 3 (${G3_PLATFORM}) resources or symbols; verify they exist (or have a fallback) on N3 (${N3_PLATFORM}).`,
    severity: "warning",
    targets: ["n3"],
    check(ctx) {
      const out: CompatIssue[] = [];
      for (const hit of scanSources(ctx, G3_SYMBOL)) {
        const tokens = uniqueMatches(hit.text, new RegExp(G3_SYMBOL.source, "g"));
        out.push(issue("n3.g3-symbol", "warning", `G3-specific name ${tokens.map((t) => JSON.stringify(t)).join(", ")}; verify it exists or falls back on N3 (${N3_PLATFORM})`, {
          file: hit.source.path, line: hit.line,
          hint: "resolve the N3 symbol name or check the dlsym result and keep a working fallback",
        }));
      }
      for (const a of ctx.artifacts)
        if (findAscii(a.data, G3_PLATFORM_UP))
          out.push(issue("n3.g3-symbol", "warning", `built file contains a ${G3_PLATFORM_UP} (G3) symbol name; verify N3 (${N3_PLATFORM}) compatibility`,
            { file: a.path, hint: "add a fallback for the N3 symbol name or check dlsym at runtime" }));
      return out;
    },
  },

  // built artifacts
  {
    id: "artifact.missing",
    artifactRule: true,
    title: "Declared artifact missing",
    description: "Every preload library and binary declared in build.preload/build.bins must exist in a built release.",
    severity: "error",
    check(ctx) {
      const have = artifactMap(ctx);
      return expectedArtifacts(ctx.manifest).filter((e) => !have.has(e.path))
        .map((e) => issue("artifact.missing", "error", `missing ${e.path} (declared in build.${e.kind === "preload" ? "preload" : `bins`})`, {
          file: e.path, hint: "rebuild the mod release (tg dev build)",
        }));
    },
  },
  {
    id: "artifact.elf",
    artifactRule: true,
    title: "Not an AArch64 PIE ELF",
    description: "Preload libraries and programs must be valid 64-bit little-endian AArch64 ELF shared objects/PIE executables (the goggles are arm64).",
    severity: "error",
    check(ctx) {
      const have = artifactMap(ctx);
      const out: CompatIssue[] = [];
      for (const e of expectedArtifacts(ctx.manifest)) {
        const a = have.get(e.path);
        if (!a) continue;
        const info = artifactElf(a.data);
        if (info instanceof Error) {
          out.push(issue("artifact.elf", "error", `not a valid 64-bit ELF file: ${info.message}`, { file: a.path }));
          continue;
        }
        if (info.machine !== EM_AARCH64)
          out.push(issue("artifact.elf", "error", `not an AArch64 ELF (e_machine ${info.machine}); the goggles run arm64`, {
            file: a.path, hint: "compile with the Android NDK aarch64 toolchain (tg dev build)",
          }));
        if (info.type !== ET_DYN)
          out.push(issue("artifact.elf", "error", `not a shared object or PIE executable (e_type ${info.type})`, {
            file: a.path, hint: "build libraries with -shared -fPIC and programs with -fPIE -pie",
          }));
      }
      return out;
    },
  },
  {
    id: "artifact.elf-needed",
    artifactRule: true,
    title: "Disallowed shared library dependency",
    description: "Only bionic's libc.so, libdl.so, libm.so and liblog.so may be DT_NEEDED by a mod artifact.",
    severity: "error",
    check(ctx) {
      const have = artifactMap(ctx);
      const out: CompatIssue[] = [];
      for (const e of expectedArtifacts(ctx.manifest)) {
        const a = have.get(e.path);
        if (!a) continue;
        const info = artifactElf(a.data);
        if (info instanceof Error) continue;
        const bad = info.needed.filter((n) => !ALLOWED_NEEDED.has(n));
        if (bad.length)
          out.push(issue("artifact.elf-needed", "error", `needs ${bad.join(", ")}; allowed: ${[...ALLOWED_NEEDED].join(", ")}`, {
            file: a.path, hint: "link only bionic libc/libdl/libm/liblog; bundle code in your mod instead of external libraries",
          }));
      }
      return out;
    },
  },
  {
    id: "artifact.elf-textrel",
    artifactRule: true,
    title: "Text relocations",
    description: "Android's loader rejects ELF files with text relocations.",
    severity: "error",
    check(ctx) {
      const have = artifactMap(ctx);
      const out: CompatIssue[] = [];
      for (const e of expectedArtifacts(ctx.manifest)) {
        const a = have.get(e.path);
        if (!a) continue;
        const info = artifactElf(a.data);
        if (info instanceof Error || !info.textrel) continue;
        out.push(issue("artifact.elf-textrel", "error", "has text relocations, which Android's loader rejects", {
          file: a.path, hint: "compile with -fPIC/-fPIE (the standard build flags do this)",
        }));
      }
      return out;
    },
  },
  {
    id: "artifact.preload-symbols",
    artifactRule: true,
    title: "Missing preload exports",
    description: "A preload library must export TG_MOD's symbols (tg_mod_id, tg_mod_sdk_major/minor/patch) and tg_mod_init with default visibility.",
    severity: "error",
    check(ctx) {
      if (!ctx.manifest.build?.preload) return [];
      const a = artifactMap(ctx).get(preloadPath(ctx.manifest.id));
      if (!a) return [];
      const info = artifactElf(a.data);
      if (info instanceof Error) return [];
      const missing = ["tg_mod_id", "tg_mod_init", "tg_mod_sdk_major", "tg_mod_sdk_minor", "tg_mod_sdk_patch"]
        .filter((n) => !info.exports.has(n));
      if (!missing.length) return [];
      return [issue("artifact.preload-symbols", "error", `preload library is missing exported symbol(s) ${missing.join(", ")}`, {
        file: a.path,
        hint: "declare TG_MOD(\"<id>\") and export tg_mod_init with __attribute__((visibility(\"default\"))) (preloads compile with -fvisibility=hidden)",
      })];
    },
  },
  {
    id: "artifact.preload-id",
    artifactRule: true,
    title: "Preload mod id mismatch",
    description: "The tg_mod_id string embedded by TG_MOD must equal the manifest id.",
    severity: "error",
    check(ctx) {
      if (!ctx.manifest.build?.preload) return [];
      const a = artifactMap(ctx).get(preloadPath(ctx.manifest.id));
      if (!a) return [];
      const info = artifactElf(a.data);
      if (info instanceof Error || !info.exports.has("tg_mod_id")) return [];
      const id = info.symbolString("tg_mod_id");
      if (id === undefined)
        return [issue("artifact.preload-id", "error", "could not read tg_mod_id from the preload library", { file: a.path })];
      if (id === ctx.manifest.id) return [];
      return [issue("artifact.preload-id", "error", `tg_mod_id is ${JSON.stringify(id)}, expected ${JSON.stringify(ctx.manifest.id)}`, {
        file: a.path, hint: `make TG_MOD(${JSON.stringify(ctx.manifest.id)}) and the manifest id match`,
      })];
    },
  },
  {
    id: "artifact.preload-sdk",
    artifactRule: true,
    title: "Preload SDK version incompatible",
    description: "The SDK version embedded in a preload library must have the same major as the loader and be no newer: a loader at X.Y.Z accepts X.* up to X.Y.Z.",
    severity: "error",
    check(ctx) {
      if (!ctx.manifest.build?.preload) return [];
      const a = artifactMap(ctx).get(preloadPath(ctx.manifest.id));
      if (!a) return [];
      const info = artifactElf(a.data);
      if (info instanceof Error) return [];
      if (!["tg_mod_sdk_major", "tg_mod_sdk_minor", "tg_mod_sdk_patch"].every((n) => info.exports.has(n))) return [];
      const ma = info.symbolInt32("tg_mod_sdk_major"), mi = info.symbolInt32("tg_mod_sdk_minor"), pa = info.symbolInt32("tg_mod_sdk_patch");
      if (ma === undefined || mi === undefined || pa === undefined)
        return [issue("artifact.preload-sdk", "error", "could not read the embedded SDK version from the preload library", { file: a.path })];
      const modSdk = `${ma}.${mi}.${pa}`;
      if (valid(modSdk) === modSdk && major(modSdk) === major(ctx.profile.sdk) && lte(modSdk, ctx.profile.sdk)) return [];
      return [issue("artifact.preload-sdk", "error", `built against mod SDK ${modSdk}, incompatible with the app SDK ${ctx.profile.sdk} (same major, no newer)`, {
        file: a.path, hint: "rebuild with the current SDK (tg dev build)",
      })];
    },
  },
  {
    id: "check.source-scan-skipped",
    title: "Source rules not run on a built release",
    description: "A release archive contains compiled files only; source-level rules need a checkout (--dir=<checkout>).",
    severity: "info",
    check(ctx) {
      if (ctx.sourceKind !== "release") return [];
      return [issue("check.source-scan-skipped", "info", "built release checked (manifest and ELF artifacts); run with --dir=<checkout> to scan the source code as well")];
    },
  },
];

/** The rule catalogue, in report order. Add a rule here to extend the framework. */
export const COMPAT_RULES: readonly CompatRule[] = RULES;

function firmwareSemver(version: string): string {
  return version.split(".").map((part) => String(Number(part))).join(".");
}

// ---- runners --------------------------------------------------------------

function summarize(issues: CompatIssue[]): CompatReport["summary"] {
  const s = { errors: 0, warnings: 0, info: 0 };
  for (const i of issues) s[i.severity === "error" ? "errors" : i.severity === "warning" ? "warnings" : "info"]++;
  return s;
}

function makeReport(mod: CompatReport["mod"], profile: CompatProfile, source: CompatReport["source"], issues: CompatIssue[]): CompatReport {
  const summary = summarize(issues);
  return { mod, target: profile.target, profile, source, ok: summary.errors === 0, issues, summary };
}

function runRules(ctx: CompatContext): CompatIssue[] {
  const out: CompatIssue[] = [];
  const hasArtifacts = ctx.sourceKind === "release" || ctx.artifacts.length > 0;
  for (const rule of COMPAT_RULES) {
    if (rule.targets && !rule.targets.includes(ctx.profile.target)) continue;
    if (rule.artifactRule && !hasArtifacts) continue;
    out.push(...rule.check(ctx));
  }
  return out;
}

/** Check an already-validated manifest, optionally with sources and/or built artifacts. */
export function checkManifest(manifest: Manifest, opts: CompatManifestOptions = {}): CompatReport {
  const profile = getCompatProfile(opts.target, opts.firmware);
  const sourceKind = opts.sourceKind ?? "checkout";
  const ctx: CompatContext = {
    profile, manifest, sourceKind,
    sources: opts.sources ?? [], artifacts: opts.artifacts ?? [],
  };
  return makeReport({ id: manifest.id, name: manifest.name, version: manifest.version, ...(opts.dir ? { dir: opts.dir } : {}) },
    profile, sourceKind, runRules(ctx));
}

/** Folder names are not trusted for discovery; only the manifest validation decides. */
export function discoverModDirs(root: string): string[] {
  return [
    ...globSync("device/core/*/mod.json", { cwd: root }),
    ...globSync("mods/*/mod.json", { cwd: root }),
  ].sort().map((p) => join(root, p.replace(/\/mod\.json$/, "")));
}

const SOURCE_EXT = /\.(?:c|h|cc|cpp|cxx|hpp|hxx|m|mm|s|S)$/;
const SKIP_DIRS = new Set([".git", "node_modules", "test", "tests", "out", "dist", "build", "target"]);

function collectSources(dir: string): CompatSource[] {
  const out: CompatSource[] = [];
  const walk = (abs: string, rel: string) => {
    let entries;
    try { entries = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(join(abs, e.name), rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile() && SOURCE_EXT.test(e.name)) {
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (/(^|\/)gen\/tg_[a-z0-9_]+_contract\.h$/.test(path)) continue;   // generated for a build target, not the mod's code
        try {
          out.push({ path, text: readFileSync(join(abs, e.name), "utf8") });
        } catch { /* unreadable file: skip it */ }
      }
    }
  };
  walk(dir, "");
  return out;
}

function invalidReport(rule: string, message: string, profile: CompatProfile, source: "checkout" | "release"): CompatReport {
  return makeReport(null, profile, source, [issue(rule, "error", message)]);
}

/** Check a mod checkout: mod.json plus its C/C++ sources (tests are skipped). No device or NDK needed. */
export function checkModDir(dir: string, opts: CompatCheckOptions = {}): CompatReport {
  const profile = getCompatProfile(opts.target, opts.firmware);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "mod.json"), "utf8"));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return invalidReport("manifest.invalid", `cannot read mod.json: ${msg}`, profile, "checkout");
  }
  let manifest: Manifest;
  try {
    manifest = validateManifest(raw, "mod.json");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return invalidReport("manifest.invalid", msg, profile, "checkout");
  }
  return checkManifest(manifest, { ...opts, sourceKind: "checkout", sources: collectSources(dir), dir });
}

/** Check a standalone built mod release archive (tinkerglass-mod.zip): manifest + ELF artifacts. */
export async function checkRelease(zip: Uint8Array, opts: CompatCheckOptions = {}): Promise<CompatReport> {
  const profile = getCompatProfile(opts.target, opts.firmware);
  let release;
  try {
    release = await readModRelease(zip);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return invalidReport("release.invalid", msg, profile, "release");
  }
  const manifest = release.meta.manifest;
  const artifacts: CompatArtifact[] = [];
  for (const e of expectedArtifacts(manifest)) {
    const data = release.files.get(e.path);
    const meta = release.meta.files.find((f) => f.path === e.path);
    if (data) artifacts.push({ path: e.path, data, ...(meta ? { mode: meta.mode, label: meta.label } : {}) });
  }
  return checkManifest(manifest, { ...opts, sourceKind: "release", sources: [], artifacts });
}

export function relativeModPath(root: string, dir: string): string {
  return relative(root, dir).split(sep).join("/");
}
