// Two-domain push of flat files into /vendor on an enforcing Goggles N3 (see docs/architecture.md, "Two layouts, two backends"):
//   1. su: mount -o remount,rw /vendor
//   2. stage file on /data (su push; /data/dji is readable by dji_services)
//   3. dji_services (through the blackbox channel): cp stage tmp, sync, mv tmp dest, chmod, sync, rm stage
//   4. su: read the file back and compare with the host copy, then mount -o remount,ro /vendor
// Pure command planning + a small executor over Device and a service-runner callback (unit-testable).
import { pushFile, shq, type Device } from "./device.ts";
import type { FirmwareInfo } from "./contract.ts";

export interface VendorFile {
  /** /vendor/<name>: flat file directly in /vendor, never a new subdirectory */
  dest: string;
  data: Uint8Array;
  /** octal mode string, default 0644 */
  mode?: string;
}

/** Runs one shell command as dji_services (blackbox DUML 0x5d/0x19/0x31 on the N3). Resolves on success. */
export type ServiceRunner = (cmd: string) => Promise<void>;

const VENDOR = "/vendor/";


export function flatVendorPath(dest: string): string {
  if (!dest.startsWith(VENDOR) || dest.length <= VENDOR.length) throw new Error(`not a /vendor file: ${dest}`);
  const name = dest.slice(VENDOR.length);
  if (name.includes("/") || name.startsWith(".")) throw new Error(`only flat files directly in /vendor are allowed: ${dest}`);
  if (/[\s'"\\$`;|&<>]/.test(name)) throw new Error(`bad character in /vendor file name: ${dest}`);
  return name;
}

/** 32-bit FNV-1a, 8 hex chars (keeps the blackbox command well under 254 bytes). */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

/** Per-destination stage/tmp paths: safe when a command is retransmitted (N3 executes each
 *  blackbox command twice) or retried, because no two files share a stage or tmp name. */
export function uniqueStagePaths(stageDir: string, dest: string): { stage: string; tmp: string } {
  flatVendorPath(dest);
  const h = shortHash(dest);
  return { stage: `${stageDir}/.tg_${h}`, tmp: `/vendor/.tg_${h}` };
}

export function validVendorMode(mode: string): boolean {
  return mode === "0644" || mode === "0755";
}

function checkMode(mode: string): void {
  if (!validVendorMode(mode)) throw new Error("invalid file mode");
}

/** The dji_services shell line that installs the staged bytes as `dest` (cp -> sync -> mv -> chmod -> sync -> rm stage). */
export function serviceInstallCommand(stage: string, dest: string, mode: string, tmp: string): string {
  flatVendorPath(dest);
  checkMode(mode);
  return `cp ${shq(stage)} ${shq(tmp)} && sync && mv ${shq(tmp)} ${shq(dest)} && chmod ${mode} ${shq(dest)} && sync && rm -f ${shq(stage)}`;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Mount options of /vendor from `mount` ("dev on /vendor type ext4 (rw,seclabel)") or /proc/mounts ("dev /vendor ext4 rw,..."). */
function vendorOptions(mountOut: string): string | null {
  const line = mountOut.split("\n").find((l) => / \/vendor /.test(l));
  if (!line) return null;
  const lp = line.lastIndexOf("(");
  const rp = line.lastIndexOf(")");
  if (lp > 0 && rp > lp) return line.slice(lp + 1, rp);
  const fields = line.trim().split(/\s+/);
  return fields[3] ?? null;
}

/** Length in bytes of the dji_blackbox client string for a service command (the channel's 1-byte cap). */
export function serviceCommandBytes(cmd: string, channel: { command_prefix: string; max_client_bytes: number }): number {
  return new TextEncoder().encode(channel.command_prefix + cmd).length;
}

export function serviceCommandFits(cmd: string, channel: { command_prefix: string; max_client_bytes: number }): boolean {
  return serviceCommandBytes(cmd, channel) <= channel.max_client_bytes;
}

/** True when `mount` output shows /vendor mounted read-write. */
export function vendorIsRw(mountOut: string): boolean {
  const opts = vendorOptions(mountOut);
  return opts !== null && /(?:^|,)rw(?:,|$)/.test(opts.trim());
}

/** True when `mount` output shows /vendor mounted read-only. */
export function vendorIsRo(mountOut: string): boolean {
  const opts = vendorOptions(mountOut);
  return opts !== null && /(?:^|,)ro(?:,|$)/.test(opts.trim());
}

async function remount(dev: Device, how: "rw" | "ro"): Promise<void> {
  const r = await dev.sh(`mount -o remount,${how} /vendor`);
  if (r.code !== 0) throw new Error(`remount /vendor ${how} failed (${r.code}): ${r.out.trim().slice(-200)}`);
  const m = await dev.sh("mount");
  if (m.code !== 0) throw new Error(`mount failed (${m.code}): ${m.out.trim().slice(-200)}`);
  if (how === "rw" ? !vendorIsRw(m.out) : !vendorIsRo(m.out))
    throw new Error(`/vendor did not remount ${how}: ${m.out.split("\n").find((l) => / \/vendor /.test(l)) ?? "not mounted"}`);
}

/**
 * Push flat files into /vendor. `runService` executes one command in dji_services. Always tries to
 * remount /vendor ro again, on success and on failure. Each file is read back through su and compared
 * with the host bytes before continuing.
 */
export async function pushVendorFiles(
  dev: Device,
  fw: FirmwareInfo,
  files: VendorFile[],
  runService: ServiceRunner,
  log: (s: string) => void = () => {},
  opts: { pushed?: (i: number) => void } = {},
): Promise<void> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) throw new Error(`${fw.platform} does not use the flat /vendor layout`);
  if (!fw.blackbox) throw new Error(`${fw.platform} has no dji_services channel`);
  for (const f of files) {
    flatVendorPath(f.dest);
    if (f.mode !== undefined) checkMode(f.mode);
  }
  if (!files.length) return;

  log("remounting /vendor read-write…");
  let failed: unknown;
  try {
    await remount(dev, "rw");
    for (const [i, f] of files.entries()) {
      const { stage, tmp } = uniqueStagePaths(cfg.stage_dir, f.dest);
      const mode = f.mode ?? "0644";
      log(`staging ${f.dest} (${f.data.length} B) at ${stage}`);
      await pushFile(dev, stage, f.data);
      log(`dji_services: installing ${f.dest}`);
      const scmd = serviceInstallCommand(stage, f.dest, mode, tmp);
      if (!serviceCommandFits(scmd, fw.blackbox))
        throw new Error(`service command for ${f.dest} exceeds the ${fw.blackbox.max_client_bytes}-byte blackbox limit (${serviceCommandBytes(scmd, fw.blackbox)} B)`);
      try {
        await runService(scmd);
      } finally {
        await dev.sh(`rm -f ${shq(stage)}`).catch(() => undefined);
      }
      const got = await dev.pull(f.dest);
      if (!sameBytes(got, f.data))
        throw new Error(`verification failed for ${f.dest}: device has ${got.length} B, host ${f.data.length} B`);
      opts.pushed?.(i);
    }
  } catch (e) {
    failed = e;
  }
  try {
    await remount(dev, "ro");
  } catch (e) {
    if (failed) throw failed;
    // All files are pushed and read back verified; a failed read-only remount leaves
    // them intact. A file still held open by a running process can keep /vendor rw
    // until the next power-cycle; warn, do not fail the install over it (the goggles
    // boot with /vendor ro again).
    log(`warning: /vendor stays read-write: ${(e as Error).message}; power-cycle the goggles to mount it read-only again`);
  }
  if (failed) throw failed;
  log(`/vendor: installed ${files.length} flat file(s), verified`);
}

/** Remove files from /vendor through dji_services (su remount rw, dji_services rm, su check gone, ro). */
export async function removeVendorFiles(
  dev: Device,
  fw: FirmwareInfo,
  dests: string[],
  runService: ServiceRunner,
  log: (s: string) => void = () => {},
): Promise<void> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) throw new Error(`${fw.platform} does not use the flat /vendor layout`);
  if (!fw.blackbox) throw new Error(`${fw.platform} has no dji_services channel`);
  for (const d of dests) if (!/^\/vendor\/\.tg_[0-9a-f]+$/.test(d)) flatVendorPath(d);   // or a cut-off push's temporary file
  if (!dests.length) return;
  log("remounting /vendor read-write…");
  let failed: unknown;
  try {
    await remount(dev, "rw");
    for (const dest of dests) {
      log(`dji_services: removing ${dest}`);
      const rcmd = `rm -f ${shq(dest)} && sync`;
      if (!serviceCommandFits(rcmd, fw.blackbox))
        throw new Error(`service command for ${dest} exceeds the ${fw.blackbox.max_client_bytes}-byte blackbox limit`);
      await runService(rcmd);
      const t = await dev.sh(`test ! -e ${shq(dest)}`);
      if (t.code !== 0) throw new Error(`verification failed: ${dest} still exists`);
    }
  } catch (e) {
    failed = e;
  }
  try {
    await remount(dev, "ro");
  } catch (e) {
    if (failed) throw failed;
    // same as pushVendorFiles: the removals are verified gone; rw until a power-cycle
    log(`warning: /vendor stays read-write: ${(e as Error).message}; power-cycle the goggles to mount it read-only again`);
  }
  if (failed) throw failed;
  log(`/vendor: removed ${dests.length} file(s)`);
}
