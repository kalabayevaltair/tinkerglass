// `tg config`: a mod's settings as the goggles hold them. The schema (types, ranges, live and secret
// marks) comes from the installed version's settings file, so it needs no checkout of the mod, and a
// value it does not allow is refused before anything is written.
import { device, devPath } from "../../core/src/contract.ts";
import type { Goggles } from "../../core/src/goggles.ts";
import { Code, LinkError } from "../../core/src/link.ts";
import { checkSettingValue, type SettingRule } from "../../core/src/mod/manifest.ts";
import { BANDS, CHANNELS_5G, invalid, MODES, type Field } from "../../../mods/network/web/settings.ts";

/** What tg config asks of the goggles. */
export type ConfigGoggles = Pick<Goggles, "readFile" | "getConfig" | "setConfig">;

export interface SchemaField extends SettingRule { live: boolean; secret: boolean }

/** The fields of `mod` in the installed settings file, as host/core/src/plan.ts settingsText writes it. */
export function parseSettingsSchema(text: string, mod: string): Record<string, SchemaField> {
  const fields: Record<string, SchemaField> = {};
  for (const line of text.split("\n")) {
    const [kind, owner, key, , , opts] = line.split("\t");
    if (owner !== mod || !key) continue;
    // a key such as `constructor` is a valid setting name, so only own properties count
    if (kind === "live" || kind === "secret") {
      if (Object.hasOwn(fields, key)) fields[key][kind] = true;
      continue;
    }
    if (!["bool", "int", "enum", "string"].includes(kind) || Object.hasOwn(fields, key)) continue;
    const field: SchemaField = { type: kind, live: false, secret: false };
    if (kind === "enum") field.options = opts ? opts.split("|") : [];
    if (kind === "int" && opts) [field.min, field.max, field.step] = opts.split("|").slice(0, 3).map(Number);
    fields[key] = field;
  }
  return fields;
}

/** The installed version's schema of a mod; null when the goggles' settings file cannot be read. */
export async function installedSchema(g: ConfigGoggles, mod: string): Promise<Record<string, SchemaField> | null> {
  let file: Uint8Array | null;
  try { file = await g.readFile(devPath("current", device.files.settings)); }
  catch (e) {
    if (e instanceof LinkError && e.code === Code.IO) return null;
    throw e;
  }
  return file ? parseSettingsSchema(new TextDecoder().decode(file), mod) : null;
}

/** `value` is left out for an unknown key: the schema cannot say it is not a password. */
export interface ConfigProblem { key: string; value?: string; reason: string; allowed?: unknown }

const problemText = (p: ConfigProblem) => {
  if (p.value === undefined) return `  ${p.key}: ${p.reason}`;
  return `  ${p.key}: ${JSON.stringify(p.value)} ${p.reason}`;
};

/** A change refused before anything was written. */
export class ConfigRefused extends Error {
  readonly mod: string;
  readonly problems: ConfigProblem[];
  constructor(mod: string, problems: ConfigProblem[]) {
    super(`settings of ${mod} not changed:\n${problems.map(problemText).join("\n")}`);
    this.mod = mod;
    this.problems = problems;
  }
}

/** The network values `tg config network` checks as the mod's program does before the schema, and what each
 *  allows where that is a short list (a country is any ISO code). */
const NETWORK_CHECKED: Partial<Record<Field, readonly string[] | null>> = {
  mode: MODES, band: [...BANDS, "auto"], channel_5g: [...CHANNELS_5G, "off"],
  hotspot_5g: ["0", "1", "false", "true", "off", "on"], country: null,
};

/** Those of `values` the network mod's own check refuses, in the shape of a schema refusal. */
export function networkProblems(values: Record<string, string>): ConfigProblem[] {
  const out: ConfigProblem[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(NETWORK_CHECKED, key) || (key === "channel_5g" && value === "off")) continue;
    const reason = invalid(key as Field, value);
    if (!reason) continue;
    const allowed = NETWORK_CHECKED[key as Field];
    out.push(allowed ? { key, value, reason, allowed } : { key, value, reason });
  }
  // each is valid alone; together networkChanges refuses them
  if (["1", "on", "true"].includes(values.hotspot_5g ?? "") && values.channel_5g === "off")
    out.push({ key: "channel_5g", value: "off", reason: `conflicts with hotspot_5g=${values.hotspot_5g}` });
  return out;
}

/** Each value checked against the schema: the values in the form the goggles store, or every problem.
 *  Without a schema (the settings file unreadable) nothing is checked here; the goggles still refuse unknown keys. */
export function checkChanges(
  mod: string, schema: Record<string, SchemaField> | null, values: Record<string, string>,
): { values: Record<string, string>; problems: ConfigProblem[] } {
  if (!schema) return { values, problems: [] };
  const known = Object.keys(schema);
  const checked: Record<string, string> = {};
  const problems: ConfigProblem[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(schema, key)) {
      const reason = known.length ? `is not a setting of ${mod} (settings: ${known.join(", ")})` : `is not a setting: ${mod} has none`;
      problems.push({ key, reason, allowed: { keys: known } });
      continue;
    }
    const r = checkSettingValue(schema[key], value);
    if (r.ok) checked[key] = r.value;
    else problems.push({ key, value, reason: r.reason, allowed: r.allowed });
  }
  return { values: checked, problems };
}

export interface ConfigOutcome {
  config: Record<string, string>;
  reload: boolean;
  schema: Record<string, SchemaField> | null;
}

/** Show a mod's settings, or change some through the goggles' writer after checking them; throws
 *  ConfigRefused. A change that needs a reload is not applied here: the caller reloads. */
export async function changeConfig(g: ConfigGoggles, mod: string, values: Record<string, string>): Promise<ConfigOutcome> {
  const schema = await installedSchema(g, mod);
  if (!Object.keys(values).length) return { config: await g.getConfig(mod), reload: false, schema };
  const checked = checkChanges(mod, schema, values);
  if (checked.problems.length) throw new ConfigRefused(mod, checked.problems);
  const r = await g.setConfig(mod, checked.values, false);
  return { config: r.config, reload: r.reload, schema };
}
