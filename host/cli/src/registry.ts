// Command tree of `tg`, built on Commander. Command modules add their commands to `program`, `dev` and `mod` with
// `.command(name)`, declare their options and arguments on them and run through `act`; Commander parses, validates and prints the per-command help.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError, InvalidArgumentError, Option } from "commander";

/** Set by the npm package's build (host/release/pack-npm.mjs): this file is the compiled CLI, which carries its own bundle and site. */
declare const TG_PACKAGED: boolean | undefined;

/** The npm package (`npm i -g tinkerglass`) rather than a checkout: no sources, no devDependencies, no git. */
export const INSTALLED = typeof TG_PACKAGED !== "undefined" && TG_PACKAGED;

/** A checkout's root; the installed package's root (dist/tg.js is one level below it). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), INSTALLED ? ".." : "../../..");

export function packageVersion(): string {
  return (JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as { version: string }).version;
}

/** `gh` resolves a repository from the working directory; an installed copy is not in one, so it names tinkerglass's. */
export function ghRepo(repo?: string): string[] {
  return repo ? ["-R", repo] : INSTALLED ? ["-R", "tinkerglass-org/tinkerglass"] : [];
}

/** Commands that build or generate need a checkout; the device commands work from an install. */
export function requireCheckout(what: string): void {
  if (INSTALLED) throw new Error(`${what} needs a checkout: git clone https://github.com/tinkerglass-org/tinkerglass && cd tinkerglass && pnpm install, then pnpm tg …`);
}

export type Out = (human: string, data?: unknown) => void;

/** What a command's action gets: its options (`--json` included), its positional arguments and the output function. */
export interface Run<O = object> {
  opts: O & { json?: boolean };
  args: string[];
  out: Out;
  json: boolean;
  command: Command;
}

/** A command that ends with a non-zero exit code without an error to report. */
class Exit extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/** Where `out` writes: stdout, or what a caller of `main` passes (tests). */
let capture: Out | undefined;

/** Whether the command line being run asks for JSON (`run` sets it): help and errors follow it. */
let jsonOutput = false;

function output(json: boolean): Out {
  return capture ?? ((human, data) => {
    if (json) process.stdout.write(JSON.stringify(data ?? { ok: true, message: human }) + "\n");
    else if (human) process.stdout.write(human + "\n");
  });
}

export const program = new Command("tg")
  .description("tinkerglass CLI (Node >= 24). Device commands use a USB link interface first, falling back to ADB.")
  .version(packageVersion())
  .option("--json", "write machine-readable output")
  .enablePositionalOptions()   // options end at the command: `dev shell ls -la` must reach the shell untouched
  .configureHelp({ showGlobalOptions: true, sortSubcommands: true })
  .configureOutput({
    outputError: () => {},   // run reports errors itself, as JSON with --json
    writeOut: (text) => {
      const version = text.trim() === packageVersion();
      output(jsonOutput)(text.replace(/\n$/, ""), version ? { ok: true, version: text.trim() } : { ok: true, help: text });
    },
  })
  .exitOverride();

/** `tg mod …`: the marketplace. */
export const mod = program.command("mod").description("mod marketplace commands");

/** `tg dev …`: building, trying and testing tinkerglass itself. */
export const dev = program.command("dev").description("develop tinkerglass: build this tree, try it in RAM, drive the goggles, test")
  .enablePositionalOptions();   // `dev shell` passes its command's options through only below a positional parent

/** What builds or generates from the sources. */
const CHECKOUT_ONLY = new Set(["build", "pack", "panel", "proto", "proto-mod", "schema", "test"]);
dev.hook("preAction", (_, action) => {
  if (CHECKOUT_ONLY.has(action.name())) requireCheckout(`tg dev ${action.name()}`);
});

/** Value options that accept an empty value on the command line (`--psk=` is an open network). */
const EMPTY_OK = new WeakSet<Option>();
export const allowEmpty = (o: Option): Option => (EMPTY_OK.add(o), o);

/** A value option given empty on the command line (`--serial=`, `--remove=`) is refused, not taken as omitted; one from the environment may be empty. */
program.hook("preAction", (_, action) => {
  for (let cmd: Command | null = action; cmd; cmd = cmd.parent)
    for (const o of cmd.options) {
      const name = o.attributeName(), value = cmd.getOptionValue(name);
      if (o.required && !EMPTY_OK.has(o) && cmd.getOptionValueSource(name) === "cli" && (value === "" || Array.isArray(value) && !value.length))
        action.error(`error: option '${o.flags}' argument '' is invalid. must not be empty`, { code: "commander.invalidArgument" });
    }
});

/** The action of a command: hands the parsed options and arguments to `fn`; a non-zero return is the exit code. */
export function act<O = object>(fn: (r: Run<O>) => Promise<number | void> | number | void) {
  return async function (this: Command) {
    const opts = this.optsWithGlobals() as Run<O>["opts"];
    const json = opts.json === true;
    const code = await fn({ opts, args: this.args, out: output(json), json, command: this });
    if (code) throw new Exit(code);
  };
}

// ---- argument parsers and shared options

/** `a,b,c` → ["a", "b", "c"]; repeating the option adds to the list. */
export const csv = (v: string, prev: string[] = []): string[] => [...prev, ...v.split(",").map((s) => s.trim()).filter(Boolean)];

export function int(min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  const lo = min > Number.MIN_SAFE_INTEGER, hi = max < Number.MAX_SAFE_INTEGER;
  const range = lo && hi ? ` from ${min} to ${max}` : lo ? ` of at least ${min}` : hi ? ` of at most ${max}` : "";
  return (v: string): number => {
    const n = Number(v);
    if (!v.trim() || !Number.isInteger(n) || n < min || n > max) throw new InvalidArgumentError(`must be an integer${range}`);
    return n;
  };
}

/** One of these numbers, as an option's value. */
export function oneOf<T extends number>(values: readonly T[]) {
  return (v: string): T => {
    const hit = v.trim() ? values.find((x) => x === Number(v)) : undefined;
    if (hit === undefined) throw new InvalidArgumentError(`Allowed choices are ${values.join(", ")}.`);
    return hit;
  };
}

/** Options of a command that talks to the goggles. */
export interface DeviceOpts { adb?: boolean; serial?: string; verbose?: boolean }

export const serialOption = () => new Option("--serial <serial>", "ADB device to use (implies --adb)").env("ANDROID_SERIAL");

export function deviceOptions(c: Command): Command {
  return c
    .option("--adb", "use ADB instead of a USB link interface")
    .addOption(serialOption())
    .option("--verbose", "show every step");
}

/** Options of a command that reads from a bundle or pull request instead of this tree. */
export interface BundleOpts { bundle?: string; pr?: number; repo?: string }

export function bundleOptions(c: Command, { repo = false } = {}): Command {
  c.addOption(new Option("--bundle <zip>", "use this bundle instead of building this tree").conflicts("pr"));
  c.addOption(new Option("--pr <n>", "use the bundle of this pull request").argParser(int(1)).conflicts("bundle"));
  if (repo) c.option("--repo <owner/name>", "the repository of --pr");
  return c;
}

/** Every command takes `--json` after its own name too (the program's own declaration is the one `--help` lists), and help is only ever `--help`. */
let prepared = false;
function prepare(): void {
  if (prepared) return;
  prepared = true;
  const walk = (c: Command) => {
    c.helpCommand(false);
    if (c !== program) c.addOption(new Option("--json").hideHelp());
    c.commands.forEach(walk);
  };
  walk(program);
}

const optionsOf = (c: Command): readonly Option[] => [...c.options, ...(c.parent ? optionsOf(c.parent) : [])];

/** What one pass over a command line finds, before Commander sees it. */
interface Inspected {
  /** the command it names */
  cmd: Command;
  /** the first word that names none of the subcommands */
  unknown?: string;
  /** `--json`, before a literal `--`; for `dev shell` before its command (the rest is the remote command's) */
  json: boolean;
  /** an option that takes a value, followed by another option: Commander would take that one as the value (`--psk --serial=S` stores `--serial=S`) */
  swallowing?: Option;
  /** a host option after `dev shell`'s remote command: it would be part of the shell command (`dev shell reboot --serial=S` runs on the default goggles) */
  stray?: string;
}

function inspectArgv(argv: string[]): Inspected {
  const found: Inspected = { cmd: program, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") break;
    if (a.startsWith("-")) {
      if (a === "--json") found.json = true;
      const flag = a.split("=")[0], opts = optionsOf(found.cmd);
      const opt = a.includes("=") ? undefined : opts.find((o) => o.long === flag || o.short === flag);
      const next = argv[i + 1];
      if (opt?.required && next !== undefined) {
        i++;
        if (next.startsWith("-") && opts.some((o) => o.long === next.split("=")[0] || o.short === next)) found.swallowing ??= opt;
      } else if (opt?.optional && next !== undefined && !next.startsWith("-")) i++;
      continue;
    }
    const sub = found.cmd.commands.find((c) => c.name() === a || c.aliases().includes(a));
    if (sub) { found.cmd = sub; continue; }
    if (found.cmd.commands.length) { found.unknown ??= a; continue; }
    if (found.cmd.parent === dev && found.cmd.name() === "shell") {
      const rest = argv.slice(i + 1), end = rest.indexOf("--");
      found.stray = (end < 0 ? rest : rest.slice(0, end)).find((t) => /^--(serial|adb|verbose)(=|$)/.test(t));
      break;
    }
  }
  return found;
}

/** `--show-psk=false` on a switch: Commander calls the option unknown, which it is not. */
function switchWithValue(msg: string, cmd: Command): string | undefined {
  const name = /^unknown option '(--[^'=]+)=/.exec(msg)?.[1];
  const known = name && optionsOf(cmd).find((o) => o.long === name);
  return known && !known.required && !known.optional ? `${name} takes no value` : undefined;
}

/** Parse and run one command line; resolves to the exit code. `out` replaces the standard output of the command. */
export async function run(argv: string[], out?: Out): Promise<number> {
  capture = out;
  prepare();
  const found = inspectArgv(argv);
  const json = jsonOutput = found.json;
  try {
    // Commander shows help before it checks the command name: `tg nonsense --help` must fail like `tg nonsense`
    if (found.unknown && argv.slice(0, argv.indexOf("--") < 0 ? undefined : argv.indexOf("--")).some((a) => a === "--help" || a === "-h"))
      throw new CommanderError(1, "commander.unknownCommand", `unknown command '${found.unknown}'`);
    if (found.swallowing) throw new CommanderError(1, "commander.optionMissingArgument", `option '${found.swallowing.flags}' argument missing`);
    if (found.stray)
      throw new Error(`${found.stray.split("=")[0]} after the remote command would be part of the shell command: put it before the command, or write -- before the command to pass it on`);
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (e) {
    if (e instanceof Exit) return e.code;
    // help and version exit through Commander too; a group asked without a command has shown its help already
    if (e instanceof CommanderError && (e.exitCode === 0 || e.code === "commander.help")) return e.exitCode;
    const raw = (e instanceof Error ? e.message : String(e)).replace(/^error: /, "");
    // a mistyped `--psk=SECRET` or `--show-psk SECRET` must not echo the secret
    let msg = (switchWithValue(raw, found.cmd) ?? raw).replace(/(too many arguments.* but got \d+): .*$/s, "$1.");
    for (const a of argv) if (a.startsWith("-") && a.includes("=")) msg = msg.split(a).join(a.slice(0, a.indexOf("=")));
    // with --stdout the frames own stdout, here as in the command's own errors
    if (found.cmd.name() === "screencast" && argv.includes("--stdout")) process.stderr.write(`error: ${msg}\n`);
    else output(json)(`error: ${msg}`, { ok: false, error: msg });
    return e instanceof CommanderError && e.code === "commander.unknownCommand" ? 2 : 1;
  } finally {
    capture = undefined;
    jsonOutput = false;
  }
}
