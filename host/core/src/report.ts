// The support report: everything the goggles log, unfiltered, in one JSON file. The web app's
// "Copy report"/"Download report" and `tg logs --report` write it, through the control protocol.
// No serial numbers: status and the logs carry none, and nothing here reads DJI's identity files.
import { devPath, device } from "./contract.ts";
import type { LinkGoggles } from "./goggles.ts";
import type { TgdStatus } from "./tgd.ts";

export interface Report {
  report: 1;
  created: string;
  /** who made it: "web 0.1.0 (abc123)", "tg 0.1.0" */
  client: string;
  /** the host's browser and OS families (reportEnvironment), or Node's platform for tg */
  platform?: string;
  firmware: string | null;
  selinux: string;
  status: TgdStatus | null;
  /** every log the platform keeps, whole, every level; rotated copies included */
  logs: Record<string, string>;
  /** the host's own log (the browser's USB/ADB steps), when the caller has one; no serial numbers */
  host?: string[];
}

/** Both rotations of tinkerglass.log (tgd caps each at the contract's log_bytes, so "all" fits). */
const ALL_LINES = Math.ceil((2 * device.limits.log_bytes) / 40);

const text = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : "");

export async function collectReport(g: LinkGoggles, o: { client: string; platform?: string; firmware: string | null; status: TgdStatus | null; host?: string[] }): Promise<Report> {
  const logs: Record<string, string> = { "tinkerglass.log": await g.log(ALL_LINES).catch((e) => `(unreadable: ${e})`) };
  const files = [
    ...["pcdisplay", "screencast"].flatMap((mod) => {
      const bridge = devPath("run", `${mod}/${device.files.bridge_log}`);
      return [`${bridge}.1`, bridge];
    }),
    ...["last_crash", "last_boot"].map((f) => devPath("state", f)),
  ];
  for (const p of files) {
    const t = text(await g.readFile(p).catch(() => null));
    if (t) logs[p.split("/").slice(-2).join("/")] = t;
  }
  const enforce = text(await g.readFile("/sys/fs/selinux/enforce").catch(() => null)).trim();
  return {
    report: 1,
    created: new Date().toISOString(),
    client: o.client,
    platform: o.platform,
    firmware: o.firmware,
    selinux: enforce === "0" ? "Permissive" : enforce === "1" ? "Enforcing" : "unknown",
    status: o.status,
    logs,
    host: o.host,
  };
}
