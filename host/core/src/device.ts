// A connected goggle, as seen by host code. Two transports implement it:
// WebUSB + ya-webadb in the browser (host/web) and the adb binary in Node
// (host/cli). Everything above this file is transport-independent.

import type { FirmwareInfo } from "./contract.ts";
import type { Pipe } from "./link.ts";

export interface ShellResult {
  out: string;
  code: number;
}

export interface Device {
  /** Short description for logs, e.g. "USB 1234ABCD" */
  readonly label: string;
  /** Run a command in the root shell. Never throws for a non-zero exit. */
  sh(cmd: string): Promise<ShellResult>;
  /** Write the file's bytes; the transport sets no mode (`pushFile` does). */
  push(path: string, data: Uint8Array): Promise<void>;
  pull(path: string, max?: number): Promise<Uint8Array>;
  /** The host's control protocol server (adblink.ts): run `cmd` in the root shell and keep that
   *  shell open (its stdin ending ends the server), wait until a line of its stdout is `ready`
   *  (at most `timeoutMs`), then connect to the abstract Unix socket `socket` on the goggles. The
   *  pipe fails once the socket or the shell ends; closing it ends both. */
  connectServer?(cmd: string, ready: string, socket: string, timeoutMs: number): Promise<Pipe>;
  /** Recorded by selinux.ts `connected` (which refuses goggles that stay enforcing); unset while
   *  a reconnect has not finished. */
  firmware?: FirmwareInfo;
  /** Re-open after the goggles re-enumerated (stopping the UI can do that). */
  reconnect?(): Promise<void>;
}

/** Single-quote a value for a POSIX shell. */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Transports append this to every command to learn the exit code. */
export const RC_MARK = "__tg_rc=";
export const wrapRc = (cmd: string) => `${cmd}; echo "${RC_MARK}$?"`;
export function parseRc(raw: string): ShellResult {
  const i = raw.lastIndexOf(RC_MARK);
  if (i < 0) return { out: raw, code: -1 };
  const code = Number.parseInt(raw.slice(i + RC_MARK.length), 10);
  return { out: raw.slice(0, i).replace(/\r/g, ""), code: Number.isNaN(code) ? -1 : code };
}

/** Run and throw with the output when the exit code is not 0. */
export async function shOk(dev: Device, cmd: string): Promise<string> {
  const r = await dev.sh(cmd);
  if (r.code !== 0) throw new Error(`\`${cmd.slice(0, 80)}\` failed (${r.code}): ${r.out.trim().slice(-400)}`);
  return r.out;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Write a file and give it `mode`. This firmware's adbd applies fs_config() to /data paths, which
 *  forces 0644 and ignores the ADB sync SEND mode, so the shell chmods after the write. */
export async function pushFile(dev: Device, path: string, data: Uint8Array, mode = 0o644): Promise<void> {
  await dev.push(path, data);
  await shOk(dev, `chmod ${mode.toString(8)} ${shq(path)}`);
}

/** Retry an operation across USB drops, reconnecting in between. */
export async function retrying<T>(dev: Device, fn: () => Promise<T>, tries = 6, log?: (s: string) => void): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      log?.(`connection lost (${e instanceof Error ? e.message : e}), reconnecting…`);
      await sleep(1500);
      try { await dev.reconnect?.(); } catch { /* next round */ }
    }
  }
  throw last;
}
