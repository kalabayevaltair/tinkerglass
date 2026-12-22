// tg config checks values on the host (checkSettingValue) before tgd's writer stores them through
// tgc_cfg_normalize: the host must accept exactly what the goggles store unchanged.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { settingsText } from "../../../../host/core/src/plan.ts";
import { checkSettingValue, validateManifest } from "../../../../host/core/src/mod/manifest.ts";
import type { BundleMod } from "../../../../host/core/src/bundle.ts";
import { parseSettingsSchema } from "../../../../host/cli/src/config-cmd.ts";

const { before, after, test } = linuxC;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const tmp = tmpDir("cfg-normalize-");
const driver = join(tmp, "cfg_normalize");

const manifest = validateManifest({
  schema: 2, id: "example", name: "Example", version: "1", summary: "s",
  build: { preload: { src: ["example.c"] } },
  config: {
    on: { type: "bool", label: "On", default: true },
    channel: { type: "int", label: "Channel", default: 6, min: 1, max: 13 },
    power: { type: "int", label: "Power", default: 20, min: 10, max: 50, step: 10, unit: "%" },
    offset: { type: "int", label: "Offset", default: 0, min: -5, max: 5 },
    bandwidth: { type: "enum", label: "Bandwidth", default: "20 MHz", options: ["10 MHz", "20 MHz"] },
  },
});
const settings = settingsText([{ manifest, files: [] } as BundleMod]);

before(() => {
  execFileSync("cc", ["-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Wno-format-truncation", "-std=gnu11",
    "-I", join(root, "device/sdk"), "-I", join(root, "device/runtime/common"),
    "-o", driver, join(root, "device/runtime/common/test/cfg_normalize.c"), join(root, "device/runtime/common/tgc.c")]);
  mkdirSync(join(tmp, "vendor/tinkerglass/current"), { recursive: true });
  writeFileSync(join(tmp, "vendor/tinkerglass/current/settings"), settings);
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const cases: [string, string[]][] = [
  ["on", ["1", "true", "on", "0", "false", "off", "On", "TRUE", " 1", "1 ", "yes", ""]],
  ["channel", ["7", "+7", "007", " 7", "\t7", "7 ", "1", "13", "0", "14", "-3", "six", "", "7.0", "1e1", "0x5",
    "99999999999999999999", "-99999999999999999999"]],
  ["power", ["30", "+50", "10", "25", "5", "60", "45"]],
  ["offset", ["-5", "-0", "+0", "5", "-6", "-2"]],
  ["bandwidth", ["20 MHz", "10 MHz", "20 mhz", "20MHz", " 20 MHz", "bogus", "", "10 MHz|20 MHz"]],
];

test("a value the host accepts is stored unchanged by the goggles; one it refuses they replace, clamp, or take off its step", () => {
  const schema = parseSettingsSchema(settings, "example");
  const input = cases.flatMap(([key, values]) => values.map((v) => `${key}\t${v}\n`)).join("");
  const device = execFileSync(driver, ["example"], { input, encoding: "utf8", env: { ...process.env, TG_ROOT: tmp } }).split("\n");
  let i = 0, refused = 0;
  for (const [key, values] of cases) for (const raw of values) {
    const [rc, stored] = device[i++].split("\t");
    const host = checkSettingValue(schema[key], raw);
    const where = `${key}=${JSON.stringify(raw)}: goggles ${rc} ${JSON.stringify(stored)}, host ${JSON.stringify(host)}`;
    if (host.ok) {
      assert.deepEqual([rc, stored], ["0", host.value], where);
      continue;
    }
    refused++;
    if (rc === "1") continue;                                     // replaced by the default
    assert.equal(rc, "0", where);
    assert.equal(schema[key].type, "int", where);
    const n = Number(raw);
    if (String(n) !== stored) continue;                           // clamped into min..max
    assert.match(host.reason, /not on the step/, where);
  }
  assert.ok(refused > 20 && refused < i - 10, `${refused} of ${i} refused`);
});
