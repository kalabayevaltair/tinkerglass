// tgd's status as hosts use it: the control protocol's TgdStatus (core.link fills it the way
// `tgd status` does), with null for "none". Every change a host makes goes through core.link too,
// which runs tgd on the goggles (link.ts); tgd itself prints text for people in an ADB shell.
import { ModKind, type LoaderHealth, type SessionInfo, type TgdStatus as LinkTgdStatus } from "./gen/tinkerglass-control.ts";

export interface TgdStatus {
  ok: true;
  tgd: string;
  installed: boolean;
  version?: string;
  dir?: string;
  index_error?: string;
  mods?: { id: string; version: string; kind: "core" | "mod" }[];
  other_versions: string[];
  boot_start_installed: boolean;
  /** the /cache trigger is planted for the next boot; null: not readable for the server (goggles
   *  that stay enforcing) */
  boot_trigger: boolean | null;
  armed: boolean;
  disabled: boolean;
  attempts: number;
  attempts_max: number;
  build: { current: string; installed: string | null };
  last_boot: string | null;
  last_crash: string | null;
  /** run/session and the loader's run/health; null while no session runs */
  session: { running: boolean; info: SessionInfo | null; health: LoaderHealth | null };
  stock_ui: string;
  vendor_ro: boolean | null;
  /** RAM try mounted over the vendor root */
  ram: boolean;
  /** first problem in the directory tree (read-only check), null when fine */
  tree: string | null;
  /** tinkerglass USB mode (two link interfaces of its own; ADB without DUML):
   * enabled = the setting, applied at boot start; active = the goggles are in it now;
   * restart = init still has a boot.rc of another USB layout (an update without a restart): no
   * switch until the goggles restart. */
  usb: { enabled: boolean; active: boolean; restart: boolean };
  /** the goggles' own battery, from the pack's MCU report (the log line dji_sys keeps);
   * null while no report was read. `temp_c10`: tenths of °C */
  battery: { soc: number; charging: boolean; temp_c10: number } | null;
}

/** The control link's TgdStatus in the hosts' shape (null for none). */
export function fromLink(s: LinkTgdStatus): TgdStatus {
  const opt = (v = "") => v || null;
  return {
    ok: true,
    tgd: s.tgd,
    installed: s.installed,
    ...(s.installed
      ? { version: s.version, dir: s.dir, mods: s.mods.map((m) => ({ id: m.id, version: m.version, kind: m.kind === ModKind.CORE ? "core" : "mod" })) }
      : s.indexError ? { index_error: s.indexError } : {}),
    tree: opt(s.tree),
    ram: s.ram,
    other_versions: s.otherVersions,
    boot_start_installed: s.bootStartInstalled,
    boot_trigger: s.bootTrigger ?? null,
    armed: s.armed,
    disabled: s.disabled,
    attempts: s.attempts,
    attempts_max: s.attemptsMax,
    usb: { enabled: !!s.usb?.enabled, active: !!s.usb?.active, restart: !!s.usb?.restart },
    build: { current: s.build?.current ?? "", installed: opt(s.build?.installed) },
    last_boot: opt(s.lastBoot),
    last_crash: opt(s.lastCrash),
    battery: s.battery ? { soc: s.battery.soc, charging: s.battery.charging, temp_c10: s.battery.tempC10 } : null,
    session: { running: !!s.session?.running, info: s.session?.info ?? null, health: s.session?.health ?? null },
    stock_ui: s.stockUi,
    vendor_ro: s.vendorRo ?? null,
  };
}

export const isHealthy = (s: TgdStatus | null) => !!s?.session.running && !!s.session.info?.healthy;

/** The module the last crash points at, from "…; suspect=<id>; …" */
export function suspect(s: TgdStatus | null): string | null {
  const m = s?.last_crash?.match(/suspect=([A-Za-z0-9._-]+)/);
  return m && m[1] !== "unknown" ? m[1] : null;
}
