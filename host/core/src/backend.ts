// How tinkerglass is installed, started and removed on the connected goggles. The two layouts differ
// in that, so each has a backend, picked here once from the firmware contract:
//   versioned (Goggles 3)  install.ts: requests of the control protocol; tgd swaps
//                          /vendor/tinkerglass/v<version>-<id>
//   flat (Goggles N3)      flatbackend.ts: the host writes flat files into /vendor, SELinux stays
//                          enforcing
// Everything else (status, settings, files, logs, stop, reboot) is the same on both and goes to the
// goggles through LinkGoggles. Hosts (`tg`, the web app) ask a backend, and whether it has a part;
// only backends look at the layout (host/core/test/backend.test.ts checks that).
import type { Bundle } from "./bundle.ts";
import { platformName, type FirmwareInfo } from "./contract.ts";
import { flatBackend } from "./flatbackend.ts";
import type { LinkGoggles } from "./goggles.ts";
import { install, reloadSession, setBootMode, startSession, uninstall, type BootMode, type InstallOpts, type InstallResult, type SessionOpts, type SessionResult } from "./install.ts";
import type { Selection } from "./plan.ts";
import type { TgdStatus } from "./tgd.ts";
import type { ServiceRunner } from "./vendorpush.ts";

/** The goggles' dji_services command channel, open for one operation. */
export interface ServiceChannel {
  run: ServiceRunner;
  close: () => Promise<void>;
}

export interface HostOpts {
  /** opens the service channel; called only by a backend that works through it */
  service?: () => Promise<ServiceChannel>;
}

/** What only some goggles have. */
export interface BackendParts {
  /** an install into RAM (`target: "ram"`), a try that a restart undoes */
  readonly ram: boolean;
  /** the tinkerglass USB mode (link interfaces, streams) */
  readonly usbMode: boolean;
  /** the version before, to swap back to */
  readonly rollback: boolean;
}

export interface Backend extends BackendParts {
  install(g: LinkGoggles, bundle: Bundle, sel: Selection, opts: InstallOpts & HostOpts): Promise<InstallResult>;
  uninstall(g: LinkGoggles, purge: boolean, o: SessionOpts & HostOpts): Promise<{ left: number | null; status: TgdStatus | null }>;
  start(g: LinkGoggles, o: SessionOpts & HostOpts): Promise<SessionResult>;
  /** apply changed settings: the running UI again, without more of a restart than needed */
  reload(g: LinkGoggles, o: SessionOpts & HostOpts): Promise<SessionResult>;
  /** what happened, as a line for people */
  setBootMode(g: LinkGoggles, mode: BootMode, o: Pick<SessionOpts, "detail"> & HostOpts): Promise<string>;
}

const versionedBackend: Backend = {
  ram: true, usbMode: true, rollback: true,
  install, uninstall,
  start: startSession,
  reload: (g, o) => reloadSession(g, o),
  setBootMode: (g, mode, o) => setBootMode(g, mode, o.detail),
};

/** The backend for this firmware; the versioned one while the firmware is not known. */
export const backendOf = (fw: FirmwareInfo | null | undefined): Backend =>
  fw?.installLayout === "vendor_flat" ? flatBackend(fw) : versionedBackend;

/** Throws, naming the goggles, when they do not have what a command is about. */
export function requirePart(fw: FirmwareInfo | null | undefined, part: keyof BackendParts, what: string): void {
  if (!backendOf(fw)[part]) throw new Error(`${what} is not available on the ${platformName(fw?.platform ?? "")}`);
}
