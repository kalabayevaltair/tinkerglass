import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bundle, BundleMod } from "../src/bundle.ts";
import { detectPlatform, device, firmwareFromBuild, firmwareFromIncremental, firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import type { LinkGoggles } from "../src/goggles.ts";
import { frame, parseHandshake } from "../src/duml.ts";
import { backendOf } from "../src/backend.ts";
import { supportsPlatform, validateManifest } from "../src/mod/manifest.ts";
import { defaultSelection, resolveSelection } from "../src/plan.ts";
import { connected, detectDevicePlatform, installsEnforcing, stayedEnforcing } from "../src/selinux.ts";

function mockDevice(props: Record<string, string>, opts: { enforcing?: boolean; switchable?: boolean } = {}): Device & { commands: string[]; mode: "Enforcing" | "Permissive" } {
  const dev: Device & { commands: string[]; mode: "Enforcing" | "Permissive" } = {
    label: "mock",
    commands: [],
    mode: opts.enforcing === false ? "Permissive" : "Enforcing",
    async sh(cmd: string): Promise<ShellResult> {
      dev.commands.push(cmd);
      const gp = /^getprop\s+(\S+)$/.exec(cmd.trim());
      if (gp) return { out: `${props[gp[1]] ?? ""}\n`, code: 0 };
      if (/^getenforce/.test(cmd)) return { out: `${dev.mode}\n`, code: 0 };
      if (/busybox devmem/.test(cmd)) {
        if (opts.switchable) dev.mode = "Permissive";
        return { out: "", code: 0 };
      }
      return { out: "", code: 0 };
    },
    async push() { throw new Error("unexpected push"); },
    async pull() { throw new Error("unexpected pull"); },
  };
  return dev;
}

const schema3Mod = (id: string, platforms: Record<string, string>, extra: Record<string, unknown> = {}): BundleMod => ({
  manifest: validateManifest({
    schema: 3, sdk: "^1.0.0", id, name: id, version: "1.0.0",
    platforms, summary: "test", build: { preload: { src: ["main.c"] } }, ...extra,
  }),
  files: [],
});

const makeBundle = (mods: BundleMod[]): Bundle => ({
  meta: { schema: 1, name: "tinkerglass", version: "0.3.0", sdk: "1.0.0", runtime: { files: [] }, mods },
  files: new Map(),
  source: "local",
});

test("platform detection from DUML handshake and Android product props", async () => {
  assert.equal(detectPlatform("zv300"), "zv300");
  assert.equal(detectPlatform("e3t_zv300"), "zv300");
  assert.equal(detectPlatform("E3T_ZV902\n"), "zv902");
  assert.equal(detectPlatform("zv3000"), null);
  assert.equal(detectPlatform("", null, undefined), null);
  assert.equal(detectPlatform("zv300", "e3t_zv902"), "zv300", "first candidate (handshake) wins");
  assert.equal(detectPlatform("wm170", "e3t_zv300"), "zv300", "unrecognized handshake falls through to prop");

  // N3 DUML 00/4F identity XML shape
  const xml = '<?xml version="1.0"?><dji><device id="zv300"><firmware formal="01.00.0900"/></device></dji>';
  const hdr = [0x1b, 0x2a, 0x10, 0x27, 0x80, 0x00, 0x4f];
  const hs = parseHandshake(frame([...hdr, ...new TextEncoder().encode(xml)]));
  assert.equal(hs.ok, true);
  assert.equal(hs.device, "zv300");
  assert.equal(hs.firmware, "01.00.0900");
  assert.equal(detectPlatform(hs.device), "zv300");

  // ro.product.device match (does not need ro.product.name)
  const n3ByDevice = mockDevice({ "ro.product.device": "e3t_zv300" });
  assert.equal(await detectDevicePlatform(n3ByDevice), "zv300");
  assert.deepEqual(n3ByDevice.commands, ["getprop ro.product.device"]);

  // fallback to ro.product.name when ro.product.device is empty
  const n3ByName = mockDevice({ "ro.product.device": "", "ro.product.name": "e3t_zv300" });
  assert.equal(await detectDevicePlatform(n3ByName), "zv300");
  assert.deepEqual(n3ByName.commands, ["getprop ro.product.device", "getprop ro.product.name"]);

  // the goggles' own word before the hint: another pair may have given it
  const g3 = mockDevice({ "ro.product.device": "e3t_zv902" });
  assert.equal(await detectDevicePlatform(g3, "zv300"), "zv902");

  // unknown props fall back to default platform (zv902)
  const unknown = mockDevice({ "ro.product.device": "generic", "ro.product.name": "generic" });
  assert.equal(await detectDevicePlatform(unknown), device.platform);
  assert.equal(await detectDevicePlatform(unknown, "zv300"), "zv300");
});

test("firmware 01.00.0900 resolves to distinct entries on zv300 vs zv902", () => {
  const g3 = firmwareInfo("01.00.0900", "zv902");
  const n3 = firmwareInfo("01.00.0900", "zv300");

  assert.equal(g3.platform, "zv902");
  assert.equal(g3.status, "untested");
  assert.equal(g3.latest, "01.00.1600");
  assert.equal(g3.adbCmdId, 100);
  assert.deepEqual(g3.selinuxState, ["0x17b6648", "0x17e6888"]);
  assert.equal(g3.bootStart, false);
  assert.match(g3.bootStartNote ?? "", /01\.00\.1600/);

  assert.equal(n3.platform, "zv300");
  assert.equal(n3.status, "supported");
  assert.equal(n3.latest, "01.00.0900");
  assert.equal(n3.adbCmdId, null);
  assert.deepEqual(n3.scanCmdIds, []);
  assert.deepEqual(n3.selinuxState, []);
  assert.equal(n3.bootStart, true);
  assert.match(n3.bootStartNote ?? "", /tg_boot\.rc/);

  assert.equal(firmwareFromBuild("10.00.67.17", "zv902"), "01.00.1600");
  assert.equal(firmwareFromBuild("10.00.67.17", "zv300"), null);
  assert.equal(firmwareFromIncremental("29024", "zv300"), "01.00.0900");
  assert.equal(firmwareFromIncremental("29024", "zv902"), null);
});

test("a connection only records the firmware: the N3 installs under enforcing, the Goggles 3 do not", async () => {
  const n3 = mockDevice({ "ro.product.device": "e3t_zv300", "ro.dji.build.version": "", "ro.build.version.incremental": "29024" });
  await connected(n3);
  assert.deepEqual([n3.firmware?.platform, n3.firmware?.version, n3.firmware?.status, n3.firmware?.bootStart], ["zv300", "01.00.0900", "supported", true]);
  assert.equal(installsEnforcing(n3.firmware), true);
  const g3 = mockDevice({ "ro.product.device": "e3t_zv902", "ro.dji.build.version": "10.00.67.17" });
  await connected(g3);
  assert.deepEqual([g3.firmware?.platform, g3.firmware?.version], ["zv902", "01.00.1600"]);
  assert.equal(installsEnforcing(g3.firmware), false);
  for (const dev of [n3, g3]) assert.deepEqual([dev.mode, dev.commands.filter((c) => !c.startsWith("getprop "))], ["Enforcing", []], "the switch is the server's");
});

test("schema-3 mods without a zv300 key are not offered or installable on N3", async () => {
  const g3Only = schema3Mod("g3only", { zv902: "1.0.1600" }, { default: true });
  const both = schema3Mod("both", { zv902: "1.0.1600", zv300: "1.0.900" }, { default: true });
  const b = makeBundle([g3Only, both]);

  assert.equal(supportsPlatform(g3Only.manifest, "zv902"), true);
  assert.equal(supportsPlatform(g3Only.manifest, "zv300"), false);
  assert.equal(supportsPlatform(both.manifest, "zv300"), true);

  assert.deepEqual(defaultSelection(b, "zv300"), ["both"]);
  assert.deepEqual(defaultSelection(b, "zv902"), ["g3only", "both"]);

  assert.throws(() => resolveSelection(b, ["g3only"], "01.00.0900", "zv300"), /not compatible with zv300/);
  assert.throws(() => resolveSelection(b, ["g3only"], null, "zv300"), /not compatible with zv300/);
  assert.deepEqual(resolveSelection(b, ["both"], "01.00.0900", "zv300").warnings, []);

  let ops = 0;
  const unused = new Proxy({}, { get: () => { ops++; throw new Error("unexpected"); } }) as LinkGoggles;
  await assert.rejects(
    backendOf(firmwareInfo("01.00.0900", "zv300")).install(unused, b, { mods: ["g3only"], bootStart: false }, {
      firmware: firmwareInfo("01.00.0900", "zv300"), target: "ram", log: () => {},
    }),
    /not compatible with zv300/,
  );
  assert.equal(ops, 0);
});

test("Goggles 3 (zv902) defaults are unchanged", () => {
  const fw = firmwareInfo("01.00.1600");
  assert.deepEqual([fw.platform, fw.status, fw.latest, fw.adbCmdId, fw.bootStart], ["zv902", "supported", "01.00.1600", 100, true]);
  assert.deepEqual([fw.selinuxState, fw.selinuxEnforceOffset], [["0x17b6648", "0x17e6888"], 1]);
  assert.match(stayedEnforcing(fw), /^SELinux stays enforcing: firmware 01\.00\.1600 has no known selinux_state address, .* Restart the goggles and connect again\.$/);
});
