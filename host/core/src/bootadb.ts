// Provisioning of /data/dji/tg-adb.sh on a fresh Goggles N3 (fw 01.00.0900) over the
// dji_blackbox service channel, before the one allowed ADB command runs it. The channel
// executes each command twice (DUML retransmit) and only reports system()'s exit code, so
// every command is idempotent: lines go through a grep-guard into a temporary file, which is
// moved into place only when complete. The file has our own name: N3 ROOT and OpenDJI keep a
// /data/dji/boot-adb.sh that exits 0 without switching USB when it is switched off, ran in this
// boot already or the goggles have been on for long. It is neither run nor touched.
// Pure command planning over a ServiceRunner (unit-testable).
// Script per the OpenDJI/analog-n3 findings (TamairNV/analog-n3, findings/root-and-security):
// free port 5037, root seclabel, then the USB composition through a `none` phase — a direct
// switch to the adb composition does not rebind the gadget (verified on real hardware).
import type { ServiceRunner } from "./vendorpush.ts";

export const BOOT_ADB_FILE = "/data/dji/tg-adb.sh";
export const BOOT_ADB_TMP = `${BOOT_ADB_FILE}.tmp`;

export const BOOT_ADB_SCRIPT = [
  "#!/system/bin/sh",
  "/system/bin/adb kill-server",
  "setprop service.adb.root 1",
  "setprop sys.usb.config none",
  "sleep 1",
  "setprop sys.usb.config rndis,mass_storage,bulk,acm,adb",
];

function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** The idempotent command that appends `line` to the file unless it is already there. */
export function bootAdbLineCommand(file: string, line: string): string {
  return `grep -qxF ${shq(line)} ${shq(file)} 2>/dev/null || echo ${shq(line)} >> ${shq(file)}`;
}

/** All commands that write the script's lines, in order. */
export function bootAdbProvisionCommands(file: string = BOOT_ADB_TMP): string[] {
  return BOOT_ADB_SCRIPT.map((line) => bootAdbLineCommand(file, line));
}

/** Moves the complete temporary file into place; exits 0 exactly when the script is there
 *  (also on the channel's second execution), and never replaces an existing one. The lines are
 *  counted with wc: the N3's grep matches nothing with an empty pattern (`grep -c ''` is 0). */
export function bootAdbCommitCommand(file: string = BOOT_ADB_FILE, tmp: string = BOOT_ADB_TMP): string {
  return `[ -f ${file} ] || { [ "$(wc -l < ${tmp})" -eq ${BOOT_ADB_SCRIPT.length} ] && mv ${tmp} ${file}; }`;
}

/** A command's raw status byte (0x00 = exit 0, 0xe8 = non-zero), null without an answer. */
export type ServiceQuery = (cmd: string) => Promise<number | null>;

const statusText = (st: number | null) => st === null ? "no reply" : `status 0x${st.toString(16)}`;

/** Make sure /data/dji/tg-adb.sh exists before the allowed ADB command runs it; returns
 *  whether it had to be written. Only an explicit "no such file" starts the writing. */
export async function provisionBootAdb(
  run: ServiceRunner, query: ServiceQuery, log: (s: string) => void = () => {},
): Promise<{ provisioned: boolean }> {
  const found = await query(`test -f ${BOOT_ADB_FILE}`);
  if (found === 0x00) return { provisioned: false };
  if (found !== 0xe8)
    throw new Error(`could not check for ${BOOT_ADB_FILE} on the goggles (${statusText(found)}); wait a few seconds and try again`);
  log(`no ${BOOT_ADB_FILE} yet: writing it over dji_services…`);
  for (const c of bootAdbProvisionCommands()) await run(c);
  const done = await query(bootAdbCommitCommand());
  if (done !== 0x00) {
    // an incomplete or foreign temporary file would fail every later attempt too
    if (done === 0xe8) await run(`rm -f ${BOOT_ADB_TMP}`).catch(() => undefined);
    throw new Error(`could not write ${BOOT_ADB_FILE} on the goggles (${statusText(done)})`);
  }
  log(`${BOOT_ADB_FILE} written`);
  return { provisioned: true };
}
