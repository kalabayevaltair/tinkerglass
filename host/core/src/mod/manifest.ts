// Mod manifest (mod.json): types and validation. Used by the build,
// the install planner and the web app. See docs/mods.md.

import { satisfies, valid, validRange } from "semver";
import { device } from "../contract.ts";
import { validateModSchema } from "../schema.ts";

export interface MenuEntry {
  label: string;
  subtitle?: string;
  icon?: string;          // file in the mod's assets (NC01 RGBA)
  run: string;            // name of one of build.bins
  args?: string[];
  priority?: number;
  kind?: "app" | "toggle" | "action" | "hidden";
  state?: string;
  page_label?: string;   // the label of its row on the mod's page in the console (default: label)
}

export interface ConfigField {
  type: "bool" | "string" | "enum" | "int";
  label: string;
  default: boolean | string | number;
  options?: string[];     // enum: the values, shown as they are written
  min?: number;           // int
  max?: number;
  step?: number;
  unit?: string;          // int: shown after the value, e.g. "%"
  live?: boolean;         // the mod picks up a change by itself: saving needs no UI reload
  secret?: boolean;       // string: a password; tg config and the app's form hide it
  help?: string;
  when?: Record<string, ConfigValue | ConfigValue[]>;   // shown only while these settings hold one of these values
}

export type ConfigValue = boolean | string | number;

export interface DataSlot {
  label: string;
  accept: string;         // MIME pattern for the web file picker
  file: string;           // name under data/<id>/
  max_kb: number;
  help?: string;
}

export interface BuildUnit {
  src: string[];          // globs relative to the mod directory
  libs?: string[];        // -l<lib>
  cflags?: string[];
  include?: string[];     // -I directories relative to the mod directory
  use?: ("ui" | "nanopb")[];   // SDK libraries compiled in (device/lib/<name>)
}

/** Code for another processor of the goggles (the radio's Cortex-M7): one C file, linked at fixed
 * addresses into a raw image, installed as an asset. */
export interface ImageUnit {
  src: string;            // relative to the mod directory
  ld: string;             // linker script
  max: number;            // bytes
  cflags?: string[];      // extra compiler flags for this image
  ldflags?: string[];     // extra linker flags for this image
}

export interface BuildProto {
  proto: string;
  options: string;
  out: string;
  generated: string[];
}

/** What the mod shows on the goggles' Home, rail and status pills (docs/mods.md, Home). Readings
 *  come from the status file the mod writes in its run dir; without a live one, `idle` shows. */
export interface HomeDecl {
  order?: number;         // place on Home, lower first (cards, rows, pills, footer)
  glyph?: string;         // one of contract home.glyphs
  status?: string;        // file name in run/<id>/, default contract home.status
  idle?: string;          // the reading without a live status
  hint?: string;          // the line under it
  card?: boolean;         // a card at the top of Home
  footer?: string;        // a line in the rail's LIVE footer, with this label
  pills?: string[];       // pills by DJI's readouts, each a glyph while it is idle
  logs?: { label: string; file: string }[];  // log files in run/<id>/ for the Logs screen
}

/** The status card on the mod's page in the console (docs/mods.md, The console). Opt-in; it reads the
 *  status file `home` names, and `idle` and `hint` default to `home`'s. */
export interface PageDecl {
  status?: boolean;       // show the card
  idle?: string;          // the reading without a live status
  hint?: string;          // the line under it
}

/** SDK libraries a program can use (device/lib/<name>). */
export const SDK_LIBS = ["ui", "nanopb"] as const;

export interface ModAuthor {
  name: string;
  email?: string;
  github?: string;
  x?: string;
  mastodon?: string;
  website?: string;
  discord?: string;
}

export type ModMaturity = "stable" | "alpha" | "beta" | "eol";

/** DJI internal platform ID → SemVer range of the supported official firmware versions. */
export type ModPlatforms = Record<string, string>;

const MOD_IMAGE_TYPES: Record<string, string> = {
  avif: "image/avif", gif: "image/gif", jpeg: "image/jpeg", jpg: "image/jpeg",
  png: "image/png", svg: "image/svg+xml", webp: "image/webp",
};

export function modImageType(path: string): string | undefined {
  const filename = path.slice(path.lastIndexOf("/") + 1);
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return undefined;
  const extension = filename.slice(dot + 1).toLowerCase();
  return Object.hasOwn(MOD_IMAGE_TYPES, extension) ? MOD_IMAGE_TYPES[extension] : undefined;
}

interface ManifestFields {
  id: string;
  name: string;
  version: string;
  summary: string;
  description?: string;
  license?: string;
  links?: { source?: string; homepage?: string; issues?: string; companions?: { label: string; url: string }[] };
  default?: boolean;
  capabilities?: string[];
  build?: { preload?: BuildUnit; bins?: Record<string, BuildUnit>; images?: Record<string, ImageUnit>; protos?: BuildProto[] };
  assets?: string[];      // globs relative to the mod directory
  images?: string[];      // screenshot paths relative to the mod directory, shown in order
  menu?: MenuEntry[];
  config?: Record<string, ConfigField>;
  data?: Record<string, DataSlot>;
  home?: HomeDecl;
  page?: PageDecl;
  web?: { panel?: string };
}

export type Manifest = ManifestFields & (
  | { schema: 2; authors?: string[]; experimental?: boolean; firmware?: string[]; requires?: string[]; conflicts?: string[] }
  | { schema: 3; authors?: (ModAuthor | string)[]; maturity?: ModMaturity;
      sdk: string; platforms: ModPlatforms;
      requires?: Record<string, string>; conflicts?: Record<string, string> }
);

/** Throws with a readable message when the manifest is invalid. */
export function validateManifest(m: unknown, where = "mod.json"): Manifest {
  const fail = (msg: string): never => { throw new Error(`${where}: ${msg}`); };
  validateModSchema(m, where);
  const x = m;
  // installed as manifests/<id>.json and sent whole in one control-link answer (get_manifest)
  const size = new TextEncoder().encode(JSON.stringify(x)).length;
  if (size > device.limits.mod_manifest_max)
    fail(`${size} bytes as compact JSON, more than the ${device.limits.mod_manifest_max} the goggles keep (limits.mod_manifest_max)`);
  const imagePaths = new Set<string>();
  for (const path of x.images ?? []) {
    if (imagePaths.has(path)) fail(`images: duplicate path ${JSON.stringify(path)}`);
    imagePaths.add(path);
    if (!modImageType(path)) fail(`images: ${path} must use a supported image format`);
  }
  if (x.schema === 3) {
    if ("firmware" in x) fail("firmware is not supported in schema 3; use platforms");
    if ("experimental" in x) fail("experimental is not supported in schema 3; use maturity");
    if ("tinkerglass" in x) fail("tinkerglass is not supported in schema 3; use sdk");
    if (Object.values(x.platforms).some((range) => !validRange(range)))
      fail("platforms must be a nonempty object mapping platform IDs to SemVer ranges");
    for (const author of x.authors ?? []) {
      if (typeof author !== "string") {
        for (const field of ["github", "x", "mastodon", "website", "discord"] as const) {
          const value = author[field];
          if (value === undefined) continue;
          let url: URL;
          try { url = new URL(value); } catch { fail(`author ${field} must be an HTTP(S) URL`); }
          if (!["http:", "https:"].includes(url!.protocol) || url!.username || url!.password)
            fail(`author ${field} must be an HTTP(S) URL`);
        }
      }
    }
    if (!/^\d/.test(x.version) || !valid(x.version)) fail("version must be a SemVer version");
    if (!validRange(x.sdk)) fail("sdk must be a SemVer range");
    for (const [field, constraints] of [["requires", x.requires], ["conflicts", x.conflicts]] as const) {
      for (const [id, range] of Object.entries(constraints ?? {}))
        if (!validRange(range)) fail(`${field}: ${id} must have a SemVer range`);
    }
  }
  const bins = Object.keys(x.build?.bins ?? {});
  // the preload is built without them: the libraries start threads, own the screen or the USB interface, all wrong inside the stock UI
  if (x.build?.preload?.use?.length) fail("build.preload cannot use SDK libraries (they are for build.bins)");
  if (x.build?.protos !== undefined) {
    if (x.build.protos.some((proto) => {
      const name = proto.proto.split("/").pop()!;
      const stem = name.slice(0, -6);
      return !proto.generated.includes(`${stem}.pb.c`) || !proto.generated.includes(`${stem}.pb.h`);
    }))
      fail("build.protos must declare relative schema, options, output and generated filenames");
    // keep only the validated fields: anything else (e.g. a `ts` output) must stay inert
    x.build.protos = x.build.protos.map(({ proto, options, out, generated }) => ({ proto, options, out, generated: [...generated] }));
    const outputs = new Set<string>();
    const inputs = new Set(x.build.protos.flatMap((proto) => [proto.proto, proto.options]));
    for (const proto of x.build.protos)
      for (const name of proto.generated) {
        const output = `${proto.out}/${name}`;
        if (outputs.has(output) || inputs.has(output)) fail("build.protos has overlapping input or output files");
        outputs.add(output);
      }
  }
  for (const e of x.menu ?? []) {
    if (!bins.includes(e.run)) fail(`menu entry runs unknown binary ${e.run}`);
    if ((e.kind === "toggle") !== (e.state !== undefined)) fail(`menu entry ${e.label}: a toggle needs state, and only a toggle has one`);
    if (e.page_label !== undefined && e.kind === "hidden") fail(`menu entry ${e.label}: a hidden entry has no row for page_label`);
  }
  // the console's page holds settings_fields settings; its strings sit pinned at the foot, where
  // settings_strings rows always fit (device/lib/ui/draw.c, the pinned block: at most half the pane)
  const fields = Object.values(x.config ?? {});
  if (fields.length > device.limits.settings_fields)
    fail(`config: ${fields.length} settings; a mod's page on the goggles holds ${device.limits.settings_fields}`);
  const strings = fields.filter((f) => f.type === "string").length;
  if (strings > device.limits.settings_strings)
    fail(`config: ${strings} string settings; a mod's page on the goggles shows ${device.limits.settings_strings}`);
  for (const [k, f] of Object.entries(x.config ?? {})) {
    // labels and values travel in the device's tab-separated settings file, which C reads as a string
    const text = /^[^\t\r\n|\0]{1,60}$/;
    if (!text.test(f.label)) fail(`config ${k}: bad label`);
    if (f.secret !== undefined && f.type !== "string") fail(`config ${k}: secret must be true or false, on a string`);
    if (f.type === "enum") {
      for (const option of f.options!)
        if (!text.test(option) || option !== option.trim()) fail(`config ${k}: bad option ${JSON.stringify(option)}`);
      if (!f.options!.includes(String(f.default))) fail(`config ${k}: default not in options`);
    }
    if (f.type === "int") {
      const min = f.min ?? 0, max = f.max ?? 100;
      if (min >= max) fail(`config ${k}: bad int range`);
      if (Number(f.default) < min || Number(f.default) > max) fail(`config ${k}: default out of range`);
      if (f.unit !== undefined && !/^[^\t\r\n|\0]{1,8}$/.test(f.unit)) fail(`config ${k}: bad unit`);
    }
    for (const [ref, want] of Object.entries(f.when ?? {})) {
      const r = ref !== k && Object.hasOwn(x.config!, ref) ? x.config![ref] : undefined;
      // the goggles leave string settings out, so they could not evaluate a condition on one
      if (!r || r.type === "string") fail(`config ${k}: when needs another bool, enum or int setting of this mod, not ${ref}`);
      const fits = (v: ConfigValue) => r!.type === "bool" ? typeof v === "boolean"
        : r!.type === "enum" ? typeof v === "string" && r!.options!.includes(v)
        : typeof v === "number" && v >= (r!.min ?? 0) && v <= (r!.max ?? 100);
      for (const v of [want].flat()) if (!fits(v)) fail(`config ${k}: when ${ref} ${JSON.stringify(v)} is not a value of ${ref}`);
    }
  }
  if (x.home !== undefined) validateHome(x.home, fail);
  if (x.page?.status && !x.home) fail("page: status needs a home block: the card shows home's status file");
  return x;
}

/** Glyph names a mod's home may use; device/lib/ui and core.display draw them. */
export const HOME_GLYPHS: readonly string[] = device.home.glyphs;

function validateHome(h: HomeDecl, fail: (msg: string) => never) {
  const glyph = (g: string, what: string) => {
    if (!HOME_GLYPHS.includes(g)) fail(`home: ${what} ${JSON.stringify(g)} is not one of ${HOME_GLYPHS.join(", ")}`);
  };
  if (h.glyph !== undefined) glyph(h.glyph, "glyph");
  if (h.pills !== undefined) {
    if (h.pills.length > device.home.pills) fail(`home: 1 to ${device.home.pills} pills`);
    for (const g of h.pills) glyph(g, "pill");
  }
  if (h.logs !== undefined && h.logs.length > device.home.logs) fail(`home: at most ${device.home.logs} logs`);
}

/** Core modules (first-party, always installed) are the ones with the core. prefix.
 *  Mods are not typed otherwise: what a mod does follows from what it contains. */
export const isCore = (id: string) => id.startsWith("core.");

export const modMaturity = (manifest: Manifest): ModMaturity =>
  manifest.schema === 3 ? manifest.maturity ?? "stable" : manifest.experimental ? "alpha" : "stable";
/** "01.00.1600" → "1.0.1600": firmware versions carry leading zeros SemVer forbids. */
function firmwareSemver(version: string): string {
  // Number() also accepts empty components, exponents and hex. Never turn those
  // into a compatibility match, even for a mod that declares a wildcard.
  if (!/^\d+\.\d+\.\d+$/.test(version)) return "";
  return version.split(".").map((part) => part.replace(/^0+(?=\d)/, "")).join(".");
}
export const supportsPlatform = (manifest: Manifest, platform: string): boolean =>
  manifest.schema === 3 ? Object.hasOwn(manifest.platforms, platform) : true;
export const supportsFirmware = (manifest: Manifest, platform: string, version: string): boolean =>
  manifest.schema === 3
    ? supportsPlatform(manifest, platform) && satisfies(firmwareSemver(version), manifest.platforms[platform])
    : !manifest.firmware || manifest.firmware.includes(version);
export const isAlpha = (manifest: Manifest) => modMaturity(manifest) === "alpha";
export const isExperimental = (manifest: Manifest) => ["alpha", "beta"].includes(modMaturity(manifest));
/** The ids a mod requires, either schema. */
export const requiredIds = (manifest: Manifest): string[] =>
  Array.isArray(manifest.requires) ? manifest.requires : Object.keys(manifest.requires ?? {});
export const authorNames = (manifest: Manifest) =>
  (manifest.authors ?? []).map((author) => typeof author === "string" ? author : author.name);

/** run/ and data/ directory name of a module: core.display → display */
export function dirName(id: string): string {
  return id.startsWith("core.") ? id.slice(5) : id;
}

/** Install-relative directory of a module's files. */
export function modRoot(id: string): string {
  return id.startsWith("core.") ? "core" : `mods/${id}`;
}

/** Install-relative path of a module's preload library. */
export function preloadPath(id: string): string {
  return id.startsWith("core.") ? `core/${dirName(id)}.so` : `mods/${id}/${id}.so`;
}

/** Whether saving these keys needs a UI reload (a restart of the mods): yes unless all are live. */
export function needsReload(m: Manifest, keys: string[]): boolean {
  return keys.some((k) => !m.config?.[k]?.live);
}

/** The keys of values to hide unless the user asks for secrets: only a key `m` declares, and not as
 *  secret, is shown. `m` is the installed version's schema, or a local checkout's manifest, which
 *  may not match the installed version. */
export function hiddenSettings(m: { config?: Record<string, { secret?: boolean }> } | undefined, values: Record<string, unknown>): string[] {
  return Object.keys(values).filter((k) => {
    const f = m?.config && Object.hasOwn(m.config, k) ? m.config[k] : undefined;
    return !f || f.secret === true;
  });
}

/** What a setting's values must satisfy, as a settings file (plan.ts settingsText) describes them. */
export interface SettingRule {
  type: string;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
}

export type SettingCheck =
  | { ok: true; value: string }
  | { ok: false; reason: string; allowed: { values: string[] } | { options: string[] } | { min?: number; max?: number; step: number } };

const BOOL_ON = ["1", "true", "on"], BOOL_OFF = ["0", "false", "off"];

// in BigInt: n - base can pass 2^53 and round even when both are safe integers
const onStep = (n: number, base: number, step: number) =>
  Number.isInteger(base) && Number.isInteger(step) && (BigInt(n) - BigInt(base)) % BigInt(step) === 0n;

/** Whether the goggles take `raw` as it is, and the form they store. The rules are tgc_cfg_normalize's
 *  (device/runtime/common/tgc.c), except that a value it would replace by the default or clamp, and an
 *  int off its step, is refused; device/runtime/common/test/cfg-normalize.test.ts compares the two. */
export function checkSettingValue(f: SettingRule, raw: string): SettingCheck {
  if (f.type === "bool") {
    if (BOOL_ON.includes(raw)) return { ok: true, value: "1" };
    if (BOOL_OFF.includes(raw)) return { ok: true, value: "0" };
    const values = [...BOOL_ON, ...BOOL_OFF];
    return { ok: false, reason: `is not one of ${values.join(", ")}`, allowed: { values } };
  }
  if (f.type === "enum") {
    const options = f.options ?? [];
    if (options.includes(raw)) return { ok: true, value: raw };
    return { ok: false, reason: `is not one of ${options.join(", ")}`, allowed: { options } };
  }
  if (f.type !== "int") return { ok: true, value: raw };
  const { min, max } = f;
  const step = f.step !== undefined && f.step > 0 ? f.step : 1;
  const allowed = { min, max, step };
  const bounded = min !== undefined && max !== undefined;
  const bounds = bounded ? `${min} to ${max}` : "any";
  const range = step === 1 ? bounds : `${bounds} in steps of ${step}`;
  // strtol's syntax: leading white space, a sign, decimal digits, nothing after
  const n = /^[ \t\n\v\f\r]*[+-]?[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n)) return { ok: false, reason: `is not a whole number (${range})`, allowed };
  if (bounded && (n < min || n > max)) return { ok: false, reason: `is out of range (${range})`, allowed };
  if (!onStep(n, min ?? 0, step)) return { ok: false, reason: `is not on the step (${range})`, allowed };
  return { ok: true, value: String(n) };
}

/** Whether a setting applies: every setting its `when` names holds one of the listed values
 *  (values not given count as their defaults). */
export function settingShown(config: Record<string, ConfigField>, f: ConfigField, values: Record<string, unknown>): boolean {
  return Object.entries(f.when ?? {}).every(([ref, want]) => [want].flat().includes((values[ref] ?? config[ref]?.default) as ConfigValue));
}

/** Serialize config values as the device-side key=value file. */
export function configText(m: Manifest, values: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [k, f] of Object.entries(m.config ?? {})) {
    let v = k in values ? values[k] : f.default;
    if (f.type === "bool") v = v ? "1" : "0";
    const s = String(v).replace(/[\r\n]/g, " ");
    lines.push(`${k}=${s}`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

/** Parse a key=value config file (as read back from the goggles). */
export function parseConfig(m: Manifest, text: string): Record<string, boolean | string | number> {
  const raw = new Map<string, string>();
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) raw.set(line.slice(0, i), line.slice(i + 1));
  }
  const out: Record<string, boolean | string | number> = {};
  for (const [k, f] of Object.entries(m.config ?? {})) {
    const v = raw.get(k);
    if (v === undefined) out[k] = f.default;
    else if (f.type === "bool") out[k] = v === "1";
    else if (f.type === "int") out[k] = Number.parseInt(v, 10) || 0;
    else out[k] = v;
  }
  return out;
}
