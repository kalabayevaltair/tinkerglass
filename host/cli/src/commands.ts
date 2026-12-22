// Device commands of `tg`. Each prints a short human answer, or with --json
// one JSON object; exit code 0 means success.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { readBundle, requireBundleFor, sha256Hex, type Bundle } from "../../core/src/bundle.ts";
import { detectPlatform, device, devPath, firmwareFromBuild, firmwareInfo, INTERACTIVE_SHELL, targetPlatform, type FirmwareInfo } from "../../core/src/contract.ts";
import { shq, sleep, type Device } from "../../core/src/device.ts";
import { fromLink, isHealthy, suspect, type TgdStatus } from "../../core/src/tgd.ts";
import { connectAdb, serverOf, type Server } from "../../core/src/adblink.ts";
import { LinkGoggles, LogJoin } from "../../core/src/goggles.ts";
import { Code, Role, Topic, UsbAction } from "../../core/src/link.ts";
import { bootStartText } from "../../core/src/bootstart.ts";
import { launchApp } from "../../core/src/apps.ts";
import { backendOf, requirePart, type ServiceChannel } from "../../core/src/backend.ts";
import { installsEnforcing } from "../../core/src/selinux.ts";
import { BOOT_MODES, enterUsbMode, maybeEnterUsbMode, type BootMode, type Reconnect, type SessionOpts } from "../../core/src/install.ts";
import { isKey, KEYS, pressKeys, type KeyName } from "../../core/src/input.ts";
import type { ModReleaseIdentity } from "../../core/src/mod/identity.ts";
import { readInstalledLocalMod, readInstalledMods } from "../../core/src/mod/installed.ts";
import { planLocalMods, planMarketplace, planMarketplaceUpdates } from "../../core/src/mod/plan.ts";
import { readLocalModRelease } from "../../core/src/mod/compose.ts";
import { modSource, type ModSource } from "../../core/src/mod/source.ts";
import { hiddenSettings, type Manifest } from "../../core/src/mod/manifest.ts";
import { defaultSelection, fitsRamInstall } from "../../core/src/plan.ts";
import { encodePng } from "../../core/src/png.ts";
import { collectReport } from "../../core/src/report.ts";
import { panelShot, screenshot, type Shot } from "../../core/src/screen.ts";
import { sessionView } from "../../core/src/session.ts";
import { adbAvailable, connectDevice, type AdbDevice } from "./adb.ts";
import { build, buildVersion, discoverMods, findNdk, localBuildModDirs, ndkMissing, trackedBuildModDirs } from "./build.ts";
import { Argument, Command, Option } from "commander";
import { act, bundleOptions, oneOf, type BundleOpts, csv, dev, deviceOptions, type DeviceOpts, ghRepo, INSTALLED, int, mod, type Out, program, ROOT, type Run, serialOption } from "./registry.ts";
import { embeddedBundle } from "./packaged.ts";
import { containerRuntime, nativeComplete, noRuntimeReason } from "./devtest.ts";
import { ciBundle } from "./ci.ts";
import { treeServer } from "./treeserver.ts";
import { screencast } from "./screencast.ts";
import { serveNetwork, stopServing } from "./serve.ts";
import { installedNetwork, networkChanges, networkJson, networkOptions, networkText, type NetworkFlags } from "./network.ts";
import { toConfig } from "../../../mods/network/web/settings.ts";
import { explainUnopenable, windowsDrivers } from "./winusb.ts";
import { modReader, modSelection, modSourceOptions, modVariantOptions, type ModSourceOpts, type ModVariantOpts } from "./mod-reader.ts";
import { changeConfig, ConfigRefused, networkProblems } from "./config-cmd.ts";
import { connectCliUsb, openCliGoggles } from "./usblink.ts";
import { pickGoggles } from "./usbpick.ts";
import { statusText, terminalStyle } from "./status.ts";
import { DUML_PORTS } from "../../core/src/duml.ts";

/** What a command that talks to the goggles takes, besides `--json`. */
type DevRun<O = object> = Run<O & DeviceOpts>;

/** A picture for snap / --snap: what the panel shows (video + UI: the display's planes blended
 *  here), or with --ui the UI canvas alone (needs a session; --alpha keeps its transparency). */
function snapShot(dev: Device, o: SnapOpts, scale: number): Promise<Shot> {
  const s = o.scale ?? scale;
  return o.ui ? screenshot(dev, { scale: s, opaque: !o.alpha }) : panelShot(dev, { scale: s });
}
interface SnapOpts { scale?: number; ui?: boolean; alpha?: boolean }
/** Options of a command that takes a picture. */
const snapOptions = (c: Command): Command => c
  .addOption(new Option("--scale <n>", "picture size divisor").argParser(oneOf(device.limits.screencap_scales)))
  .option("--ui", "the UI canvas alone (needs a session) instead of what the panel shows")
  .option("--alpha", "with --ui: keep the canvas's transparency");
/** Progress lines, each with the seconds since the command started (where the time goes). */
const T0 = Date.now();
const progress = (r: { json: boolean; out: Out }) =>
  (r.json ? () => {} : (s: string) => r.out(`  ${((Date.now() - T0) / 1000).toFixed(1).padStart(5)}s ${s}`));

/** Read once when the connection opened (connectDevice). */
const deviceFirmware = (dev: Device): FirmwareInfo => (dev as AdbDevice).firmware;

async function loadBundle(r: DevRun<BundleOpts & { experimental?: boolean }>, platform: string, includeLocalMods: boolean, namedLocalMods: boolean): Promise<Bundle> {
  const { out, opts } = r;
  if (opts.bundle) return readBundle(new Uint8Array(readFileSync(opts.bundle)), "local");
  // nothing to build from: the bundle this package carries (local mods and `dev push` still need a checkout)
  if (INSTALLED && !includeLocalMods && !namedLocalMods) return embeddedBundle(ROOT, platform);
  // every built file only with --verbose; otherwise what changed in the tree and a summary
  const built = await build(ROOT, {
    platform,
    coreOnly: !includeLocalMods,
    experimental: !!opts.experimental || namedLocalMods,
    log: r.json ? undefined : (s) => { if (opts.verbose || s.startsWith("updated ")) out(s); },
  });
  for (const w of built.warnings) out(`warning: ${w}`);
  progress(r)(`built ${built.version}: ${built.mods.join(", ")} (${built.files.length} files, ${Math.round(built.bytes / 1024)} KB)`);
  return readBundle(new Uint8Array(readFileSync(join(ROOT, built.zip))), "local");
}

/** The server of --bundle= (or --pr=), else the bundle an installed package carries, else this tree's
 *  (treeserver.ts), built for these goggles; found once per command. */
const serverFor = new Map<string, Promise<{ server: Server; version: string }>>();
function hostServer(opts: BundleOpts, platform: string) {
  const file = opts.bundle;
  let s = serverFor.get(platform);
  if (!s) {
    s = file
      ? readBundle(new Uint8Array(readFileSync(file)), "local").then((b) => { requireBundleFor(b, platform); return { server: serverOf(b), version: b.meta.version }; })
      : INSTALLED ? embeddedBundle(ROOT, platform).then((b) => ({ server: serverOf(b), version: b.meta.version }))
      : treeServer(ROOT, (line) => process.stderr.write(`${line}\n`), platform);
    serverFor.set(platform, s);
  }
  return s;
}

/** The goggles through the control protocol over ADB: the host's own server, run from the goggles'
 *  temp folder (on the Goggles 3 it makes SELinux permissive first, and refuses where that does not take). */
async function adbGoggles(opts: BundleOpts, dev: AdbDevice): Promise<LinkGoggles> {
  const { server, version } = await hostServer(opts, deviceFirmware(dev).platform);
  return new LinkGoggles(await connectAdb(dev, server, Role.CLI, `tg ${version}`), "adb");
}

/** The firmware a status' build identity is of. */
const buildFirmware = (build: string): FirmwareInfo => {
  const platform = detectPlatform(build) ?? targetPlatform();
  return firmwareInfo(firmwareFromBuild(build, platform), platform);
};

/** Opens the goggles' dji_services channel over USB, for the backend that works through it. */
const serviceChannel = (r: DevRun, fw: FirmwareInfo) => async (): Promise<ServiceChannel> => {
  if (!fw.blackbox) throw new Error(`${fw.platform} has no dji_services channel`);
  let usbMod: UsbModule;
  try { usbMod = (await import("usb")) as unknown as UsbModule; }
  catch { throw new Error("the 'usb' package is not installed (pnpm install; it needs libusb on Linux)"); }
  const { openBlackboxLink } = await import("../../core/src/usb.ts");
  const { makeBlackboxServiceRunner } = await import("../../core/src/blackbox.ts");
  const usb = new usbMod.WebUSB({ allowAllDevices: true });
  const d = pickGoggles(await usb.getDevices(), r.opts.serial);
  if (!d) throw new Error("the dji_services channel needs the goggles on USB");
  const h = await openBlackboxLink(usb, { pick: async () => d, log: progress(r) });
  return { run: makeBlackboxServiceRunner(fw.blackbox, h.link), close: h.close };
};

/** Every device command: a USB link interface first (the lowest free one), falling back to ADB
 *  with the host's own server (same rule as the web app). `--adb`, `--serial=S` or
 *  $ANDROID_SERIAL forces ADB (USB picks the first goggles it finds, not the named ones). */
async function linked(o: DeviceOpts & BundleOpts, opts?: { forceAdb?: boolean }): Promise<{
  g: LinkGoggles;
  reconnect: Reconnect;
  firmware: (s: TgdStatus | null) => FirmwareInfo;
  dev: () => AdbDevice | null;
}> {
  const forceAdb = !!opts?.forceAdb || !!o.adb || o.serial !== undefined;
  let lastDev: AdbDevice | null = null;
  const { g, reconnect } = await openCliGoggles({
    forceAdb,
    tryUsb: async () => {
      // the client name as over ADB, where it is the server's build: this tree's
      const link = await connectCliUsb(`tg ${buildVersion(ROOT)}`);
      return link ? new LinkGoggles(link, "usb") : null;
    },
    connectAdb: async () => {
      const dev = await connectDevice(o.serial);
      lastDev = dev;
      return adbGoggles(o, dev);
    },
  });
  const fw = (s: TgdStatus | null): FirmwareInfo =>
    lastDev ? deviceFirmware(lastDev) : buildFirmware(s?.build?.current ?? "");
  return { g, reconnect, firmware: fw, dev: () => lastDev };
}

/** Run with the goggles linked; the link closes afterwards (also the one a reconnect made). */
export async function withGoggles<T>(
  r: Run<DeviceOpts & BundleOpts>,
  run: (l: { g: LinkGoggles; dev: Device; firmware: (s: TgdStatus | null) => FirmwareInfo; o: (out: Out) => SessionOpts & { log: (s: string) => void } }) => Promise<T>,
  opts?: { forceAdb?: boolean },
): Promise<T> {
  const { g, reconnect, firmware: fw } = await linked(r.opts, opts);
  let live = g;
  const track: Reconnect = async (o) => (live = await reconnect(o));
  const dev = g.device(track);
  const o = (out: Out) => ({
    log: progress({ json: r.json, out }), reconnect: track,
    reconnected: (n: LinkGoggles) => { live = n; },
    detail: r.opts.verbose ? (line: string, writing: boolean) => progress({ json: r.json, out })(`  ${writing ? "[writing] " : ""}${line}`) : undefined,
  });
  try { return await run({ g, dev, firmware: fw, o }); } finally { await live.link.close().catch(() => {}); if (live !== g) await g.link.close().catch(() => {}); }
}

/** A command that reads through the control protocol: with --pr=<n>, that pull request's server. */
function reading<O extends DeviceOpts & BundleOpts>(run: (r: Run<O>) => Promise<number>): (r: Run<O>) => Promise<number> {
  return (r) => r.opts.pr !== undefined ? withPrBundle(r, () => run(r)) : run(r);
}

/** The options of a command that reads through the control protocol: the goggles, and a bundle or pull request instead of this tree. */
const readingOptions = (c: Command): Command => bundleOptions(deviceOptions(c));

/** tgd's check does not require frames (with the screens off the UI may draw nothing), but a
 *  healthy session that drew none is worth a word: a leftover app may hold the display. */
async function framesNote(g: LinkGoggles, out: Out): Promise<void> {
  const r = sessionView(await g.status().catch(() => null)).report;
  if (r && r.frames === 0)
    out(`warning: the UI drew no frames in its first ${r.t} s (screens off? something else holding the display? tg logs --all)`);
}

const png = (w: number, h: number, rgba: Uint8Array) => Buffer.from(encodePng(w, h, rgba));

readingOptions(program.command("status").description("what is installed and running on the goggles"))
  .action(act<DeviceOpts & BundleOpts>(reading(async (r) => withGoggles(r, async ({ g, firmware: fw }) => {
    const s = await g.status();
    r.out(statusText(s, fw(s), terminalStyle()), { ok: true, installed: !!s, status: s, suspect: suspect(s) });
    return 0;
  }, { forceAdb: !!(r.opts.pr || r.opts.bundle) }))));

deviceOptions(mod.command("installed").description("show installed mod release identities, legacy and incompatible mods"))
  .action(act<DeviceOpts>(async (r) => {
    const { out } = r;
    return withGoggles(r, async ({ g }) => {
      const snapshot = await readInstalledMods(g);
      const lines = snapshot?.mods.map((mod) => mod.release
        ? `${mod.id} ${mod.version} ${mod.release.identity.source} ${mod.release.identity.tag} sha256:${mod.release.identity.sha256}`
        : mod.local ? `${mod.id} ${mod.version} local ZIP sha256:${mod.local.sha256}`
        : mod.incompatible ? `${mod.id} ${mod.version} incompatible: built for another tinkerglass version (${mod.incompatible.reason})${mod.incompatible.source ? `; update it from ${mod.incompatible.source}` : ""}`
        : `${mod.id} ${mod.version} (legacy: no release source)`) ?? [];
      out(snapshot ? lines.join("\n") || "no mods installed" : "tinkerglass is not installed", {
        ok: true, snapshot,
      });
      return 0;
    });
  }));

interface MarketOpts extends DeviceOpts, ModSourceOpts, ModVariantOpts {
  bundle: string; remove: string[]; updates?: boolean; temporary?: boolean; confirm?: string; yes?: boolean;
}

/** The options of `mod plan` and `mod apply`; `--confirm`/`--yes` only apply to the latter. */
function marketplaceOptions(c: Command, apply: boolean): Command {
  deviceOptions(c);
  modSourceOptions(c);
  modVariantOptions(c);
  c.argument("[sources...]", "repository URLs or mod ZIP files")
    .requiredOption("--bundle <zip>", "the core-only platform zip")
    .option("--remove <ids>", "mod IDs to remove (comma-separated)", csv, [])
    .option("--updates", "update the installed marketplace mods instead of naming sources")
    .option("--temporary", "a temporary RAM install");
  if (apply) {
    c.addOption(new Option("--confirm <hash>", "install exactly the plan mod plan showed").conflicts("yes"))
      .option("--yes", "do not ask");
  }
  return c;
}

async function marketplaceCmd(r: Run<MarketOpts>, apply: boolean): Promise<number> {
    const { opts, args, out } = r;
    const temporary = !!opts.temporary;
    const confirmation = opts.confirm;
    if (apply && confirmation !== undefined && !/^[0-9a-f]{64}$/.test(confirmation))
      throw new Error("--confirm needs the full confirmation from mod plan");
    const file = opts.bundle;
    if (opts.updates && args.length) throw new Error("--updates cannot be combined with repository URLs or mod ZIPs");
    const variant = modSelection(opts);
    if (variant && (opts.updates || args.length !== 1 || !/^https?:\/\//i.test(args[0]) || !opts.modProxy))
      throw new Error("an exact mod variant requires one repository URL and --mod-proxy, without --updates");
    const remove = opts.remove;
    if (remove.some((id) => !/^[a-z][a-z0-9_]{1,31}$/.test(id))) throw new Error("--remove needs comma-separated mod IDs");
    const read = modReader(opts);
    const sources = args.filter((arg) => /^https?:\/\//i.test(arg))
      .map((arg) => variant ? { source: modSource(arg), ...variant } : modSource(arg));
    const local: Awaited<ReturnType<typeof readLocalModRelease>>[] = [];
    for (const path of args.filter((arg) => !/^https?:\/\//i.test(arg))) {
      let stat: ReturnType<typeof statSync>;
      try { stat = statSync(path); }
      catch { throw new Error(`${path} is neither an https:// repository URL nor a mod ZIP file`); }
      if (!stat.isFile() || stat.size > device.limits.ram_bytes) throw new Error(`invalid or oversized mod ZIP: ${path}`);
      const archive = new Uint8Array(readFileSync(path));
      if (archive.length > device.limits.ram_bytes) throw new Error(`oversized mod ZIP: ${path}`);
      local.push(await readLocalModRelease(archive));
    }
    const platform = await readBundle(new Uint8Array(readFileSync(file)), "local");
    return withGoggles(r, async ({ g, firmware: fwOf, o }) => {
    const cur = await g.status();
    const firmware = fwOf(cur);
    const snapshot = await readInstalledMods(g);
    if (snapshot?.ram && !temporary) throw new Error("end the temporary install before previewing a persistent marketplace install");
    const readExact = (source: ModSource, identity: ModReleaseIdentity) =>
      read(source, identity.tag, { sha256: identity.sha256 });
    const readLatest = (source: ModSource, selection?: { id: string; tag?: string; sha256?: string; installed?: { tag: string; sha256: string } }) =>
      read(source, selection?.tag, { ...selection, compatibility: { platform: firmware.platform, firmware: firmware.version, sdk: platform.meta.sdk } });
    const readLocal = (mod: NonNullable<typeof snapshot>["mods"][number]) => {
      if (!snapshot) throw new Error("installed snapshot unavailable");
      return readInstalledLocalMod(snapshot, mod, (path, limit) => g.link.readWhole(path, limit + 1));
    };
    const prepared = opts.updates
      ? await planMarketplaceUpdates(platform, snapshot, remove, firmware.version, readExact, readLatest, readLocal, firmware.platform)
      : await planMarketplace(platform, snapshot, sources, remove, firmware.version, readExact, readLatest, local, readLocal, firmware.platform);
    if (temporary && !fitsRamInstall(prepared.plan)) throw new Error("install exceeds RAM size limit");
    if (JSON.stringify(snapshot) !== JSON.stringify(await readInstalledMods(g)))
      throw new Error("installed set changed while preparing the preview");
    const bootStart = !!(await g.status())?.armed;
    const confirm = await sha256Hex(new TextEncoder().encode(JSON.stringify({
      snapshot, index: prepared.plan.index, changes: prepared.changes, firmware: firmware.version, bootStart, temporary,
    })));
    const lines = prepared.changes.map((change) => {
      const describe = (item: typeof change.from | typeof change.to) => item
        ? `${item.version} ${item.identity ? `${item.identity.source} ${item.identity.tag} sha256:${item.identity.sha256}` : "localSha256" in item && item.localSha256 ? `local ZIP sha256:${item.localSha256}` : "(local or legacy)"}`
        : "none";
      return `${change.action} ${change.id}: ${describe(change.from)} -> ${describe(change.to)}`;
    });
    lines.unshift(`${apply ? "plan" : "preview only"}: ${temporary ? "temporary install" : "tinkerglass"} ${platform.meta.version}, ${prepared.plan.dir}${apply ? "" : "; no device changes"}`);
    lines.push(`boot start: ${temporary ? "off for temporary install" : bootStart ? "keep armed" : "off"}`);
    for (const change of prepared.changes)
      if (change.to) {
        if (change.to.capabilities.length) lines.push(`${change.id} declared behavior: ${change.to.capabilities.join("; ")}`);
        if (change.to.panel) lines.push(`${change.id} includes a web panel`);
      }
    lines.push(...prepared.plan.warnings.map((warning) => `warning: ${warning}`));
    lines.push("mods run with device privileges; verify each repository or ZIP before installation");
    if (!apply) lines.push(`to install this exact plan, run mod apply with the same arguments (it asks first), or add --confirm=${confirm}`);
    if (apply) {
      if (confirmation !== undefined) {
        if (confirmation !== confirm) throw new Error("confirmation does not match the current plan; run mod plan again");
      } else if (!opts.yes) {
        if (r.json || !process.stdin.isTTY)
          throw new Error("mod apply needs --confirm=<hash> from mod plan or --yes when it cannot ask");
        out(lines.join("\n"));
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const answer = await rl.question("apply this plan? [y/N] ").finally(() => rl.close());
        if (!/^y(es)?$/i.test(answer.trim())) {
          out("not installed; the goggles are unchanged", { ok: false, aborted: true });
          return 1;
        }
      } else if (!r.json) out(lines.join("\n"));
      if (JSON.stringify(snapshot) !== JSON.stringify(await readInstalledMods(g)))
        throw new Error("installed set changed before installation");
      let live = g;
      const base = o(out);
      const result = await backendOf(firmware).install(g, prepared.bundle, {
        mods: prepared.plan.mods.filter((mod) => !mod.manifest.id.startsWith("core.")).map((mod) => mod.manifest.id),
        bootStart: bootStart && !temporary,
      }, {
        ...base, firmware, service: serviceChannel(r, firmware), target: temporary ? "ram" : "vendor", client: `tg marketplace ${platform.meta.version}`,
        preflight: async () => {
          if (JSON.stringify(snapshot) !== JSON.stringify(await readInstalledMods(live)))
            throw new Error("installed set changed before installation");
          if (!!(await live.status())?.armed !== bootStart)
            throw new Error("boot start changed before installation");
        },
        usbSwitch: !temporary,
        reconnected: (n) => { live = n; base.reconnected?.(n); },
      });
      out(result.ok ? `${result.plan.dir} installed and healthy` : `failed: ${result.error}${result.rolledBack ? " (rolled back)" : ""}`, {
        ok: result.ok, dir: result.plan.dir, rolledBack: result.rolledBack, error: result.error, suspect: result.suspect,
      });
      return result.ok ? 0 : 1;
    }
    out(lines.join("\n"), {
      ok: true, preview: true, platform: platform.meta.version, dir: prepared.plan.dir,
      changes: prepared.changes, warnings: prepared.plan.warnings, bootStart: bootStart && !temporary, temporary, confirm,
    });
    return 0;
    });
}

marketplaceOptions(mod.command("plan").description("preview a complete marketplace mod set without installing it"), false)
  .action(act<MarketOpts>((r) => marketplaceCmd(r, false)));

marketplaceOptions(mod.command("apply").description("install a marketplace mod set: shows the plan and asks first (--yes: no question; --confirm=<hash>: install exactly the plan mod plan showed)"), true)
  .action(act<MarketOpts>((r) => marketplaceCmd(r, true)));

/** --since: "90s", "5m", "2h", "session" (the running session's UI start) or a date → epoch ms */
async function sinceMs(g: LinkGoggles, v: string | undefined, now: number): Promise<number | null> {
  if (!v) return null;
  const m = /^(\d+)(s|m|h)$/.exec(v);
  if (m) return now - Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5 }[m[2] as "s" | "m" | "h"];
  if (v === "session") {
    // a session is one tgd process: the first line of the tgd that logged the last start/boot
    const log = (await g.log(2000)).split("\n");
    const pid = log.findLast((l) => / tgd\[\d+\] (start|boot): /.test(l))?.match(/ tgd\[(\d+)\]/)?.[1];
    const first = pid ? log.find((l) => l.includes(` tgd[${pid}] `)) : undefined;
    const t = first ? Date.parse(first.slice(0, 24)) : NaN;
    if (Number.isNaN(t)) throw new Error("--since=session: no session start in the log");
    return t;
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`--since=${v}: use 90s, 5m, 2h, session or a date`);
  return t;
}

/** One timeline: tinkerglass's log (wall time), the bridge's log (ms since boot) and the kernel
 *  log (s since boot), all in wall time, sorted. */
async function timeline(dev: Device, g: LinkGoggles, lines: number): Promise<{ t: number; line: string }[]> {
  const [first, up] = (await dev.sh("date +%s%3N; cat /proc/uptime 2>/dev/null")).out.trim().split("\n");
  const now = Number(first), boot = now - parseFloat(up) * 1000;
  // a line whose number is no time (or out of Date's range) must not end the whole command
  const iso = (t: number) => { const d = new Date(t); return Number.isNaN(d.getTime()) ? "????-??-??T??:??:??.???Z" : d.toISOString(); };
  const out: { t: number; line: string }[] = [];
  const note = (what: string) => { const t = Number.isFinite(now) ? now : Date.now(); out.push({ t, line: `${iso(t)} (tg) ${what}` }); };
  for (const l of (await g.log(lines)).split("\n")) {
    const t = Date.parse(l.slice(0, 24));
    if (l && !Number.isNaN(t)) out.push({ t, line: l });
  }
  // without a clock or an uptime the bridge and kernel lines can't be placed: leave them out
  if (!Number.isFinite(boot)) {
    note("bridge and kernel lines left out: the goggles' uptime is not readable");
    return out.sort((x, y) => x.t - y.t);
  }
  for (const [mod, tag] of [["pcdisplay", "bridge"], ["screencast", "screencast"]]) {
    const bridge = await dev.sh(`tail -n ${lines} ${shq(devPath("run", `${mod}/bridge.log`))} 2>/dev/null`);
    for (const l of bridge.out.split("\n")) {
      const m = /^(\d+) (.*)$/.exec(l);
      if (m) { const t = boot + Number(m[1]); out.push({ t, line: `${iso(t)} B ${tag} ${m[2]}` }); }
    }
  }
  // periodic chatter of the radio, the DSPs, the clock and /blackbox, at every few seconds
  const noise = "WCN BASE: info: (tx|rx):|\\[DSPF\\]: dsp:[0-9] monitor thread|\\(sys_time_record\\)|\\(spc_manager\\) INFO, path";
  // dmesg's own error (e.g. "klogctl: Permission denied") says the kernel log is unreadable,
  // unlike a readable log without matching lines
  const k = (await dev.sh(`dmesg 2>&1 | grep -Ev '${noise}' | tail -n ${lines}`)).out;
  for (const l of k.split("\n")) {
    const m = /^\[\s*(\d+\.\d+)\]\s*(.*)$/.exec(l);
    if (m) { const t = boot + parseFloat(m[1]) * 1000; out.push({ t, line: `${iso(t)} K ${m[2]}` }); }
    else if (l.startsWith("dmesg:")) note(`kernel log: ${l.slice(6).trim()}`);
  }
  return out.sort((x, y) => x.t - y.t);
}

readingOptions(program.command("logs").description("the goggles' tinkerglass log; --all: one timeline with the PC Display and Screen Cast bridge (B) and kernel (K) logs, in wall time"))
  .option("-f, --follow", "keep showing new lines")
  .option("--mod <id>", "one module")
  .option("--lines <n>", "how many lines of each log", int(1), 300)
  .option("--since <when>", "90s, 5m, 2h, session or a date")
  .option("--grep <regex>", "only lines matching (case-insensitive)")
  .option("--all", "one timeline of the log, the bridges' logs and the kernel's")
  .option("--bridge", "the PC Display bridge log alone")
  .option("--report [file]", "write every log, whole, as the app's report")
  .action(act<DeviceOpts & BundleOpts & { follow?: boolean; mod?: string; lines: number; since?: string; grep?: string; all?: boolean; bridge?: boolean; report?: string | true }>(reading(async (c) => {
    const { opts, out } = c;
    const { g, reconnect, firmware: fw } = await linked(opts, { forceAdb: !!(opts.pr || opts.bundle) });
    try {
    if (opts.report) {
      const file = opts.report === true ? `tinkerglass-report-${Date.now()}.json` : opts.report;
      const s = await g.status().catch(() => null);
      const r = await collectReport(g, { client: "tg", platform: `${process.platform} ${process.arch}, node ${process.version}`, firmware: fw(s).version, status: s });
      writeFileSync(file, JSON.stringify(r, null, 2) + "\n");
      out(`${file}: ${Object.keys(r.logs).join(", ")}`, { ok: true, file });
      return 0;
    }
    const { mod, lines } = opts;
    if (opts.bridge) {
      const t = await g.tail(devPath("run", "pcdisplay/bridge.log"), lines);
      out(t, { ok: true, log: t });
      return 0;
    }
    const grep = opts.grep ? new RegExp(opts.grep, "i") : null;
      const since = await sinceMs(g, opts.since, Date.now());
      const keep = (l: string) => !!l && (!mod || l.includes(` ${mod}[`)) && (!grep || grep.test(l)) &&
        (since === null || Date.parse(l.slice(0, 24)) >= since);
      if (opts.all) {
        const all = (await timeline(g.device(reconnect), g, lines)).map((x) => x.line).filter(keep);
        out(all.join("\n"), { ok: true, lines: all });
        return 0;
      }
      const filter = (t: string) => t.split("\n").filter(keep);
      const follow = !!opts.follow;
      // the subscription first: no line between the history and the new ones is lost
      const fresh: string[] = [];
      let wake = () => {};
      g.link.onEvent((e) => {
        if (e.$case === "log") { fresh.push(...filter(e.value.text)); wake(); }
        if (e.$case === "closing") wake();
      });
      if (follow) await g.link.subscribe([Topic.LOG]);
      const seen = filter(await g.log(lines));
      out(seen.join("\n"), { ok: true, lines: seen });
      if (!follow) return 0;
      const join = new LogJoin(seen);
      for (;;) {
        while (fresh.length) for (const l of join.push(fresh.shift()!)) out(l, { line: l });
        if (g.link.lost) throw new Error(`the log subscription ended: ${g.link.lost.message}`);
        await new Promise<void>((r) => { wake = r; });
      }
    } finally { await g.link.close(); }
  })));

/** The USB mode for a command that starts or keeps a session (the same code the web app runs):
 * a session on goggles in DJI's USB mode switches them first. */
async function usbIfWanted(g: LinkGoggles, o: SessionOpts): Promise<LinkGoggles> {
  return maybeEnterUsbMode(g, o);
}

interface InstallOpts extends DeviceOpts, BundleOpts, ModSourceOpts {
  mods?: string[]; bootStart?: boolean; experimental?: boolean; preview?: boolean; confirm?: string; undo?: boolean;
}

async function installCmd(r: Run<InstallOpts>, target: "vendor" | "ram"): Promise<number> {
  const { opts, args, out } = r;
  const localMods = target === "ram" && !opts.bundle && !opts.pr
    ? [...trackedBuildModDirs(ROOT), ...localBuildModDirs(ROOT)] : [];
  const hasLocalMods = localMods.length > 0;
  const sources = hasLocalMods ? args.filter((arg) => /^https?:\/\//i.test(arg)).map(modSource) : [];
  const localNames = hasLocalMods ? args.filter((arg) => !/^https?:\/\//i.test(arg)) : args;
  const pr = opts.pr;
  if (pr !== undefined) return withPrBundle(r, () => installCmd(r, target));
  return withGoggles(r, async ({ g, firmware: fwOf, o }) => {
  const cur = await g.status();
  const fw = fwOf(cur), backend = backendOf(fw);
  if (target === "ram") requirePart(fw, "ram", "a temporary install");
  const bundle = await loadBundle(r, fw.platform, hasLocalMods, localNames.length > 0);
  if (fw.status !== "supported") out(`warning: firmware ${fw.version ?? "unknown"} is ${fw.status}${fw.latest ? `; only ${fw.latest} is supported` : ` on ${fw.platform}`}`);
  const readInstalled = () => readInstalledMods(g);
  const installedSnapshot = await readInstalled();
  if (target === "vendor" && installedSnapshot?.ram)
    throw new Error("end the temporary install before installing persistently; the underlying install must be previewed");
  if ((opts.preview || opts.confirm !== undefined) && !hasLocalMods)
    throw new Error("--preview and --confirm require development mods in ./mods or ./mods-external and a temporary install");
  if (hasLocalMods && (sources.length || installedSnapshot?.mods.length || opts.preview || opts.confirm !== undefined)) {
    if (opts.bootStart !== undefined)
      throw new Error("boot-start options cannot be combined with a local temporary install preview");
    if (opts.mods) throw new Error("use positional local IDs instead of --mods for a local preview");
    const localIds = bundle.meta.mods.filter((mod) => !mod.manifest.id.startsWith("core.")).map((mod) => mod.manifest.id);
    const selected = localNames.length ? localNames : localIds;
    if (selected.some((id) => !localIds.includes(id))) throw new Error("positional IDs must name local mods");
    const read = modReader(opts);
    const prepared = await planLocalMods(bundle, installedSnapshot, selected, fw.version,
      (source, identity) => read(source, identity.tag, { sha256: identity.sha256 }),
      (mod) => {
        if (!installedSnapshot) throw new Error("installed snapshot unavailable");
        return readInstalledLocalMod(installedSnapshot, mod, (path, limit) => g.link.readWhole(path, limit + 1));
      }, { sources, readLatest: (source, selection) => read(source, undefined, selection) }, fw.platform);
    if (JSON.stringify(installedSnapshot) !== JSON.stringify(await readInstalled()))
      throw new Error("installed set changed while preparing the preview");
    const confirmation = await sha256Hex(new TextEncoder().encode(JSON.stringify({
      snapshot: installedSnapshot, index: prepared.plan.index, changes: prepared.changes,
      firmware: fw.version,
    })));
    if (opts.preview) {
      const lines = prepared.changes.map((change) => {
        const from = change.from ? `${change.from.version} ${change.from.identity
          ? `${change.from.identity.source} ${change.from.identity.tag} sha256:${change.from.identity.sha256}`
          : change.from.localSha256 ? `local ZIP sha256:${change.from.localSha256}` : "(legacy or local source unknown)"}` : "none";
        const to = !change.to ? "none"
          : change.to.identity ? `${change.to.version} ${change.to.identity.source} ${change.to.identity.tag} sha256:${change.to.identity.sha256}`
          : change.to.localSha256 ? `${change.to.version} local ZIP sha256:${change.to.localSha256}` : `${change.to.version} local directory`;
        return `${change.action} ${change.id}: ${from} -> ${to}`;
      });
      lines.unshift(`preview only: temporary install ${prepared.plan.dir}; no device changes`);
      for (const change of prepared.changes) {
        if (change.to?.capabilities.length) lines.push(`${change.id} declared behavior: ${change.to.capabilities.join("; ")}`);
        if (change.to?.panel) lines.push(`${change.id} includes a web panel`);
      }
      lines.push(...prepared.plan.warnings.map((warning) => `warning: ${warning}`));
      lines.push(`repeat with --confirm=${confirmation} instead of --preview`);
      out(lines.join("\n"), { ok: true, preview: true, changes: prepared.changes, warnings: prepared.plan.warnings, confirm: confirmation });
      return 0;
    }
    if (opts.confirm !== confirmation)
      throw new Error("local temporary install needs the current confirmation; run dev push with --preview");
    const result = await backend.install(g, prepared.bundle, {
      mods: prepared.plan.mods.filter((mod) => !mod.manifest.id.startsWith("core.")).map((mod) => mod.manifest.id),
      bootStart: false,
    }, {
      ...o(out), firmware: fw, target: "ram", client: `tg local ${bundle.meta.version}`,
      preflight: async () => {
        if (JSON.stringify(installedSnapshot) !== JSON.stringify(await readInstalled()))
          throw new Error("installed set changed before installation");
      },
    });
    out(result.ok ? `${result.plan.dir} running from RAM and healthy` : `failed: ${result.error}${result.rolledBack ? " (rolled back)" : ""}`,
      { ok: result.ok, dir: result.plan.dir, rolledBack: result.rolledBack, error: result.error, suspect: result.suspect });
    return result.ok ? 0 : 1;
  }
  if (installedSnapshot?.mods.length)
    throw new Error("installed mods require mod plan and mod apply; this command would replace them without a preview");
  const listed = opts.mods;
  const pushed = args;
  const installed = (cur?.mods ?? []).filter((m) => m.kind !== "core").map((m) => m.id);
  const mods = listed ?? (pushed.length ? [...new Set([...installed, ...pushed])]
    : hasLocalMods ? bundle.meta.mods.filter((mod) => !mod.manifest.id.startsWith("core.")).map((mod) => mod.manifest.id)
    : installed.length ? installed : defaultSelection(bundle, fw.platform));
  if (opts.bootStart === true && !fw.bootStart)
    throw new Error(`boot start is not possible on firmware ${fw.version ?? "unknown"}: ${fw.bootStartNote ?? "untested"}`);
  // reinstalling keeps a boot start the user armed; it is never turned on implicitly
  const keep = !!cur?.armed && target === "vendor" && opts.bootStart !== false;
  if (opts.bootStart === false && cur?.armed) out("boot start will be off after this install");
  let live = g;   // the USB switch replaces the ADB connection
  const base = o(out);
  const phase = progress(r);
  const res = await backend.install(g, bundle, { mods, bootStart: opts.bootStart === true || keep }, {
    ...base, firmware: fw, service: serviceChannel(r, fw), target, client: `tg ${bundle.meta.version}${pr ? ` PR #${pr}` : ""}`,
    preflight: async () => {
      if (JSON.stringify(installedSnapshot) !== JSON.stringify(await readInstalled()))
        throw new Error("installed set changed before installation");
    },
    usbSwitch: target === "vendor",
    step: (st) => { if (st === "commit") phase(target === "ram" ? "commit (RAM)" : "commit: the dangerous write starts (keep the goggles powered)"); if (st === "start" && target === "vendor") phase("commit done: the dangerous write is over"); },
    reconnected: (n) => { live = n; base.reconnected?.(n); },
  });
  out(res.ok
    ? `${res.plan.dir} ${target === "ram" ? "running from RAM (a reboot restores the previous state)" : "installed"} and healthy`
    : `failed: ${res.error}${res.rolledBack ? " (rolled back)" : ""}`,
  { ok: res.ok, dir: res.plan.dir, mods: res.plan.mods.map((m) => m.manifest.id), rolledBack: res.rolledBack, error: res.error, suspect: res.suspect, warnings: res.plan.warnings });
  if (res.ok && !r.json) await framesNote(live, out);
  return res.ok ? 0 : 1;
  });
}

deviceOptions(bundleOptions(program.command("install").description("install on /vendor (persistent); --bundle=zip, the working tree, or (an installed copy, without a checkout) the bundle it carries")))
  .option("--mods <ids>", "the mods to install (comma-separated)", csv)
  .option("--boot-start", "start at power-on")
  .option("--no-boot-start", "do not start at power-on (an armed boot start is kept otherwise)")
  .action(act<InstallOpts>((r) => installCmd(r, "vendor")));

modSourceOptions(deviceOptions(bundleOptions(dev.command("push").description("build the working tree (or a pull request's CI bundle: --pr=<n>, needs gh) and install it to RAM (gone after a reboot) — the dev loop"), { repo: true })))
  .argument("[mods...]", "mods or repository URLs")
  .option("--experimental", "include experimental mods")
  .addOption(new Option("--preview", "show what a temporary install of development mods would change").conflicts(["confirm", "undo"]))
  .addOption(new Option("--confirm <hash>", "install exactly the plan --preview showed").conflicts(["preview", "undo"]))
  .addOption(new Option("--undo", "end the temporary install now, as a restart would").conflicts(["preview", "confirm"]))
  .action(act<InstallOpts>(async (r) => {
    if (!r.opts.undo) return installCmd(r, "ram");
    return withGoggles(r, async ({ g, firmware: fw }) => {
      requirePart(fw(await g.status()), "ram", "a temporary install");
      const left = await g.link.leaveRam();
      r.out(left.message + (/^RAM try ended/.test(left.message) ? " (tg start runs it)" : ""), { ok: true, message: left.message });
      return 0;
    });
  }));

deviceOptions(program.command("uninstall").description("remove tinkerglass from the goggles"))
  .option("--purge", "also remove settings and data")
  .action(act<DeviceOpts & { purge?: boolean }>(async (r) => {
    const { left } = await withGoggles(r, async ({ g, firmware, o }) => {
      const fw = firmware(await g.status());
      return backendOf(fw).uninstall(g, !!r.opts.purge, { ...o(r.out), service: serviceChannel(r, fw) });
    });
    r.out(left ? `removed; ${left} old version(s) were still in use and stay on /vendor. To delete now: restart the goggles, then run tg uninstall again.` : "removed", { ok: true, left });
    return 0;
  }));

/** What boot start does by itself, for safety (the web app shows the same note, host/core). */
const ARMED_NOTE = `armed. ${bootStartText("with tg boot on")}\ntg status shows the last boot.`;

deviceOptions(program.command("stop").description("stop the mods; the stock UI comes back"))
  .action(act<DeviceOpts>((r) => withGoggles(r, async ({ g }) => {
    const s = await g.link.stop();
    r.out(s.message || "stopped", { ok: true, message: s.message });
    return 0;
  })));

deviceOptions(program.command("reboot").description("reboot the goggles (the running session does it: init refuses that to the ADB shell)"))
  .action(act<DeviceOpts>((r) => withGoggles(r, async ({ g }) => {
    await g.link.power(false);
    r.out("the goggles are rebooting", { ok: true });
    return 0;
  })));

deviceOptions(program.command("shutdown").description("switch the goggles off (the running session does it, as for a reboot; the power button turns them on)"))
  .action(act<DeviceOpts>((r) => withGoggles(r, async ({ g }) => {
    await g.link.power(true);
    r.out("the goggles are switching off", { ok: true });
    return 0;
  })));

deviceOptions(program.command("rollback").description("swap back to the previous version; running mods are not stopped"))
  .action(act<DeviceOpts>((r) => withGoggles(r, async ({ g, firmware: fw, o }) => {
    requirePart(fw(await g.status()), "rollback", "tg rollback");
    progress(r)("rolling back: this writes /vendor, do not switch the goggles off until it ends…");
    const back = await g.link.rollback(o(r.out).detail);
    r.out(back.message, { ok: back.code === Code.OK, swapped: !!back.rolled?.swapped, current: back.rolled?.current ?? null });
    return back.code === Code.OK ? 0 : 1;
  })));

deviceOptions(dev.command("usb").description("tinkerglass USB mode: two link interfaces next to DJI's interfaces, ADB without a DUML enable. on|off: the setting for boot start (on by default); switch: enter the mode now in this session, without a boot start (lasts until the goggles restart; ADB drops for a few seconds)"))
  .addArgument(new Argument("[mode]").choices(["on", "off", "switch"]))
  .action(act<DeviceOpts>(async (r) => {
    const [arg] = r.args;
    return withGoggles(r, async ({ g, firmware: fw, o }) => {
      requirePart(fw(await g.status()), "usbMode", "the tinkerglass USB mode");
      if (arg === "switch") {
        // the mode now, without a boot start (until the goggles restart): ADB drops for a few seconds
        let live = g;
        const d = await enterUsbMode(g, { ...o(r.out), reconnected: (n) => { live = n; } });
        const u = await d.link.usb();
        if (live !== d) await live.link.close().catch(() => {});
        await d.link.close().catch(() => {});
        r.out(u.active ? `in the tinkerglass USB mode (sys.usb.config ${u.config})` : "not switched (see above)", { ok: u.active, ...u });
        return u.active ? 0 : 1;
      }
      const state = await g.link.usb(arg === "on" ? UsbAction.ON : arg === "off" ? UsbAction.OFF : UsbAction.UNSPECIFIED);
      r.out(`USB mode ${state.enabled ? "on" : "off"} at boot start (${state.active ? "active now" : "not active now"}; sys.usb.config ${state.config})`, { ok: true, ...state });
      return 0;
    });
  }));

deviceOptions(program.command("boot").description("start at power-on: on = at every normal power-on (also re-arms after it paused itself), off = only when started (tg start, the app), never = the kill switch: no session at all, at power-on or by hand, until on or off"))
  .addArgument(new Argument("<mode>").choices(BOOT_MODES))
  .action(act<DeviceOpts>(async (r) => {
    const mode = r.args[0] as BootMode;
    return withGoggles(r, async ({ g, firmware, o }) => {
    const s = await g.status().catch(() => null), fw = firmware(s);
    if (mode === "on" && s?.ram) throw new Error("a temporary install is running: tg dev push --undo (or restart the goggles) first, then tg boot on");
    const res = { ok: true, message: await backendOf(fw).setBootMode(g, mode, { ...o(r.out), service: serviceChannel(r, fw) }) };
    if (mode === "on") await usbIfWanted(g, o(r.out));
    r.out(mode === "on" ? ARMED_NOTE
      : mode === "never" ? "never: no session starts, at power-on or by hand (the kill switch), until tg boot on or off"
      : `boot start off (the trigger is removed)${s?.ram ? "; to turn it on again: tg dev push --undo (or a restart), then tg boot on" : ""}`, res);
    return 0;
    });
  }));

deviceOptions(program.command("start").description("start the mods exactly as at boot (stock UI's SELinux domain, permissive), wait until healthy; a running session reloads its UI instead (no stock UI in between, no settle wait)"))
  .option("--full", "stop a running session and start anew")
  .action(act<DeviceOpts & { full?: boolean }>((r) => withGoggles(r, async ({ g: g0, firmware, o }) => {
    let g = g0;
    const fw = firmware(await g.status()), backend = backendOf(fw);
    const sessionOpts = { ...o(r.out), service: serviceChannel(r, fw), reconnected: (n: LinkGoggles) => { g = n; } };
    g = await usbIfWanted(g, sessionOpts);
    const s = r.opts.full ? await backend.start(g, sessionOpts) : await backend.reload(g, sessionOpts);
    r.out(s.ok ? "running and healthy"
      : s.status?.session.running ? "not healthy after 90 s; see tg logs" : `stopped: ${s.status?.last_crash ?? "see tg logs"}`,
    { ok: s.ok, status: s.status });
    if (s.ok && !r.json) await framesNote(g, r.out);
    if (g !== g0) await g.link.close().catch(() => {});
    return s.ok ? 0 : 1;
  })));

/** Show a mod's settings, or change some through the goggles' one writer once they pass the
 *  installed schema; a change that is not live reloads the session, or starts one. */
async function config(c: Run<DeviceOpts & BundleOpts>, mod: string, values: Record<string, string>) {
  return withGoggles(c, async ({ g, firmware, o }) => {
    const r = await changeConfig(g, mod, values);
    if (r.reload) {
      const fw = firmware(await g.status()), s = await backendOf(fw).reload(g, { ...o(c.out), service: serviceChannel(c, fw) });
      if (!s.ok) throw new Error("the mods did not come back after the reload (tg logs)");
    }
    return r;
  });
}

/** This checkout's manifest of a mod; undefined when the checkout cannot say. */
function localManifest(mod: string): Manifest | undefined {
  try { return discoverMods(ROOT).find((m) => m.manifest.id === mod)?.manifest; }
  catch { return undefined; }   // a broken mod.json elsewhere must not fail a change already made
}

readingOptions(program.command("config").description("show or change a mod's settings (every value is checked against the installed version's schema first: an unknown key or a value it does not allow refuses the whole change; a change that is not live reloads the UI with the mods); passwords, and settings neither the installed version nor this checkout's mod.json declares, show only with --show-secrets"))
  .argument("<mod>", "the mod's ID")
  .argument("[settings...]", "key=value pairs to set")
  .option("--show-secrets", "show passwords and undeclared settings")
  .action(act<DeviceOpts & BundleOpts & { showSecrets?: boolean }>(reading(async (c) => {
    const { out } = c;
    const [mod, ...sets] = c.args;
    const values: Record<string, string> = {};
    for (const s of sets) {
      const i = s.indexOf("=");
      if (i < 1) throw new Error(`expected key=value, got ${s}`);
      values[s.slice(0, i)] = s.slice(i + 1);
    }
    const showAll = !!c.opts.showSecrets;
    let r;
    try {
      if (mod === "network") {
        const problems = networkProblems(values);
        if (problems.length) throw new ConfigRefused(mod, problems);
        const enums = Object.entries(values).filter(([k]) => ["mode", "band", "channel_5g", "hotspot_5g", "country"].includes(k));
        if (values.channel_5g === "off") delete values.channel_5g;
        Object.assign(values, toConfig(networkChanges(Object.fromEntries(enums))));
      }
      r = await config(c, mod, values);
    } catch (e) {
      if (!(e instanceof ConfigRefused)) throw e;
      out(`error: ${e.message}`, { ok: false, error: e.message, mod, refused: e.problems });
      return 1;
    }
    // the installed version describes its values; this checkout's mod.json only when the goggles cannot
    const declared = r.schema && Object.keys(r.schema).length ? r.schema : localManifest(mod)?.config;
    const hidden = showAll ? [] : hiddenSettings({ config: declared }, r.config);
    const shown = Object.fromEntries(Object.entries(r.config).filter(([k]) => !hidden.includes(k)));
    const text = Object.entries(r.config).map(([k, v]) => {
      if (!hidden.includes(k)) return `${k}=${v}`;
      const unknown = !(declared && Object.hasOwn(declared, k));
      return `${k}=(hidden: ${unknown ? "not declared by the installed version or this checkout; " : ""}--show-secrets shows it)`;
    });
    out(text.join("\n"), { ok: true, config: shown, hidden, reload: r.reload });
    return 0;
  })));

deviceOptions(dev.command("shell").description("run a command in the goggles' root shell, stdout and stderr together (no args: interactive root shell over the control link); options go before the command"))
  .argument("[command...]", "the command and its arguments")
  .passThroughOptions()
  .action(act<DeviceOpts>((r) => withGoggles(r, async ({ g }) => {
    const { out } = r;
    if (!r.args.length) {
      const rows = process.stdout.rows || 24, cols = process.stdout.columns || 80;
      const sh = await g.link.openShell({
        command: INTERACTIVE_SHELL, rows, cols, term: process.env.TERM || "xterm-256color",
        onData: (d) => { process.stdout.write(d); },
      });
      const tty = !!process.stdin.isTTY;
      let done = false, told = false;   // a shell that stops reading fails every write: say so once
      const onIn = (chunk: Buffer) => {
        process.stdin.pause();
        void sh.write(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)).then(
          () => { if (!done) process.stdin.resume(); },
          (e) => {
            if (!told) process.stderr.write(`\r\n[input lost: ${(e as Error).message}]\r\n`);
            told = true;
            if (!done) process.stdin.resume();
          },
        );
      };
      const onResize = () => { void sh.resize(process.stdout.rows || 24, process.stdout.columns || 80).catch(() => {}); };
      if (tty) process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on("data", onIn);
      process.stdout.on("resize", onResize);
      try {
        return await sh.exited;
      } finally {
        done = true;
        process.stdin.off("data", onIn);
        process.stdout.off("resize", onResize);
        if (tty) process.stdin.setRawMode(false);
        process.stdin.pause();
        await sh.close();
      }
    }
    const res = await g.link.shellExec(`{ ${r.args.join(" ")}\n} 2>&1`, 0);   // no deadline: it runs as long as it takes
    out(res.out.trimEnd() + (res.code ? `${res.out.trim() ? "\n" : ""}(exit ${res.code})` : ""), { ok: res.code === 0, code: res.code, out: res.out });
    return res.code === 0 ? 0 : 1;
  })));

snapOptions(deviceOptions(dev.command("open").description("start a mod's app as a tap in the goggles' menu does (e.g. tg dev open pcdisplay); see the menu file: tg dev shell cat /vendor/tinkerglass/current/menu")))
  .argument("<entry>", "a menu entry or mod")
  .option("--args <args>", "extra arguments, e.g. \"-V -H\"")
  .option("--snap <file>", "screenshot afterwards")
  .option("--settle <ms>", "wait before the screenshot", int(0), 1500)
  .action(act<DeviceOpts & SnapOpts & { args?: string; snap?: string; settle: number }>((r) => {
    const [name] = r.args;
    return withGoggles(r, async ({ dev }) => {
      await launchApp(dev, name, (r.opts.args ?? "").split(/\s+/).filter(Boolean));
      const { snap } = r.opts;
      if (snap) {
        await sleep(r.opts.settle);
        const shot = await snapShot(dev, r.opts, 2);
        writeFileSync(snap, png(shot.w, shot.h, shot.rgba));
      }
      r.out(`started ${name}${snap ? `; ${snap}` : ""}`, { ok: true, app: name, snap });
      return 0;
    });
  }));

snapOptions(deviceOptions(dev.command("snap").description("screenshot of what the goggles' panel shows (FPV video, cameras and UI) as PNG; lists display effects the blend cannot draw")))
  .argument("[file]", "the PNG to write (default snap-<time>.png)")
  .action(act<DeviceOpts & SnapOpts>((r) => withGoggles(r, async ({ dev }) => {
    const shot = await snapShot(dev, r.opts, 1);
    const file = r.args[0] ?? `snap-${Date.now()}.png`;
    writeFileSync(file, png(shot.w, shot.h, shot.rgba));
    const notes = shot.notes?.length ? `\n  note: ${shot.notes.join("\n  note: ")}` : "";
    r.out(`${file} (${shot.w}x${shot.h})${notes}`, { ok: true, file, w: shot.w, h: shot.h, notes: shot.notes ?? [] });
    return 0;
  })));

snapOptions(deviceOptions(dev.command("key").description(`press goggle buttons (${KEYS.join(", ")}), e.g. tg dev key DOWN DOWN OK`)))
  .argument("<key...>", "the buttons, in order")
  .option("--hold <ms>", "how long each is held", int(0), device.key_hold_ms)
  .option("--gap <ms>", "pause between them", int(0), 250)
  .option("--snap <file>", "screenshot afterwards")
  .option("--settle <ms>", "wait before the screenshot", int(0), 400)
  .action(act<DeviceOpts & SnapOpts & { hold: number; gap: number; snap?: string; settle: number }>((r) => {
    const keys = r.args.map((k) => k.toUpperCase());
    const bad = keys.filter((k) => !isKey(k));
    if (bad.length) throw new Error(`unknown key: ${bad.join(", ")} (keys: ${KEYS.join(", ")})`);
    return withGoggles(r, async ({ dev }) => {
      await pressKeys(dev, keys as KeyName[], { holdMs: r.opts.hold, gapMs: r.opts.gap });
      const { snap } = r.opts;
      if (!snap) { r.out(`pressed ${keys.join(" ")}`, { ok: true, keys }); return 0; }
      await sleep(r.opts.settle);
      const shot = await snapShot(dev, r.opts, 2);
      writeFileSync(snap, png(shot.w, shot.h, shot.rgba));
      r.out(`pressed ${keys.join(" ")}; ${snap}`, { ok: true, keys, file: snap, w: shot.w, h: shot.h });
      return 0;
    });
  }));

readingOptions(program.command("doctor").description("read-only check of this machine's tools (what is missing, how to get it) and of the goggles"))
  .action(act<DeviceOpts & BundleOpts>(reading(async (a) => {
    const { out } = a;
    const checks: { name: string; ok: boolean; detail: string }[] = [];
    const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
    const has = (c: string, arg = "--version") => spawnSync(c, [arg], { encoding: "utf8" }).status === 0;
    add("node >= 24", Number(process.versions.node.split(".")[0]) >= 24, `${process.versions.node}${Number(process.versions.node.split(".")[0]) >= 24 ? "" : " — https://nodejs.org"}`);
    const depsOk = INSTALLED || existsSync(join(ROOT, "node_modules/fflate"));
    add("dependencies", depsOk, depsOk ? "installed" : "pnpm install");
    add("adb", adbAvailable(), adbAvailable() ? "found" : "Android platform-tools: https://developer.android.com/tools/releases/platform-tools");
    add("ndk", !!findNdk(), findNdk() ?? ndkMissing());
    add("gh", has("gh"), has("gh") ? "found" : "only for --pr, tg web without an NDK in a checkout: https://cli.github.com");
    // the host tests: all of them natively on Linux with a C compiler, else in a container
    const native = nativeComplete(), rt = native ? null : containerRuntime();
    add("tests", native || !!rt, native ? "Linux with a C compiler: tg dev test runs every test here"
      : rt ? `${rt}: tg dev test runs them in host/dev/Dockerfile's container`
      : `only for tg dev test: ${noRuntimeReason()} (until then, what needs Linux and a C compiler is skipped)`);
    if (process.platform === "win32") {
      const iface = DUML_PORTS[0].iface;
      const duml = windowsDrivers(device.usb.vid, device.usb.pid).find((d) => d.iface === iface);
      if (duml) add("usb driver", /^winusb$/i.test(duml.service), /^winusb$/i.test(duml.service)
        ? `DUML interface ${iface}: WinUSB`
        : `DUML interface ${iface}: ${duml.service || "none"}; tg adb and the browser need WinUSB (Zadig, see docs/dev.md)`);
    }
    // a USB link interface first, else ADB with the host's server
    const conn = await linked(a.opts, { forceAdb: !!(a.opts.pr || a.opts.bundle) })
      .catch((e: Error) => { add("goggles", false, e.message); return null; });
    if (conn) {
      const { g, firmware: fwOf } = conn;
      try {
        add("goggles", true, g.via === "usb" ? "USB link" : "ADB control link");
        const t = await g.link.status().then((r) => fromLink(r.tgdStatus!), (e: Error) => { add("control protocol", false, e.message); return null; });
        const s = t && (t.installed || t.index_error) ? t : t ? null : undefined;
        const fw = fwOf(t);
        add("firmware", fw.status === "supported", `${fw.version ?? "unknown"} (${fw.platform}, ${fw.status}${fw.latest ? `; latest ${fw.latest}` : ""})`);
        add("selinux", true, installsEnforcing(fw) ? "enforcing (these goggles install and run the mods that way)" : "permissive");
        if (t) add("/vendor read-only", t.vendor_ro === true, t.vendor_ro === null ? "?" : t.vendor_ro ? "ro" : "rw");
        await g.link.diskUsage().then((mounts) => {
          const df = ["/vendor", "/data"].map((p) => mounts.find((m) => m.path === p)).filter((m) => !!m)
            .map((m) => `${m.device} ${m.totalKb} ${m.usedKb} ${m.availKb} ${m.totalKb ? Math.ceil(m.usedKb * 100 / m.totalKb) : 0}% ${m.path}`);
          add("free space", true, df.join(" "));
        }, (e: Error) => add("free space", false, e.message));
        if (s !== undefined) {
          add("tinkerglass", true, s ? `${s.version}${s.ram ? " (RAM try)" : ""} ${isHealthy(s) ? "healthy" : s.session.running ? "starting" : "not running"}` : "not installed");
          if (s) add("directories", !s.tree, s.tree ?? "all present, modes and labels as in the contract");
        }
        if (t) add("stock UI service", t.stock_ui === "running" || t.session.running, `init.svc.dji_glasses=${t.stock_ui || "?"}${t.session.running ? " (session running)" : ""}`);
      } finally {
        await g.link.close().catch(() => {});
      }
    }
    out(checks.map((c) => `${c.ok ? "ok  " : "WARN"} ${c.name.padEnd(18)} ${c.detail}`).join("\n"), { ok: checks.every((c) => c.ok), checks });
    return 0;
  })));

networkOptions(readingOptions(program.command("network").description("show or change the Network mod's hotspot or join settings; passwords show only with --show-psk. the More → tinkerglass → Mods → Network switch turns the link on and off; More → tinkerglass → Mods → Screen Cast streams over it while it is up (tg screencast --discover)")))
  .option("--show-psk", "show the passwords")
  .action(act<DeviceOpts & BundleOpts & NetworkFlags & { showPsk?: boolean }>(reading(async (c) => {
    const show = !!c.opts.showPsk;
    const r = await config(c, "network", toConfig(networkChanges(c.opts)));
    const n = installedNetwork(r.config);
    c.out(networkText(n, show), { ok: true, network: networkJson(n, show), reload: r.reload });
    return 0;
  })));

interface ScreencastOpts extends DeviceOpts {
  host?: string; discover?: boolean; discoveryPort?: number; source?: "liveview" | "drone"; scale?: 1 | 2 | 4; fps?: number;
  out?: string; stdout?: boolean; tcp?: number | true; serve?: boolean; stop?: boolean;
}

const WATCH_OPTIONS = ["host", "discover", "discoveryPort", "source", "scale", "fps", "out", "stdout", "tcp"];

deviceOptions(program.command("screencast").description("watch the goggles' H.264 liveview (drone video + OSD) or the drone's own picture (raw NV12) here (Screen Cast mod, over USB or the network)"))
  .addOption(new Option("--host <host[:port]>", "connect to the goggles' bridge on the network").conflicts("discover"))
  .addOption(new Option("--discover", "find the goggles' bridge on the network").conflicts("host"))
  .option("--discovery-port <port>", "with --discover: the discovery port", int(1, 65535))
  .addOption(new Option("--source <source>", "the liveview (H.264) or the drone's own picture (NV12; the default with --scale or --fps)").choices(["liveview", "drone"]))
  .addOption(new Option("--scale <n>", "size divisor of the drone's picture").argParser(oneOf(device.limits.screencap_scales)))
  .option("--fps <n>", `frame rate of the drone's picture, 1..${device.limits.screencast_fps_max}`, int(1, device.limits.screencast_fps_max))
  .addOption(new Option("--out <file>", "write the stream to a file").conflicts(["stdout", "tcp"]))
  .addOption(new Option("--stdout", "write the stream to stdout").conflicts(["out", "tcp"]))
  .addOption(new Option("--tcp [port]", "serve the stream on a TCP port").argParser(int(1, 65535)).conflicts(["out", "stdout"]))
  .addOption(new Option("--serve", "start the goggles' bridge on the Network link (needs it up; no USB fallback), then watch with --discover").conflicts(["stop", ...WATCH_OPTIONS]))
  .addOption(new Option("--stop", "stop the running bridge").conflicts(["serve", ...WATCH_OPTIONS]))
  .action(act<ScreencastOpts>(async (r) => {
    const { opts, out } = r;
    if (opts.serve || opts.stop) {
      return withGoggles(r, async ({ dev }) => {
        if (opts.serve) {
          const line = await serveNetwork(dev, progress(r));
          out(line, { ok: true, serving: true });
        } else {
          const was = await stopServing(dev);
          out(was ? "stopped the Screen Cast bridge" : "no Screen Cast bridge was running", { ok: true, stopped: was });
        }
        return 0;
      });
    }
    const { scale, fps } = opts;
    // the liveview unless a drone option (size, rate) asks for the drone's picture
    const source = opts.source ?? (scale !== undefined || fps !== undefined ? "drone" : "liveview");
    if (source === "liveview" && (scale !== undefined || fps !== undefined))
      throw new Error("--source=liveview is H.264 at the size and rate the goggles encode it: no --scale or --fps");
    const format = source === "drone" ? "nv12" : "h264";
    const { host, discover, discoveryPort } = opts;
    if (discoveryPort !== undefined && !discover) throw new Error("--discovery-port=PORT goes with --discover");
    const networked = !!host || !!discover;
    if (networked && r.command.getOptionValueSource("serial") === "cli") throw new Error("--serial selects a USB device; use it without --host or --discover");
    if (networked && format === "nv12" && scale !== undefined && scale !== 4) throw new Error("NV12 over the network needs --scale=4");
    const castScale = networked && format === "nv12" ? 4 : scale;
    const { tcp } = opts;
    const port = typeof tcp === "number" ? tcp : undefined;
    const file = opts.out;
    const sink = tcp !== undefined ? "tcp" : file ? "file" : opts.stdout ? "stdout" : "ffplay";
    // with --stdout the frames own stdout: say everything else on stderr
    const log = sink === "stdout" ? (s: string) => void process.stderr.write(`${s}\n`) : progress(r);
    const why = await screencast({ want: { format, scale: castScale, fps }, sink, file, port, serial: opts.serial, host, discover, discoveryPort, log });
    if (sink === "stdout") log(`screen cast ended: ${why}`);
    else out(`screen cast ended: ${why}`, { ok: true, ended: why });
    return 0;
  }));

program.command("adb").description("enable root ADB over USB (DUML)")
  .addOption(serialOption())
  .option("--scan", "also try unknown cmd_ids (risky)")
  .option("--yes", "go on with unsupported firmware")
  .action(act<{ serial?: string; scan?: boolean; yes?: boolean }>(async (r) => {
    const { opts, out } = r;
    const ser = opts.serial;
    let usbMod: UsbModule;
    try {
      usbMod = (await import("usb")) as unknown as UsbModule;
    } catch {
      throw new Error("the 'usb' package is not installed (pnpm install; it needs libusb on Linux)");
    }
    const { enableAdb } = await import("../../core/src/usb.ts");
    const usb = new usbMod.WebUSB({ allowAllDevices: true });
    const d = pickGoggles(await usb.getDevices(), ser);
    if (!d) throw new Error(unopenedReason(usbMod));
    const res = await enableAdb(usb, {
      log: progress(r),
      pick: async () => d,
      allowScan: !!opts.scan,
      confirmFirmware: async (fw) => {
        if (fw.status === "supported") return true;
        out(`firmware ${fw.version ?? "unknown"} is not supported${fw.latest ? ` (latest supported: ${fw.latest})` : ` on ${fw.platform}`}`);
        return !!opts.yes;
      },
    });
    // wait until the goggles are back in ADB mode
    let up = false, last: Error | null = null;
    for (let i = 0; i < 20 && !up; i++) {
      try { await connectDevice(ser, res.alreadyEnabled ? undefined : res.firmware.platform); up = true; } catch (e) { last = e as Error; await sleep(1000); }
    }
    if (!up) throw new Error(`ADB did not come up${last ? `: ${last.message}` : " (adb devices)"}`);
    out(res.alreadyEnabled ? "ADB already enabled" : `ADB enabled; firmware ${res.firmware.version}`, { ok: true, ...res });
    return 0;
  }));

interface UsbModule {
  WebUSB: new (o: { allowAllDevices: boolean }) => USB;
  getDeviceList(): { deviceDescriptor: { idVendor: number; idProduct: number }; open(): void; close(): void }[];
}

/**
 * The WebUSB layer of the `usb` package skips devices it cannot open. Tell a
 * missing device apart from one it could not open (Windows: wrong driver).
 */
function unopenedReason(usbMod: UsbModule): string {
  const raw = usbMod.getDeviceList().find((x) => x.deviceDescriptor.idVendor === device.usb.vid);
  if (!raw) return "no DJI device on USB (check the cable and that the goggles are switched on)";
  let err = "unknown error";
  try { raw.open(); raw.close(); } catch (e) { err = (e as Error).message; }
  const iface = DUML_PORTS[0].iface;
  return explainUnopenable(device.usb.vid, raw.deviceDescriptor.idProduct, iface, err);
}

/** Install a pull request's CI bundle (push/install --pr=<n>; needs gh). */
async function withPrBundle(r: Run<DeviceOpts & BundleOpts>, run: () => Promise<number>): Promise<number> {
  const pr = String(r.opts.pr);
  const repo = ghRepo(r.opts.repo);
  const sha = execFileSync("gh", ["pr", "view", pr, ...repo, "--json", "headRefOid", "-q", ".headRefOid"]).toString().trim();
  r.out(`PR #${pr} (${sha.slice(0, 8)}): downloading its CI bundle…`);
  // goggles on the USB link only: the Goggles 3, which have one
  const platform = await connectDevice(r.opts.serial).then((d) => d.firmware.platform, () => targetPlatform());
  const zip = ciBundle(sha, repo, platform);
  try {
    r.opts.pr = undefined;
    r.opts.bundle = zip;
    return await run();
  } finally {
    rmSync(dirname(zip), { recursive: true, force: true });
  }
}
