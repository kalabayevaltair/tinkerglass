// Commands that build and generate from this checkout: tg dev build, pack, panel, proto, proto-mod, schema.
import { Option } from "commander";
import { build, packMod } from "./build.ts";
import { checkProtocolBump, generateModProto, generateProto, generateProtoTs } from "./genproto.ts";
import { VALIDATORS_PATH, writeValidators } from "./genschema.ts";
import { act, csv, dev, ROOT } from "./registry.ts";

dev.command("build").description("regenerate generated code, compile runtime, core and mods with the NDK; write out/tinkerglass-<version>.zip")
  .addOption(new Option("--only <ids>", "build only these mods (comma-separated)").argParser(csv).conflicts("coreOnly"))
  .addOption(new Option("--core-only", "build the runtime and core without mods").conflicts("only"))
  .option("--experimental", "include experimental mods")
  .option("--no-cache", "compile everything without the object cache (release builds)")
  .option("--out <dir>", "write the bundle here")
  .addOption(new Option("--platform <id>", "goggles platform to build for, e.g. zv300").env("TG_PLATFORM"))
  .action(act<{ only?: string[]; coreOnly?: boolean; experimental?: boolean; cache: boolean; out?: string; platform?: string }>(async ({ opts, out, json }) => {
    if (opts.platform) process.env.TG_PLATFORM = opts.platform;
    const r = await build(ROOT, {
      only: opts.only, out: opts.out, coreOnly: !!opts.coreOnly, experimental: !!opts.experimental, noCache: !opts.cache,
      log: json ? undefined : (s) => out(s),
    });
    for (const w of r.warnings) out(`warning: ${w}`);
    out(`${r.zip}: ${r.mods.length} module(s), ${r.files.length} files, ${(r.bytes / 1024).toFixed(0)} KB code`, { ok: true, ...r });
  }));

dev.command("pack").description("build a standalone mod release from an external directory and optional prebuilt panel: one archive for each goggles model in the mod's platforms, or for --platform only")
  .requiredOption("--dir <dir>", "the mod checkout")
  .option("--panel <dir>", "the built panel directory")
  .addOption(new Option("--platform <id>", "only this platform").env("TG_PLATFORM"))
  .action(act<{ dir: string; panel?: string; platform?: string }>(async ({ opts, out, json }) => {
    const platform = opts.platform || undefined;
    const result = await packMod(ROOT, opts.dir, opts.panel, json ? undefined : (s) => out(s), platform);
    for (const warning of result.warnings) if (!json) out(`warning: ${warning}`);
    out(result.zips.join("\n"), { ok: true, ...result });
  }));

dev.command("panel").description("build a standalone mod panel into a self-contained HTML directory")
  .requiredOption("--dir <dir>", "the mod checkout")
  .action(act<{ dir: string }>(async ({ opts, out }) => {
    const { buildPanel } = await import("./panel-build.ts");
    const panel = await buildPanel(ROOT, opts.dir);
    out(panel, { ok: true, panel });
  }));

dev.command("proto").description("regenerate the control link protobuf code; --check-bump: fail when the schema changed since the last release (v* tag) without a new protocol")
  .usage("[--ts-only | --check-bump]")
  .addOption(new Option("--ts-only", "generate only the host TypeScript").conflicts("checkBump"))
  .addOption(new Option("--check-bump", "only check the schema against the last release").conflicts("tsOnly"))
  .action(act<{ tsOnly?: boolean; checkBump?: boolean }>(({ opts, out }) => {
    if (opts.checkBump) {
      const r = checkProtocolBump(ROOT);
      out(r.skipped ? `note: ${r.message}` : r.ok ? r.message : `error: ${r.message}`, r);
      return r.ok ? 0 : 1;
    }
    const changed = opts.tsOnly ? generateProtoTs(ROOT) : generateProto(ROOT);
    out(changed.length ? changed.map((c) => `updated ${c}`).join("\n") : "up to date", { ok: true, changed });
  }));

dev.command("proto-mod").description("regenerate the protobuf code declared by a standalone mod")
  .requiredOption("--dir <dir>", "the mod checkout")
  .action(act<{ dir: string }>(({ opts, out }) => {
    const changed = generateModProto(opts.dir);
    out(changed.map((file) => `updated ${file}`).join("\n"), { ok: true, changed });
  }));

dev.command("schema").description("regenerate JSON Schema validators")
  .action(act(({ out }) => {
    const changed = writeValidators(ROOT);
    out(changed ? `updated ${VALIDATORS_PATH}` : "up to date", { ok: true, changed });
  }));
