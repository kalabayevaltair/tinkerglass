// The firmware warning: shown on every page while connected goggles run a firmware other than
// the tested one (untested, or not known at all), however the connection came about.
import { platformName, type FirmwareInfo } from "#core/contract.ts";
import { installsEnforcing } from "#core/selinux.ts";

export interface FirmwareWarning {
  title: string;
  body: string;
}

export function firmwareWarning(fw: FirmwareInfo | null, connected: boolean): FirmwareWarning | null {
  if (!connected || !fw || fw.status === "supported") return null;
  const flat = installsEnforcing(fw)
    ? ` Support for the ${platformName(fw.platform)} is experimental.` : "";
  return {
    title: fw.version ? `Untested firmware ${fw.version}` : "Unknown firmware",
    body: (fw.latest
      ? `tinkerglass is tested on firmware ${fw.latest} only. Mods may crash the goggles' menu (it comes back by itself) ` +
        `or not work at all. Updating the goggles to ${fw.latest} with DJI Fly is the safe choice.`
      : `tinkerglass has no fully tested firmware for the ${platformName(fw.platform)} yet. Mods may crash the goggles' menu (it comes back by itself) ` +
        `or not work at all.`) + flat,
  };
}
