import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleMod } from "../../core/src/bundle.ts";
import { Code, LinkError } from "../../core/src/link.ts";
import { hiddenSettings, validateManifest } from "../../core/src/mod/manifest.ts";
import { settingsText } from "../../core/src/plan.ts";
import { changeConfig, checkChanges, ConfigRefused, networkProblems, parseSettingsSchema, type ConfigGoggles } from "../src/config-cmd.ts";

const mod = (id: string, config: Record<string, unknown>) => ({
  manifest: validateManifest({ schema: 2, id, name: id, version: "1", summary: "s", build: { preload: { src: ["m.c"] } }, config }),
  files: [],
}) as unknown as BundleMod;

// the file the goggles hold, as an install writes it
const settings = settingsText([
  mod("net", {
    mode: { type: "enum", label: "Mode", default: "hotspot", options: ["hotspot", "join"], live: true },
    ap_psk: { type: "string", label: "Password", default: "", secret: true },
    channel: { type: "int", label: "Channel", default: 6, min: 1, max: 13 },
    power: { type: "int", label: "Power", default: 20, min: 10, max: 50, step: 10, unit: "%" },
    portal: { type: "bool", label: "Portal", default: false },
  }),
  mod("other", { x: { type: "bool", label: "X", default: true } }),
]);
const schema = parseSettingsSchema(settings, "net");

test("the installed settings file gives each key's rules and live and secret marks; another mod's keys stay out", () => {
  assert.deepEqual(schema, {
    mode: { type: "enum", live: true, secret: false, options: ["hotspot", "join"] },
    ap_psk: { type: "string", live: false, secret: true },
    channel: { type: "int", live: false, secret: false, min: 1, max: 13, step: 1 },
    power: { type: "int", live: false, secret: false, min: 10, max: 50, step: 10 },
    portal: { type: "bool", live: false, secret: false },
  });
  assert.deepEqual(hiddenSettings({ config: schema }, { mode: "join", ap_psk: "x", stray: "1" }), ["ap_psk", "stray"]);
});

test("every value outside the schema is refused with the key, the value and what is allowed", () => {
  const { problems } = checkChanges("net", schema, { mode: "bogus", channel: "14", power: "25", portal: "On", nope: "1", ap_psk: "a b" });
  assert.deepEqual(problems, [
    { key: "mode", value: "bogus", reason: "is not one of hotspot, join", allowed: { options: ["hotspot", "join"] } },
    { key: "channel", value: "14", reason: "is out of range (1 to 13)", allowed: { min: 1, max: 13, step: 1 } },
    { key: "power", value: "25", reason: "is not on the step (10 to 50 in steps of 10)", allowed: { min: 10, max: 50, step: 10 } },
    { key: "portal", value: "On", reason: "is not one of 1, true, on, 0, false, off", allowed: { values: ["1", "true", "on", "0", "false", "off"] } },
    { key: "nope", reason: "is not a setting of net (settings: mode, ap_psk, channel, power, portal)", allowed: { keys: ["mode", "ap_psk", "channel", "power", "portal"] } },
  ]);
  assert.match(checkChanges("gone", {}, { a: "1" }).problems[0].reason, /gone has none/);
});

test("the step is checked exactly near 2^53, where n - min rounds as a double", () => {
  const big = parseSettingsSchema(settingsText([mod("big", { n: { type: "int", label: "N", default: 0, min: -2, max: Number.MAX_SAFE_INTEGER, step: 2 } })]), "big");
  assert.match(checkChanges("big", big, { n: String(Number.MAX_SAFE_INTEGER) }).problems[0]?.reason ?? "", /not on the step/);
  assert.deepEqual(checkChanges("big", big, { n: String(Number.MAX_SAFE_INTEGER - 1) }), { values: { n: "9007199254740990" }, problems: [] });
});

test("a setting named like an Object property is read and checked like any other", () => {
  const own = parseSettingsSchema(settingsText([mod("odd", { constructor: { type: "bool", label: "C", default: false, live: true } })]), "odd");
  assert.deepEqual(own, { constructor: { type: "bool", live: true, secret: false } });
  assert.deepEqual(checkChanges("odd", own, { constructor: "off" }), { values: { constructor: "0" }, problems: [] });
});

test("a value under an unknown key is not shown in the refusal: it may be a password", () => {
  const e = new ConfigRefused("net", checkChanges("net", schema, { ap_pks: "hunter22" }).problems);
  assert.doesNotMatch(e.message, /hunter22/);
  assert.doesNotMatch(JSON.stringify(e.problems), /hunter22/);
  assert.match(e.message, /^ {2}ap_pks: is not a setting of net/m);
});

function goggles(settingsFile: string | null) {
  const sets: Record<string, string>[] = [];
  const g: ConfigGoggles = {
    async readFile() { return settingsFile === null ? null : new TextEncoder().encode(settingsFile); },
    async getConfig() { return {}; },
    async setConfig(_mod, values) { sets.push(values); return { config: values, reload: false, reloading: false }; },
  };
  return { g, sets };
}

test("tg config network: the mod's own check refuses in the same shape, with what is allowed", () => {
  assert.deepEqual(networkProblems({ mode: "bogus", band: "auto", channel_5g: "off", ssid: "x", country: "de", hotspot_5g: "maybe" }), [
    { key: "mode", value: "bogus", reason: "must be hotspot or join (use the Network switch to stop the link)", allowed: ["hotspot", "join"] },
    { key: "country", value: "de", reason: "must be a two-letter country code in capitals (US, DE, JP …), or empty" },
    { key: "hotspot_5g", value: "maybe", reason: "must be on or off", allowed: ["0", "1", "false", "true", "off", "on"] },
  ]);
  assert.deepEqual(networkProblems({ mode: "join", band: "5low", channel_5g: "44", country: "", hotspot_5g: "on" }), []);
  const refused = new ConfigRefused("network", networkProblems({ band: "5.8" }));
  assert.deepEqual(refused.problems, [{ key: "band", value: "5.8", reason: "must be both, 5low, 5, 24", allowed: ["both", "5low", "5", "24", "auto"] }]);
  // valid alone, refused together
  assert.deepEqual(networkProblems({ channel_5g: "off", hotspot_5g: "on" }), [{ key: "channel_5g", value: "off", reason: "conflicts with hotspot_5g=on" }]);
  assert.deepEqual(networkProblems({ channel_5g: "off", hotspot_5g: "off" }), []);
});

test("a change with any refused value writes nothing", async () => {
  const { g, sets } = goggles(settings);
  await assert.rejects(changeConfig(g, "net", { channel: "6", mode: "bogus" }), (e) => {
    assert.ok(e instanceof ConfigRefused);
    assert.equal(e.message, 'settings of net not changed:\n  mode: "bogus" is not one of hotspot, join');
    return true;
  });
  assert.deepEqual(sets, []);
});

test("valid values go to the goggles in the form they store; without a settings file the goggles alone check them", async () => {
  const { g, sets } = goggles(settings);
  await changeConfig(g, "net", { portal: "on", channel: "+7" });
  assert.deepEqual(sets, [{ portal: "1", channel: "7" }]);
  const old = goggles(null);
  const r = await changeConfig(old.g, "net", { anything: "x" });
  assert.equal(r.schema, null);
  assert.deepEqual(old.sets, [{ anything: "x" }]);
  const denied = goggles(settings);
  denied.g.readFile = async () => { throw new LinkError("cannot read: Permission denied", Code.IO); };
  assert.equal((await changeConfig(denied.g, "net", { anything: "x" })).schema, null);
  denied.g.readFile = async () => { throw new LinkError("the link closed"); };
  await assert.rejects(changeConfig(denied.g, "net", { anything: "x" }), /the link closed/);
});
