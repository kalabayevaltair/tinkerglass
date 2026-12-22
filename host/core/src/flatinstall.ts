// The install of the flat layout (Goggles N3). There is one set of files, replaced in place, so:
// - flat.index goes first and comes back last. Without it tgd leaves the stock UI alone
//   and nothing counts as installed: an install cut short never runs a mix of two versions.
// - what is replaced is read before (readFlatSnapshot) and written back when the new version fails.
// - files that belong to neither are removed only once the new version runs (sweepFlat).
// Data files are written as su, /vendor through dji_services (vendorpush.ts). The caller stops the
// session first: files in use must not be replaced.
import { sha256Hex, type Bundle } from "./bundle.ts";
import { BUILD_ID_SH, device, devPath, type FirmwareInfo, type FlatInstallConfig } from "./contract.ts";
import { pushFile, shOk, shq, type Device } from "./device.ts";
import { FLAT_INDEX, flatIndexFiles, makeFlatPlan, type FlatPlan } from "./flat.ts";
import { domainTgd, domainTgdFallback } from "./flatsession.ts";
import { makePlan, type Plan, type Selection } from "./plan.ts";
import { validVendorMode, pushVendorFiles, removeVendorFiles, type ServiceRunner } from "./vendorpush.ts";

type Log = (s: string) => void;

/** The firmware an install was made on (BUILD_ID_SH). */
const BUILD_FILE = devPath("state", device.files.build), LAST_CRASH_FILE = devPath("state", device.files.last_crash);

export interface FlatInstallOpts {
  log?: Log;
  progress?: (done: number, total: number) => void;
}

export interface FlatInstallResult {
  plan: Plan;
  flat: FlatPlan;
}

interface FlatFile { dest: string; data: Uint8Array; mode: string; sha256: string }

/** An installed version, complete and checked. */
export interface FlatSnapshot {
  index: Uint8Array;
  files: FlatFile[];
}

const indexPath = (cfg: FlatInstallConfig) => `${cfg.data_current}/${FLAT_INDEX}`;
const inVendor = (f: { dest: string }) => f.dest.startsWith("/vendor/");

function layout(fw: FirmwareInfo): FlatInstallConfig {
  if (fw.installLayout !== "vendor_flat" || !fw.flat)
    throw new Error(`${fw.platform} firmware ${fw.version ?? "unknown"} does not use the flat /vendor layout`);
  return fw.flat;
}

/** Read the installed version back, to be able to return to it; null when there is none, or when a
 *  file is missing or is not the one its index names. */
export async function readFlatSnapshot(dev: Device, fw: FirmwareInfo, log: Log = () => {}): Promise<FlatSnapshot | null> {
  const cfg = layout(fw);
  let index: Uint8Array;
  try { index = await dev.pull(indexPath(cfg)); } catch { return null; }
  const files: FlatFile[] = [];
  try {
    for (const f of flatIndexFiles(new TextDecoder().decode(index), cfg).all) {
      const data = await dev.pull(f.dest);
      if (await sha256Hex(data) !== f.hash) throw new Error(`${f.dest} is not the installed file`);
      files.push({ dest: f.dest, data, mode: f.mode, sha256: f.hash });
    }
  } catch (e) {
    log(`the installed version is damaged and can't be returned to: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  // Returning null permits replacement without rollback. Keep a valid legacy
  // install intact when the writer would refuse one of its saved modes.
  for (const f of files)
    if (inVendor(f) && !validVendorMode(f.mode))
      throw new Error(`cannot restore ${f.dest} with mode ${f.mode}; update cancelled`);
  // a test build from before tgd ran here: nothing could start it again
  return files.some((f) => f.dest === `${cfg.data_current}/${device.files.tgd}`) ? { index, files } : null;
}

/** The /vendor files that already are as `files` wants them, by what is really there: an install may
 *  have been cut off anywhere, between a file and its mode too. Leaving them alone avoids rewriting
 *  a boot file that a running service may have mapped or opened. */
async function unchangedVendorFiles(dev: Device, files: FlatFile[]): Promise<Set<string>> {
  const wanted = files.filter(inVendor), same = new Set<string>();
  if (!wanted.length) return same;
  const modes = new Map((await dev.sh(`stat -c '%a %n' ${wanted.map((f) => shq(f.dest)).join(" ")} 2>/dev/null`)).out
    .split("\n").map((l) => l.trim().split(" ")).map(([mode, path]) => [path, mode?.padStart(4, "0")]));
  for (const f of wanted)
    if (modes.get(f.dest) === f.mode && await dev.pull(f.dest).then(sha256Hex, () => "") === f.sha256) same.add(f.dest);
  return same;
}

/** Put a version in place of what is there. `same`: the /vendor files that already are as wanted. */
async function writeFlat(
  dev: Device, fw: FirmwareInfo, version: FlatSnapshot, same: Set<string>, dirs: string[], run: ServiceRunner, log: Log,
  progress: (done: number, total: number) => void = () => {},
): Promise<void> {
  const cfg = layout(fw), index = shq(indexPath(cfg));
  await shOk(dev, `rm -f ${index} ${shq(LAST_CRASH_FILE)} && sync`);
  const all = new Set(dirs);
  all.add(BUILD_FILE.replace(/\/[^/]+$/, ""));
  for (const f of version.files) if (!inVendor(f)) all.add(f.dest.replace(/\/[^/]+$/, ""));
  all.add(cfg.data_current);
  await shOk(dev, `umask 022; mkdir -p ${[...all].map(shq).join(" ")}`);
  const todo = version.files.filter((f) => !same.has(f.dest)), total = todo.reduce((n, f) => n + f.data.length, 0);
  let done = 0;
  const wrote = (f: FlatFile) => progress(done += f.data.length, total);
  log(`writing ${todo.length} file(s)${same.size ? `; ${same.size} in /vendor are unchanged` : ""}…`);
  for (const f of todo) if (!inVendor(f)) { await pushFile(dev, f.dest, f.data, Number.parseInt(f.mode, 8)); wrote(f); }
  const vendor = todo.filter(inVendor);
  await pushVendorFiles(dev, fw, vendor, run, log, { pushed: (i) => wrote(vendor[i]) });
  await shOk(dev, `umask 022; echo "${BUILD_ID_SH}" > ${shq(BUILD_FILE)}`);
  await pushFile(dev, `${indexPath(cfg)}.new`, version.index);
  await shOk(dev, `sync && mv -f ${shq(`${indexPath(cfg)}.new`)} ${index} && sync`);
}

export async function installFlat(
  dev: Device,
  bundle: Bundle,
  sel: Selection,
  fw: FirmwareInfo,
  runService: ServiceRunner,
  opts: FlatInstallOpts = {},
): Promise<FlatInstallResult> {
  const log = opts.log ?? (() => {}), cfg = layout(fw);
  const plan = await makePlan(bundle, sel, fw.version, fw.platform);
  const flat = await makeFlatPlan(plan, fw);
  const index = flat.files.find((f) => f.dest === indexPath(cfg));
  if (!index) throw new Error("the flat plan has no flat.index");
  const dirs: string[] = device.tree.data_dirs.map((k) => device.paths[k as keyof typeof device.paths]);
  for (const k of device.tree.mod_dirs) for (const d of flat.modDirs) dirs.push(`${device.paths[k as keyof typeof device.paths]}/${d}`);
  const version = { index: index.data, files: flat.files.filter((f) => f !== index) };
  await writeFlat(dev, fw, version, await unchangedVendorFiles(dev, version.files), dirs, runService, log, opts.progress);
  return { plan, flat };
}

/** Return to the version read before a failed install. */
export async function rollbackFlat(dev: Device, fw: FirmwareInfo, previous: FlatSnapshot, runService: ServiceRunner, log: Log = () => {}): Promise<void> {
  await writeFlat(dev, fw, previous, await unchangedVendorFiles(dev, previous.files), [], runService, log);
}

/** Our files in /vendor that `keep` does not name, a cut-off push's temporary ones included. The
 *  prefix and the tg_ names are ours alone. */
async function strayVendorFiles(dev: Device, cfg: FlatInstallConfig, keep: Set<string>): Promise<string[]> {
  const prefix = cfg.vendor_prefix.slice("/vendor/".length);
  return (await shOk(dev, "ls -a /vendor")).split(/\s+/)
    .filter((n) => (n.startsWith(prefix) && /^[A-Za-z0-9._-]+$/.test(n)) || /^\.tg_[0-9a-f]+$/.test(n))
    .map((n) => `/vendor/${n}`).filter((p) => !keep.has(p));
}

/** Remove what earlier versions and mods left behind. Call it only while the installed version runs
 *  or nothing does: an old program must not be in use any more. */
export async function sweepFlat(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, log: Log = () => {}): Promise<void> {
  const cfg = layout(fw);
  const keep = new Set(flatIndexFiles(new TextDecoder().decode(await dev.pull(indexPath(cfg))), cfg).all.map((f) => f.dest));
  const vendor = await strayVendorFiles(dev, cfg, keep);
  if (vendor.length) {
    log(`removing ${vendor.length} file(s) of earlier versions from /vendor`);
    await removeVendorFiles(dev, fw, vendor, runService, log);
  }
  const data = (await shOk(dev, `find ${shq(cfg.data_current)} -type f`)).split("\n")
    .filter((p) => p.startsWith(`${cfg.data_current}/`) && p !== indexPath(cfg) && !keep.has(p));
  for (let i = 0; i < data.length; i += 50) await shOk(dev, `rm -f ${data.slice(i, i + 50).map(shq).join(" ")}`);
}

export interface FlatUninstallResult {
  removed: string[];
}

/** Remove every file of ours from /vendor and the programs under /data. The /cache boot trigger
 *  goes first so the next boot does not try to load files that are gone. Settings and the mods'
 *  data stay. */
export async function uninstallFlat(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, opts: { log?: Log } = {}): Promise<FlatUninstallResult> {
  const log = opts.log ?? (() => {}), cfg = layout(fw);
  // without our files the trigger loads nothing: no reason to keep them
  await domainTgd(dev, cfg, runService, "disarm").catch((e: Error) => log(`warning: the boot trigger may stay until the next power-on: ${e.message}`));
  await shOk(dev, `rm -f ${shq(indexPath(cfg))} && sync`);
  const removed = await strayVendorFiles(dev, cfg, new Set());
  await removeVendorFiles(dev, fw, removed, runService, log);
  await shOk(dev, `rm -rf ${shq(cfg.data_current)}`);
  // the UI's own files: this shell may not remove its sockets, the UI's domain may
  await runService(`rm -rf ${shq(device.paths.run)}`);
  await shOk(dev, `rm -rf ${shq(device.paths.state)}`);
  await dev.sh(`rm -f ${shq(domainTgdFallback)}`);   // tgd's answer, where it went without our run folder
  return { removed };
}
