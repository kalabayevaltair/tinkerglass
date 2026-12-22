// What the web app and `tg` ask of the goggles (status, settings, files, logs, memory, storage,
// changes and developer tools), always through the control protocol: on a link interface of the
// tinkerglass USB mode, or over ADB from the host's own server (adblink.ts).
import { device as contract, devPath } from "./contract.ts";
import type { Device, ShellResult } from "./device.ts";
import { Code, FILE_CHUNK, LinkError, READ_MAX, settings, type ControlLink } from "./link.ts";
import { parseMeminfo, storageDisks, type SystemInfo } from "./sysinfo.ts";
import { fromLink, type TgdStatus } from "./tgd.ts";
export interface SetResult {
  /** every setting of the mod, as stored (checked against the schema, defaults filled in) */
  config: Record<string, string>;
  /** a changed setting is not live: the UI shows it after a reload */
  reload: boolean;
  /** the goggles started that reload (asked for with `apply`; false when the request failed) */
  reloading: boolean;
}

export interface Goggles {
  /** the transport: a link interface of the USB mode, or the host's server over ADB */
  readonly via: "usb" | "adb";
  /** tgd's status; null when tinkerglass is not installed (nothing, not even a broken index) */
  status(): Promise<TgdStatus | null>;
  /** every setting of a mod, defaults filled in ({} for a mod without settings) */
  getConfig(mod: string): Promise<Record<string, string>>;
  /** change some settings; the goggles check them against the installed schema. `apply` (the
   *  default): a changed setting that is not live reloads the running session's UI right away */
  setConfig(mod: string, values: Record<string, string>, apply?: boolean): Promise<SetResult>;
  /** a whole file, null when there is none */
  readFile(path: string, limit?: number): Promise<Uint8Array | null>;
  /** a whole file, replaced at once (never half written); not below /system or /vendor */
  writeFile(path: string, data: Uint8Array): Promise<void>;
  removeFile(path: string): Promise<void>;
  /** the last `lines` lines of a text file ("" when there is none) */
  tail(path: string, lines: number): Promise<string>;
  /** the last `lines` lines of tinkerglass' log */
  log(lines: number): Promise<string>;
  systemInfo(): Promise<SystemInfo>;
}

const LOG = `${contract.paths.log}/${contract.files.log}`;

/** The last `lines` lines of text (a power cut can leave NUL bytes in a log: dropped). */
function lastLines(text: string, lines: number): string {
  const all = text.replace(/\0/g, "").split("\n");
  if (all.at(-1) === "") all.pop();
  return all.slice(-lines).join("\n");
}

/** The goggles through a control link: either transport, the same requests. */
export class LinkGoggles implements Goggles {
  readonly via: "usb" | "adb";
  readonly link: ControlLink;
  constructor(link: ControlLink, via: "usb" | "adb") { this.link = link; this.via = via; }

  async status(): Promise<TgdStatus | null> {
    const s = await this.link.status();
    if (!s.tgdStatus) throw new Error("tgd did not report its status");
    const j = fromLink(s.tgdStatus);
    return j.installed || j.index_error ? j : null;
  }

  async getConfig(mod: string) {
    try {
      return settings((await this.link.getConfig(mod)).mods.find((m) => m.mod === mod)?.values ?? []);
    } catch (e) {
      if (e instanceof LinkError && e.code === Code.NOT_FOUND) return {};
      throw e;
    }
  }

  async setConfig(mod: string, values: Record<string, string>, apply = true): Promise<SetResult> {
    const r = await this.link.setConfig(mod, values, apply);
    return { config: { ...(await this.getConfig(mod)), ...settings(r.values) }, reload: r.reloadNeeded, reloading: r.reloading };
  }

  readFile(path: string, limit?: number) { return this.link.readWhole(path, limit); }
  writeFile(path: string, data: Uint8Array) { return this.link.writeFile(path, data); }
  removeFile(path: string) { return this.link.removeFile(path); }

  /** reads backwards from the end, piece by piece, until there are enough lines */
  async tail(path: string, lines: number): Promise<string> {
    const last = await this.link.readFile(path, -FILE_CHUNK);
    if (!last.exists) return "";
    const parts = [last.data];
    let start = last.offset;
    const newlines = () => parts.reduce((n, p) => n + p.filter((b) => b === 10).length, 0);
    while (start > 0 && newlines() <= lines) {
      const off = Math.max(0, start - FILE_CHUNK);
      parts.unshift((await this.link.readFile(path, off, start - off)).data);
      start = off;
    }
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    return lastLines(new TextDecoder().decode(all), lines);
  }

  async log(lines: number): Promise<string> {
    // the log rotates into <log>.1: the older part first
    const cur = await this.tail(LOG, lines);
    const have = cur ? cur.split("\n").length : 0;
    const old = have < lines ? await this.tail(`${LOG}.1`, lines - have) : "";
    return [old, cur].filter(Boolean).join("\n");
  }

  async systemInfo(): Promise<SystemInfo> {
    const mem = await this.link.readWhole("/proc/meminfo", 64 * 1024);
    const mounts = await this.link.diskUsage();
    const disks = mounts.map((m) => ({ device: m.device, mount: m.path, totalKb: m.totalKb, usedKb: m.usedKb, freeKb: m.availKb }));
    return { memory: parseMeminfo(mem ? new TextDecoder().decode(mem) : ""), disks: storageDisks(disks) };
  }

  /** A `Device` view backed by this link (ShellExec + ReadFile + WriteFile), so screenshots, keys,
   *  UI automation and file pulls run identically over the USB link and ADB. */
  device(reconnect?: () => Promise<LinkGoggles>): LinkDevice {
    return new LinkDevice(this, reconnect);
  }
}

export class LinkDevice implements Device {
  private g: LinkGoggles;
  private relink?: () => Promise<LinkGoggles>;
  constructor(g: LinkGoggles, reconnect?: () => Promise<LinkGoggles>) {
    this.g = g;
    this.relink = reconnect;
  }
  get label() { return this.g.via === "usb" ? "USB link" : "ADB control link"; }
  get goggles() { return this.g; }
  sh(cmd: string): Promise<ShellResult> { return this.g.link.shellExec(cmd); }
  push(path: string, data: Uint8Array): Promise<void> { return this.g.writeFile(path, data); }
  async pull(path: string): Promise<Uint8Array> {
    const b = await this.g.readFile(path, READ_MAX + 1);
    if (!b) throw new Error(`no such file: ${path}`);
    if (b.length > READ_MAX) throw new Error(`${path} is larger than ${READ_MAX >> 20} MiB: not pulled`);
    return b;
  }
  async reconnect(): Promise<void> {
    if (this.relink) this.g = await this.relink();
  }
}

/** A mod's data file on the goggles (data/<mod>/<file>). */
export const dataPath = (mod: string, file: string) => devPath("data", `${mod.replace(/^core\./, "")}/${file}`);

/** Joins a log history read after the Subscribe to its live lines. The server starts the live
 *  lines where the log ended when it took the Subscribe, so only lines written before the history
 *  read came both ways: a run of first live lines equal to the history's last lines. Live lines
 *  that could still be that run are held until it is decided; every other line, repeats included,
 *  is shown. */
export class LogJoin {
  private readonly history: string[];
  private held: string[] = [];
  /** history indexes where the held lines may start; null once decided */
  private starts: number[] | null;

  constructor(history: string[]) {
    this.history = history;
    this.starts = history.length ? history.map((_, i) => i) : null;
  }

  /** The lines to show now for one live line. */
  push(line: string): string[] {
    if (!this.starts) return [line];
    const n = this.held.length;
    this.starts = this.starts.filter((i) => this.history[i + n] === line);
    if (!this.starts.length) {
      this.starts = null;
      return [...this.held.splice(0), line];
    }
    this.held.push(line);
    // a run that reached the history's end is the overlap: dropped
    if (this.starts.some((i) => i + n + 1 === this.history.length)) {
      this.starts = null;
      this.held = [];
    }
    return [];
  }
}
