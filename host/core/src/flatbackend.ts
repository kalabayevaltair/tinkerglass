// The backend of the Goggles N3 (see backend.ts): SELinux stays enforcing there, so the host's server
// can't run tgd in the session's domain or write /vendor. The host writes the files itself, flat into
// /vendor through dji_services and the rest to /data/tinkerglass/current, and gives a start and the
// boot trigger to the tgd there (flatsession.ts). Everything else goes through the server.
import type { Backend, HostOpts } from "./backend.ts";
import { device, type FirmwareInfo } from "./contract.ts";
import { shq, shOk } from "./device.ts";
import { installFlat, readFlatSnapshot, rollbackFlat, sweepFlat, uninstallFlat } from "./flatinstall.ts";
import { domainTgd, endOldLauncher } from "./flatsession.ts";
import { bootUnconfirmed, Conn, reloadSession, setBootMode, type BootMode, type SessionOpts, type SessionResult } from "./install.ts";
import { makePlan } from "./plan.ts";
import { waitHealthy } from "./session.ts";
import { isHealthy, suspect, type TgdStatus } from "./tgd.ts";
import type { ServiceRunner } from "./vendorpush.ts";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Runs `fn` with the service channel open. */
async function withService<T>(o: HostOpts, what: string, fn: (run: ServiceRunner) => Promise<T>): Promise<T> {
  if (!o.service) throw new Error(`${what} needs the goggles' dji_services channel over USB`);
  const channel = await o.service();
  try { return await fn(channel.run); } finally { await channel.close(); }
}

/** Throws while the kill switch is on, before anything that runs is stopped: nothing would start again. */
function refuseKilled(s: TgdStatus | null): void {
  if (s?.disabled) throw new Error("the kill switch is on (start at power-on is set to never): turn it off first");
}

/** Throws when nothing is installed: there is no tgd the service channel could run. */
function needInstall(s: TgdStatus | null): void {
  if (!s) throw new Error("tinkerglass is not installed");
}

/** `c`'s connection as a Device: a root shell and files through the server. */
const dev = (c: Conn) => c.g.device();

async function stopRunning(c: Conn, log: (s: string) => void): Promise<void> {
  if (!(await c.status())?.session.running) return;
  log("stopping the running session…");
  await c.stop(log);
}

async function launch(c: Conn, fw: FirmwareInfo, run: ServiceRunner, o: SessionOpts, launched = () => {}): Promise<SessionResult> {
  o.log("starting the mods…");
  await c.live();
  await domainTgd(dev(c), fw.flat!, run, "start --detach");
  launched();
  const s = await waitHealthy(c.g, {
    log: o.log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running,
    reconnect: o.reconnect && (() => c.relink("health check")),
  });
  return { ok: isHealthy(s), status: s };
}

const PARTS = { ram: false, usbMode: false, rollback: false } as const;

/** Turns start at power-on on or off; no step in between opens anything (install.ts, setBootMode). */
async function arm(c: Conn, fw: FirmwareInfo, run: ServiceRunner, on: boolean): Promise<string> {
  const tgd = async (args: string) => domainTgd(dev(c), fw.flat!, run, args), never = !!(await c.status())?.disabled;
  if (!on) {
    const said = await tgd("disarm");
    if (never) await tgd("safe off");
    return said;
  }
  try {
    if (never) await tgd("safe off");
    return await tgd("arm");
  } catch (e) {
    if (never) await setBootMode(c.g, "never").catch(() => {});
    throw e;
  }
}

export const flatBackend = (fw: FirmwareInfo): Backend => {
  const start: Backend["start"] = async (g, o) => {
    const c = new Conn(g, o), s = await c.status();
    needInstall(s);
    refuseKilled(s);
    return withService(o, "starting the mods", async (run) => {
      await stopRunning(c, o.log);
      return launch(c, fw, run, o);
    });
  };

  return {
    ...PARTS,
    start,
    reload: (g, o) => reloadSession(g, o, () => start(g, o)),

    async setBootMode(g, mode: BootMode, o) {
      if (mode === "never") return setBootMode(g, mode, o.detail);
      if (mode === "on" && !fw.bootStart) throw new Error(`start at power-on is not possible on firmware ${fw.version ?? "unknown"}: ${fw.bootStartNote ?? "untested"}`);
      needInstall(await g.status());
      return withService(o, "changing start at power-on", (run) => arm(new Conn(g, { log: () => {}, ...o }), fw, run, mode === "on"));
    },

    async install(g, bundle, sel, opts) {
      const { log } = opts, selection = { mods: sel.mods, bootStart: false }, c = new Conn(g, opts);
      opts.step?.("check");
      const plan = await makePlan(bundle, selection, fw.version, fw.platform);
      if (opts.target === "ram") throw new Error("a RAM install is not supported on this firmware: it installs flat into /vendor");
      await opts.preflight?.();
      refuseKilled(await c.status());   // the start after the install would be refused
      return withService(opts, "installing", async (run) => {
        opts.step?.("prepare");
        const previous = await readFlatSnapshot(dev(c), fw, log);
        let written = false, wasArmed = false;
        const failed = async (error: string, more: object = {}) => ({ ok: false, plan, status: await c.status().catch(() => null), rolledBack: false, error, ...more });
        try {
          wasArmed = await endOldLauncher(dev(c), log);
          await stopRunning(c, log);
          opts.step?.("upload");
          log("installing flat into /vendor and /data (do not switch the goggles off until this step ends)…");
          await installFlat(dev(c), bundle, selection, fw, run, { log, progress: opts.progress });
          written = true;
          opts.written?.();
          await c.g.link.journal(`install ${plan.dir} (${plan.mods.map((m) => m.manifest.id).join(",")}) by ${opts.client ?? "host"}`);
          opts.step?.("start");
          const r = await launch(c, fw, run, opts, () => opts.step?.("health"));
          if (!r.ok) throw new Error(r.status?.last_crash ?? "it did not become healthy");
        } catch (e) {
          const who = written ? suspect(await c.status().catch(() => null)) : undefined;
          const why = `the new version ${written ? "did not start" : "could not be written"}${who ? ` (suspect: ${who})` : ""}: ${message(e)}`;
          log(why);
          if (!previous) {
            await stopRunning(c, log).catch(() => {});
            return failed(why, { suspect: who });
          }
          let rolledBack = false, rollbackError: string | undefined;
          try {
            log("returning to the previous version…");
            await stopRunning(c, log);
            await rollbackFlat(dev(c), fw, previous, run, log);
            rolledBack = true;
            if (!(await launch(c, fw, run, opts)).ok) throw new Error("not healthy");
          } catch (f) { log(rollbackError = `${rolledBack ? "the previous version is back, but did not start" : "returning to the previous version failed"}: ${message(f)}`); }
          return failed(rollbackError ? `${why}; ${rollbackError}` : why, { suspect: who, rolledBack, rollbackError });
        }
        opts.step?.("finish");
        // the new version runs: nothing from here on undoes the install
        await sweepFlat(dev(c), fw, run, log).catch((e: unknown) => log(`warning: files of an earlier version stay in /vendor: ${message(e)}`));
        let boot = (sel.bootStart || wasArmed) && fw.bootStart && (opts.bootStartWanted?.() ?? true);
        if (boot) await arm(c, fw, run, true).catch((e: unknown) => { boot = false; log(`warning: start at power-on stays off: ${message(e)}`); });
        if (!boot) await arm(c, fw, run, false).catch((e: unknown) => log(`warning: could not turn start at power-on off: ${message(e)}`));
        const st = await c.status().catch(() => null), unconfirmed = bootUnconfirmed(st, boot);
        if (unconfirmed) {
          const error = `${plan.dir} started healthy, but ${unconfirmed}`;
          log(error);
          return { ok: false, plan, status: st, rolledBack: false, error };
        }
        log(boot ? "start at power-on is on" : "start at power-on is off");
        log(`${plan.dir} is running and healthy`);
        return { ok: true, plan, status: st, rolledBack: false };
      });
    },

    async uninstall(g, purge, o) {
      const { log } = o, c = new Conn(g, o);
      return withService(o, "uninstalling", async (run) => {
        log(`${purge ? "removing tinkerglass, its settings and data" : "removing tinkerglass (settings and data are kept)"}: this writes /vendor, do not switch the goggles off until it ends…`);
        await endOldLauncher(dev(c), log);
        await stopRunning(c, log);
        const r = await uninstallFlat(dev(c), fw, run, { log });
        if (purge) await shOk(dev(c), `rm -rf ${shq(device.paths.data_root)}`);
        log(`removed ${r.removed.length} flat file(s); the stock UI is running`);
        return { left: null, status: await c.status().catch(() => null) };
      });
    },
  };
};
