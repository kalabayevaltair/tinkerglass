// The human answer of `tg status`: sections of labelled rows, what needs attention last. Colour only where asked for.
import { backendOf } from "../../core/src/backend.ts";
import { failedStarts } from "../../core/src/bootstart.ts";
import type { FirmwareInfo } from "../../core/src/contract.ts";
import { isHealthy, suspect, type TgdStatus } from "../../core/src/tgd.ts";

export interface StatusStyle {
  /** ANSI colours (a terminal that wants them) */
  color?: boolean;
  /** columns of the terminal */
  width?: number;
}

const LABEL = 12;
const INDENT = 2;

/** A terminal on stdout that shows colour and has not been asked to leave it out (https://no-color.org). */
export const terminalStyle = (): StatusStyle => ({
  color: !!process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb" || !!process.env.FORCE_COLOR,
  width: process.stdout.columns,
});

type Tone = "ok" | "warn" | "bad" | "off";

export function statusText(s: TgdStatus | null, fw: FirmwareInfo, style: StatusStyle = {}): string {
  const width = Math.min(Math.max(style.width ?? 100, 60), 120);
  const paint = (code: string, text: string) => (style.color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const bold = (t: string) => paint("1", t), dim = (t: string) => paint("2", t);
  const dot = (tone: Tone) => paint({ ok: "32", warn: "33", bad: "31", off: "2" }[tone], tone === "off" ? "○" : "●");
  const tag = (tone: Tone, text: string) => `${dot(tone)} ${text}`;

  const lines: string[] = [];
  const section = (title: string) => {
    const head = `── ${title} `;
    lines.push("", dim(head + "─".repeat(Math.max(0, width - head.length))));
  };
  const row = (label: string, value: string, ...more: string[]) => {
    lines.push(`${" ".repeat(INDENT)}${dim(label.padEnd(LABEL))}${value}`);
    for (const m of more) lines.push(`${" ".repeat(INDENT + LABEL)}${dim(m)}`);
  };
  const vendor = (v: boolean | null) => v === null ? tag("warn", "unknown") : v ? tag("ok", "read-only") : tag("bad", "READ-WRITE");
  const firmware = fw.status === "supported" ? tag("ok", `${fw.version ?? "unknown"}  supported`)
    : tag("warn", `${fw.version ?? "unknown"}  ${fw.status}${fw.latest ? `; only ${fw.latest} is supported` : ""}`);

  if (!s?.installed) {
    lines.push(`${bold("tinkerglass")}  ${tag("off", "not installed")}`);
    section("Goggles");
    row("model", fw.platform);
    row("firmware", firmware);
    if (s) row("/vendor", vendor(s.vendor_ro));
    if (s?.index_error) row("index", s.index_error);
    return lines.join("\n");
  }

  const healthy = isHealthy(s);
  const bad = suspect(s);
  const warnings = [
    ...(bad ? [`the last crash points at ${bad}`] : []),
    ...(s.tree ? [`directories: ${s.tree} (repaired at the next start)`] : []),
    ...(backendOf(fw).usbMode && s.usb.restart ? ["restart the goggles once: an older boot.rc is loaded"] : []),
    ...(fw.status !== "supported" ? [`firmware ${fw.version ?? "unknown"} is ${fw.status}`] : []),
  ];
  const state: [Tone, string] = !s.session.running ? ["off", "not running"] : healthy ? ["ok", "healthy"] : ["warn", "starting"];
  const head = `${bold("tinkerglass")} ${s.version ?? "?"}`;
  const badge = tag(state[0], state[1]);
  const gap = width - `tinkerglass ${s.version ?? "?"}`.length - `● ${state[1]}`.length;
  lines.push(head + " ".repeat(Math.max(2, gap)) + badge);

  section("Goggles");
  row("model", fw.platform);
  row("firmware", firmware);
  if (s.battery) row("battery", `${s.battery.soc} %${s.battery.charging ? "  charging" : ""}  ${(s.battery.temp_c10 / 10).toFixed(1)} °C`);
  row("/vendor", vendor(s.vendor_ro));
  if (backendOf(fw).usbMode)
    row("USB mode", tag(s.usb.active ? "ok" : "off", `${s.usb.enabled ? "on" : "off"} at boot start, ${s.usb.active ? "active now" : "not active now"}`));

  section("Session");
  row("state", tag(state[0], s.session.running ? (healthy ? "running, healthy" : "running, not yet healthy") : "not running"));
  const health = s.session.health;
  if (s.session.running && health) row("modules", `${health.loaded}/${health.expected} loaded; ${health.frames} frames in ${health.seconds} s`);
  row("stock UI", s.stock_ui || "?");
  if (s.disabled) row("boot start", tag("bad", "NEVER"), "the kill switch: no session starts, at power-on or by hand, until tg boot on or off");
  else if (!s.armed) row("boot start", s.boot_start_installed ? tag("off", "installed, not armed") : tag("off", "off"));
  else {
    const notes = [
      ...(s.boot_trigger === false ? ["NO TRIGGER planted: tg boot on"] : []),
      ...(s.ram ? ["from the /vendor install; the temporary install has no boot rc"] : []),
    ];
    row("boot start", tag(s.boot_trigger === false ? "warn" : "ok", `armed, ${failedStarts(s)}/${s.attempts_max} failed starts`), ...notes);
  }
  if (s.last_boot) row("last boot", s.last_boot);
  if (s.last_crash) row("last crash", tag("bad", s.last_crash));

  section("Install");
  row("version", s.version ?? "?");
  row("directory", s.dir ?? "no current version");
  row("tgd", s.tgd);
  if (s.ram) row("temporary", tag("warn", "in RAM"), "a restart brings back what is on /vendor");
  if (s.other_versions.length) row("other", s.other_versions.join(", "));

  const mods = s.mods ?? [];
  const grid = (items: { id: string; version: string }[]) => {
    if (!items.length) return [" ".repeat(INDENT) + dim("none")];
    const idW = Math.max(...items.map((m) => m.id.length)), verW = Math.max(...items.map((m) => m.version.length));
    const cols = Math.max(1, Math.floor((width - INDENT + 2) / (idW + 1 + verW + 2)));
    const out: string[] = [];
    for (let i = 0; i < items.length; i += cols) {
      const cells = items.slice(i, i + cols).map((m, j, a) => `${m.id.padEnd(idW)} ${dim(j === a.length - 1 ? m.version : m.version.padEnd(verW))}`);
      out.push(" ".repeat(INDENT) + cells.join("  "));
    }
    return out;
  };
  const kind = (k: "core" | "mod") => mods.filter((m) => m.kind === k);
  section(`Mods (${kind("mod").length})`);
  lines.push(...grid(kind("mod")));
  section(`Core (${kind("core").length})`);
  lines.push(...grid(kind("core")));

  if (warnings.length) {
    section("Attention");
    for (const w of warnings) lines.push(`${" ".repeat(INDENT)}${paint("33", "!")} ${w}`);
  }
  return lines.join("\n");
}
