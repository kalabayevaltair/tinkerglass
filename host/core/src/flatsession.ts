// tgd in the session's domain on the flat layout (Goggles N3). The host's server runs in the ADB
// shell's domain, which can't enter that one while SELinux is enforcing: a start and everything that
// writes /cache goes to the tgd in /vendor through dji_services' command channel.
import { device, devPath, type FlatInstallConfig } from "./contract.ts";
import { shOk, shq, sleep, type Device } from "./device.ts";
import { flatBinName } from "./flat.ts";
import type { ServiceRunner } from "./vendorpush.ts";

export const domainTgdFallback = `${device.paths.shell_tmp}/tinkerglass-host.out`;

/** Runs `tgd <args>` there and returns the line it prints; throws with that line when it fails. The
 *  channel answers with a status only and runs a command twice, so the output comes back in a file
 *  that appears complete, tgd's exit code last. It is in our run folder, or where that is missing
 *  (an install cut short, or an uninstall that removed it) in the ADB shell's: the shell would not run
 *  tgd at all when it cannot open the file. */
export async function domainTgd(dev: Device, cfg: FlatInstallConfig, run: ServiceRunner, args: string): Promise<string> {
  const ours = (await dev.sh(`test -d ${shq(device.paths.run)}`)).code === 0;
  const bin = flatBinName(device.files.tgd, cfg), out = ours ? devPath("run", "host.out") : domainTgdFallback;
  await shOk(dev, `rm -f ${shq(out)}`);
  await run(`(${bin} ${args}; echo $?) </dev/null > ${out}.$$ 2>&1; mv -f ${out}.$$ ${out}`);
  for (let i = 0; i < 20; i++) {
    const r = await dev.sh(`cat ${shq(out)} 2>/dev/null`);
    if (r.code === 0) {
      const lines = r.out.trim().split("\n"), code = lines.pop(), said = lines.at(-1) ?? "";
      if (code !== "0") throw new Error(said || `tgd ${args.split(" ")[0]} failed (exit ${code})`);
      return said;
    }
    await sleep(250);
  }
  throw new Error(`tgd ${args.split(" ")[0]}: no answer from dji_services`);
}

/** Test builds of 2026-12 started the mods with a shell launcher that had its state here. Ends its
 *  session and forgets it, as an install would replace files in use; true when start at power-on
 *  was on in it. */
const OLD_LAUNCHER = "/data/local/tmp/tg";
export async function endOldLauncher(dev: Device, log: (s: string) => void): Promise<boolean> {
  if ((await dev.sh(`test -d ${OLD_LAUNCHER}`)).code !== 0) return false;
  log("ending the launcher of an older test build…");
  const armed = (await dev.sh(`test -e ${OLD_LAUNCHER}/BOOT`)).code === 0;
  await dev.sh(`cd ${OLD_LAUNCHER} && [ -e launch.lock ] && touch stop && n=0 && while [ -e launch.lock ] && [ $n -lt 45 ]; do sleep 1; n=$((n+1)); done`);
  await shOk(dev, `rm -rf ${OLD_LAUNCHER}`);
  return armed;
}
