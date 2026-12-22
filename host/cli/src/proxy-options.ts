import { resolve } from "node:path";
import { Option, type Command } from "commander";
import { int } from "./registry.ts";

export interface ProxyOpts { proxyPort?: number; proxyDir?: string; proxyConfig?: string }

/** `--proxy-dir` and `--proxy-config` (and `--proxy-port`) of a command that runs a proxy itself; `conflicts` names the options that mean one is already running. */
export function proxyDirOptions(c: Command, { port = false, conflicts = [] as string[] } = {}): Command {
  if (port) c.addOption(new Option("--proxy-port <n>", "port of the local proxy (default 8787)").argParser(int(0, 65535)));
  c.addOption(new Option("--proxy-dir <dir>", "cache directory of the local proxy (default $XDG_CACHE_HOME/tinkerglass/mods if absolute, else ~/.cache/tinkerglass/mods)").conflicts(conflicts));
  c.addOption(new Option("--proxy-config <file>", "config file of the local proxy, e.g. proxy.json").conflicts(conflicts));
  return c;
}

export function proxyOptions(o: ProxyOpts, defaultPort = 8787) {
  return {
    port: o.proxyPort ?? defaultPort,
    ...(o.proxyDir ? { dir: resolve(o.proxyDir) } : {}),
    ...(o.proxyConfig ? { configFile: resolve(o.proxyConfig) } : {}),
  };
}
