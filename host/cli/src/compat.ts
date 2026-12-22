// tg dev check — static compatibility check for mods against a target profile (default N3).
// Works on a mod checkout (--dir), a standalone release archive (--release), or the mods in
// this tree (no argument). No device, NDK or adb needed; exit code 1 when any error is found
// (with --strict, a warning fails too).
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  COMPAT_RULES, checkModDir, checkRelease, discoverModDirs, getCompatProfile,
  relativeModPath, type CompatReport, type CompatTarget,
} from "../../core/src/mod/compat.ts";
import { Option } from "commander";
import { act, dev, requireCheckout, ROOT } from "./registry.ts";

function modId(dir: string): string {
  let fallback = dir.split(/[\\/]/).pop() ?? dir;
  try {
    const raw = JSON.parse(readFileSync(join(dir, "mod.json"), "utf8")) as { id?: unknown };
    if (typeof raw.id === "string" && raw.id) fallback = raw.id;
  } catch { /* checkModDir reports the invalid manifest */ }
  return fallback;
}

function rulesText(): string {
  const lines = ["Compatibility rules (--target picks the profile; rules without a target apply to all):"];
  for (const r of COMPAT_RULES) {
    const targets = r.targets?.join(",") ?? "all";
    lines.push(`  ${r.id} [${r.severity}] (${targets}) — ${r.title}`);
  }
  return lines.join("\n");
}

function reportText(label: string, r: CompatReport): string {
  const mod = r.mod ? `${r.mod.id} ${r.mod.version}` : "invalid mod";
  const count = r.summary.errors + r.summary.warnings;
  const state = !r.ok ? "INCOMPATIBLE" : r.summary.warnings ? "compatible (with warnings)" : "compatible";
  const lines = [`${label} (${mod}): ${state} — ${r.summary.errors} error(s), ${r.summary.warnings} warning(s)`];
  for (const i of r.issues) {
    const where = i.file ? `${i.file}${i.line ? `:${i.line}` : ""}: ` : "";
    lines.push(`  ${i.severity.padEnd(7)} ${i.rule}  ${where}${i.message}`);
    if (i.hint) lines.push(`          hint: ${i.hint}`);
  }
  return lines.join("\n");
}

interface CheckOpts { dir?: string; release?: string; target: CompatTarget; firmware?: string; strict?: boolean; listRules?: boolean }

dev.command("check").description("check mods for N3 (or G3) compatibility: manifest platform/SDK ranges, N3 source hazards and built ELF artifacts; static, no device or NDK needed")
  .argument("[mod...]", "mods of this tree to check (default: all optional mods)")
  .addOption(new Option("--dir <checkout>", "check this mod checkout").conflicts("release"))
  .addOption(new Option("--release <zip>", "check this tinkerglass-mod.zip archive").conflicts("dir"))
  .addOption(new Option("--target <target>", "compatibility profile").choices(["n3", "g3"]).default("n3"))
  .option("--firmware <ver>", "firmware version of the profile, e.g. 01.00.0900")
  .option("--strict", "a warning fails too")
  .option("--list-rules", "list the compatibility rules and exit")
  .action(act<CheckOpts>(async ({ opts, args, out }) => {
    if (opts.listRules) {
      const rules = COMPAT_RULES.map((r) => ({
        id: r.id, title: r.title, description: r.description, severity: r.severity,
        targets: r.targets ?? (["n3", "g3"] as CompatTarget[]),
      }));
      out(rulesText(), { ok: true, rules });
      return 0;
    }

    const { target, firmware, strict = false } = opts;
    if ((opts.dir || opts.release) && args.length)
      throw new Error("pass mod names only when checking this tree (without --dir/--release)");

    const profile = getCompatProfile(target, firmware);
    const entries: { label: string; report: CompatReport }[] = [];

    if (opts.dir) {
      const dir = resolve(opts.dir);
      const label = relative(process.cwd(), dir) || ".";
      entries.push({ label, report: checkModDir(dir, { target, firmware }) });
    } else if (opts.release) {
      const file = resolve(opts.release);
      const zip = new Uint8Array(readFileSync(file));
      entries.push({ label: relative(process.cwd(), file) || file, report: await checkRelease(zip, { target, firmware }) });
    } else {
      requireCheckout("tg dev check without --dir or --release");
      // default repo check covers the optional mods under mods/; core modules are first-party and
      // N3-verified as part of the runtime. Use --dir for any other checkout (including core).
      const mods = discoverModDirs(ROOT)
        .map((dir) => ({ dir, label: relativeModPath(ROOT, dir), id: modId(dir) }))
        .filter((m) => m.label.startsWith("mods/"));
      if (args.length) {
        const wanted = new Set(args);
        const chosen = mods.filter((m) => wanted.has(m.id));
        for (const id of wanted)
          if (!chosen.some((m) => m.id === id)) throw new Error(`no mod ${JSON.stringify(id)} in this tree (mods: ${mods.map((m) => m.id).join(", ")})`);
        for (const m of chosen)
          entries.push({ label: m.label, report: checkModDir(m.dir, { target, firmware }) });
      } else {
        for (const m of mods)
          entries.push({ label: m.label, report: checkModDir(m.dir, { target, firmware }) });
      }
    }

    const checked = entries.length;
    const compatible = entries.filter((e) => e.report.ok).length;
    const errors = entries.reduce((n, e) => n + e.report.summary.errors, 0);
    const warnings = entries.reduce((n, e) => n + e.report.summary.warnings, 0);
    const info = entries.reduce((n, e) => n + e.report.summary.info, 0);
    const failed = entries.some((e) => !e.report.ok || (strict && e.report.summary.warnings > 0));
    const summary = { checked, compatible, incompatible: checked - compatible, errors, warnings, info };
    const header = `${profile.name}: ${profile.platform}, firmware ${profile.firmware}, SDK ${profile.sdk}${strict ? " (strict)" : ""}`;
    const footer = `${checked} mod(s) checked: ${compatible} compatible, ${summary.incompatible} incompatible (${errors} error(s), ${warnings} warning(s))`;
    const human = [header, ...entries.map((e) => reportText(e.label, e.report)), footer].join("\n");
    const data = {
      ok: !failed, target: profile.target, platform: profile.platform, firmware: profile.firmware, sdk: profile.sdk,
      strict, summary, reports: entries.map((e) => ({ label: e.label, ...e.report })),
    };
    out(human, data);
    return failed ? 1 : 0;
  }));
