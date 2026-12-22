// The border between the backends and everything else: hosts ask a backend, never the layout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../leftovers.ts";
import { backendOf, requirePart } from "../src/backend.ts";
import { firmwareInfo } from "../src/contract.ts";
import type { LinkGoggles } from "../src/goggles.ts";

const HOST = resolve(fileURLToPath(import.meta.url), "../../..");
const sources = ["core/src", "cli/src", "web/src"].flatMap((dir) =>
  readdirSync(join(HOST, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|svelte)$/.test(f) && !/(^|\/)gen\//.test(f))
    .map((f) => ({ path: relative(HOST, join(HOST, dir, f)), text: readFileSync(join(HOST, dir, f), "utf8") })));
/** The names a file imports as values (not types) from a core module. */
const imports = (text: string, module: string): string[] =>
  [...text.matchAll(/^\s*import (type )?\{([^}]*)\} from "([^"]+)"/gm)]
    .filter((m) => !m[1] && m[3].endsWith(`/${module}.ts`))
    .flatMap((m) => m[2].split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type ")).map((n) => n.split(" as ")[0]));

test("only the backends and the flat layout's own modules look at the layout", () => {
  const allowed = ["backend", "contract", "flat", "flatinstall", "flatsession", "selinux", "vendorpush"].map((m) => `core/src/${m}.ts`);
  const found = sources.filter((s) => /installLayout|vendor_flat/.test(s.text)).map((s) => s.path);
  assert.deepEqual(found.filter((p) => !allowed.includes(p)), [], "ask backendOf(firmware) instead: an operation, or whether it has the part");
});

test("hosts reach the layout-dependent operations through a backend only", () => {
  // what a layout without the part never reaches (requirePart, `backend.usbMode`), or is no operation
  const free = ["BOOT_MODES", "canSwitch", "enterUsbMode", "maybeEnterUsbMode", "usbSwitchWanted"];
  for (const { path, text } of sources) {
    if (path === "core/src/backend.ts") continue;
    if (path !== "core/src/flatbackend.ts")   // a backend itself: it shares what the server does on both
      assert.deepEqual(imports(text, "install").filter((n) => !free.includes(n)), [], `${path} imports from install.ts`);
    if (!path.startsWith("core/src/flat"))
      assert.deepEqual([...imports(text, "flatbackend"), ...imports(text, "flatinstall"), ...imports(text, "flatsession")], [], path);
    if (path.startsWith("core/")) continue;
    assert.doesNotMatch(text, /\.link\.(start|setBoot|commit|settle|revert|uninstall)\(/, `${path}: ask a backend`);
  }
});

test("the firmware picks the backend; unknown firmware gets the versioned one", () => {
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902")), n3 = backendOf(firmwareInfo("01.00.0900", "zv300"));
  assert.notEqual(g3.ram, n3.ram);
  assert.equal(backendOf(null), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv902")), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv300")).ram, n3.ram, "an unknown N3 firmware is still an N3");
});

test("the optional parts: what each layout has, and an error that names the goggles", () => {
  const parts = (platform: string) => { const b = backendOf(firmwareInfo(null, platform)); return [b.ram, b.usbMode, b.rollback]; };
  assert.deepEqual(parts("zv902"), [true, true, true]);
  assert.deepEqual(parts("zv300"), [false, false, false]);
  assert.throws(() => requirePart(firmwareInfo("01.00.0900", "zv300"), "usbMode", "the tinkerglass USB mode"), /^Error: the tinkerglass USB mode is not available on the DJI Goggles N3$/);
  requirePart(null, "rollback", "a rollback");
});

test("the Goggles 3 backend never opens the service channel", async () => {
  let asked = "";
  const status = { installed: false, session: { running: false } };
  const g = { via: "adb", status: async () => status, link: { lost: null, async uninstall() { asked += "uninstall "; return { message: "removed", uninstalled: { left: 0 } }; }, async setBoot() { asked += "boot"; return { message: "off" }; } } } as unknown as LinkGoggles;
  const o = { log: () => {}, service: async () => { throw new Error("opened the service channel"); } };
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902"));
  await g3.uninstall(g, false, o);
  await g3.setBootMode(g, "off", o);
  assert.equal(asked, "uninstall boot");
});
