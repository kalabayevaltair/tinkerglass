import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../../core/src/contract.ts";
import type { TgdStatus } from "../../core/src/tgd.ts";
import { statusText } from "../src/status.ts";

const fw = firmwareInfo("01.00.1600", "zv902");
const status = (over: Partial<TgdStatus> = {}): TgdStatus => ({
  ok: true, tgd: "0.5.0", installed: true, version: "0.5.0", dir: "v0.5.0-abc",
  mods: [{ id: "core.link", version: "1.0.0", kind: "core" }, { id: "qol", version: "0.1.0", kind: "mod" }],
  other_versions: [], boot_start_installed: true, boot_trigger: true, armed: false, disabled: false, attempts: 0, attempts_max: 2,
  build: { current: "", installed: null }, last_boot: null, last_crash: null,
  session: { running: true, info: { healthy: true } as never, health: { pid: 1, loaded: 3, expected: 3, frames: 5, seconds: 30 } },
  stock_ui: "stopped", vendor_ro: true, ram: false, tree: null, usb: { enabled: true, active: true, restart: false },
  battery: { soc: 43, charging: true, temp_c10: 235 }, ...over,
});

test("status: sections of labelled rows, mods and core apart, no escape codes without colour", () => {
  const text = statusText(status(), fw);
  assert.match(text, /^tinkerglass 0\.5\.0 +● healthy$/m);
  for (const title of ["Goggles", "Session", "Install", "Mods \\(1\\)", "Core \\(1\\)"]) assert.match(text, new RegExp(`^── ${title} ─+$`, "m"));
  assert.match(text, /^ {2}firmware {4}● 01\.00\.1600 {2}supported$/m);
  assert.match(text, /^ {2}battery {5}43 % {2}charging {2}23\.5 °C$/m);
  assert.match(text, /^ {2}qol 0\.1\.0$/m);
  assert.match(text, /^ {2}core\.link 1\.0\.0$/m);
  assert.doesNotMatch(text, /Attention|\x1b/);
  assert.match(statusText(status(), fw, { color: true }), /\x1b\[32m●\x1b\[0m healthy/);
});

test("status: a temporary install, a paused or killed boot start and a crash are said", () => {
  const text = statusText(status({ ram: true, armed: true, attempts: 1, last_crash: "x; suspect=qol; y" }), fw);
  assert.match(text, /^ {2}temporary {3}● in RAM\n {14}a restart brings back what is on \/vendor$/m);
  assert.match(text, /^ {2}boot start {2}● armed, 1\/2 failed starts\n {14}from the \/vendor install/m);
  assert.match(text, /^── Attention ─+\n {2}! the last crash points at qol$/m);
  assert.match(statusText(status({ disabled: true }), fw), /^ {2}boot start {2}● NEVER$/m);
});

test("status: not installed, and many mods fill columns within the width", () => {
  assert.match(statusText(null, fw), /^tinkerglass +○ not installed$/m);
  const mods = Array.from({ length: 12 }, (_, i) => ({ id: `module_number_${i}`, version: "1.0.0", kind: "mod" as const }));
  const lines = statusText(status({ mods }), fw, { width: 80 }).split("\n");
  const at = lines.findIndex((l) => l.startsWith("── Mods (12)"));
  const grid = lines.slice(at + 1, lines.indexOf("", at));
  assert.ok(grid.length > 1 && grid.length < 12);
  assert.ok(lines.every((l) => l.length <= 80), "fits the width");
});
