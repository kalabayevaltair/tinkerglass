// `tg network`: the network mod's settings from the command line, checked as the goggles' program checks them
// (mods/network/web/settings.ts); the password is shown only when asked for.
import { Option, type Command } from "commander";
import { allowEmpty } from "./registry.ts";
import { AP_ADDRESS, apChannel, bandOf, BANDS, CHANNELS_5G, FALLBACK_COUNTRY, FIELDS, fromConfig, invalid, LIMITS, MODES, problems, pskState, type Band, type Field, type Mode, type Network } from "../../../mods/network/web/settings.ts";

/** The settings the command line gives, by field. */
export type NetworkFlags = Partial<Record<Field, string>>;

const FIELD_HELP: Record<Field, string> = {
  mode: `${MODES.join(" or ")}`,
  ssid: "name of the Wi-Fi network to join",
  psk: "password of the network to join (empty: an open network)",
  ap_ssid: "name of the goggles' hotspot",
  ap_psk: "password of the hotspot (empty: an open network)",
  hotspot_5g: "on or off",
  channel: `hotspot channel on 2.4 GHz, ${LIMITS.channelMin}..${LIMITS.channelMax}`,
  channel_5g: `hotspot channel on 5 GHz, ${CHANNELS_5G.join(", ")}, or off`,
  band: BANDS.join(", "),
  country: "two-letter country code of the 5 GHz hotspot",
};

/** One option for each setting; their values are checked by `networkChanges`. */
export function networkOptions(c: Command): Command {
  for (const f of FIELDS) {
    const o = new Option(`--${f} <value>`, FIELD_HELP[f]);
    c.addOption(invalid(f, "") === null ? allowEmpty(o) : o);   // an empty password is an open network
  }
  return c;
}

/** The settings the options change, checked. */
export function networkChanges(flags: NetworkFlags): Partial<Network> {
  const out: Partial<Network> = {};
  for (const field of FIELDS) {
    const v = flags[field];
    if (v === undefined) continue;
    if (field === "channel_5g" && v === "off") {
      if (flags.hotspot_5g !== undefined && out.hotspot_5g) throw new Error("--channel_5g=off conflicts with --hotspot_5g=on");
      out.hotspot_5g = false;
      continue;
    }
    const why = invalid(field, v);
    if (why) throw new Error(`--${field} ${why}`);
    switch (field) {
      case "mode": out.mode = v as Mode; break;
      case "band": out.band = bandOf(v)!; break;
      case "channel": out.channel = Number(v); break;
      case "hotspot_5g": out.hotspot_5g = ["1", "on", "true"].includes(v); break;
      case "channel_5g": out.channel_5g = v; out.hotspot_5g ??= true; break;
      default: out[field] = v;
    }
  }
  return out;
}

/** The installed network mod's settings; the goggles answer an empty set for a mod they do not have. */
export function installedNetwork(config: Record<string, string>): Network {
  if (!Object.keys(config).length) throw new Error("the tinkerglass on the goggles has no network mod: install a build with it");
  return fromConfig(config);
}

const MODE: Record<Mode, string> = {
  hotspot: "hotspot: the goggles' own Wi-Fi hotspot",
  join: "join: the goggles join a Wi-Fi network",
};
const BAND: Record<Band, string> = {
  both: "both: 2.4 and 5 GHz, any channel",
  "5low": "5low: 5 GHz channels 36 to 48 only (for flying a DJI O3)",
  "5": "5: 5 GHz below 5.725 GHz",
  "24": "24: 2.4 GHz only",
};
const PSK = { default: "the public default: change it (--ap_psk=PASSWORD)", open: "none: an open network", set: "set (--show-psk shows it)" };

/** Human lines; the password only with `showPsk`. */
export function networkText(n: Network, showPsk: boolean): string {
  const lines = [
    `mode:      ${MODE[n.mode]}`,
    `join:      ${n.ssid || "(not set: --ssid=NAME)"}`,
    `join pass: ${showPsk ? (n.psk || "(none)") : n.psk ? "set" : "none"}`,
    `hotspot:   ${n.ap_ssid}`,
    `hot. pass: ${showPsk ? (n.ap_psk || "(none: an open network)") : PSK[pskState(n.ap_psk)]}`,
    `channel:   ${apChannel(n)} (${n.hotspot_5g ? "5 GHz, --channel_5g" : "2.4 GHz, --channel"}, hotspot only)`,
    `band:      ${BAND[n.band]}`,
    `country:   ${n.country || FALLBACK_COUNTRY} (5 GHz hotspot; --country=CC overrides)`,
  ];
  lines.push(`address:   ${n.mode === "hotspot" ? AP_ADDRESS : "given by the network's DHCP"}`);
  for (const [f, why] of Object.entries(problems(n))) lines.push(`warning: the network program refuses the stored --${f}: it ${why}`);
  lines.push(
    "The More → tinkerglass → Mods → Network switch starts or stops the link (the mode only picks which); More → tinkerglass → Mods → Screen Cast uses it while it is up, else USB. A change of mode or settings in use applies at once.",
    "watch:     tg screencast (USB); on the network start it with tg screencast --serve, then use --discover or --host=ADDRESS (no password: anyone on that network can watch)",
  );
  return lines.join("\n");
}

/** For --json: the password's state, its value only with `showPsk`. */
export function networkJson(n: Network, showPsk: boolean) {
  const { psk, ap_psk, ...rest } = n;
  return { ...rest, pskState: pskState(ap_psk), ...(showPsk ? { psk, ap_psk } : {}), address: n.mode === "hotspot" ? AP_ADDRESS : null, problems: problems(n) };
}
