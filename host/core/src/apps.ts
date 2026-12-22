// Starting a mod's app (a menu entry) from a host: a launch request (device/sdk/tg_request.h)
// that core.menu takes and starts exactly as a tap does, in the UI's SELinux domain and
// environment (an app started from the ADB shell runs as `su`, with the shell's).
import { device, devPath } from "./contract.ts";
import { shq, sleep, type Device } from "./device.ts";

/** Start the app of menu entry or mod `name` with `args` after the entry's own. Resolves once
 *  core.menu has taken the request; throws when no session picks it up. */
export async function launchApp(dev: Device, name: string, args: string[] = [], timeoutMs = 2000): Promise<void> {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`not an app name: ${name}`);
  const line = [name, ...args].join(" ");
  if (/[\n\r]/.test(line)) throw new Error("app arguments contain a line break");
  // a name of its own, written as .<name> and renamed: core.menu never reads half a request and
  // no request replaces another
  const req = devPath("run", `${device.files.launch}host-${Date.now()}-${Math.floor(Math.random() * 1e9)}`);
  const aside = req.replace(/[^/]+$/, (base) => `.${base}`);
  const wrote = await dev.sh(`printf '%s\\n' ${shq(line)} > ${shq(aside)} && mv ${shq(aside)} ${shq(req)}`);
  if (wrote.code !== 0)
    throw new Error(`could not write the launch request (${device.paths.run} missing or not writable): ${wrote.out.trim().slice(-160)}`);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await sleep(100);
    if ((await dev.sh(`[ -e ${shq(req)} ]`)).code !== 0) return;
  }
  // withdrawn only while it is still there: a request core.menu took meanwhile counts
  if ((await dev.sh(`rm ${shq(req)} 2>/dev/null`)).code !== 0) return;
  throw new Error("the mods are not running (nothing took the launch request): start them first (tg start, or the web app)");
}
