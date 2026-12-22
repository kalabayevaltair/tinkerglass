// Device over the system `adb` binary (platform-tools). Works next to a
// running adb server and `adb shell` in another terminal.
import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FirmwareInfo } from "../../core/src/contract.ts";
import { parseRc, sleep, wrapRc, type Device, type ShellResult } from "../../core/src/device.ts";
import type { Pipe } from "../../core/src/link.ts";
import { connected } from "../../core/src/selinux.ts";

const ADB = process.env.ADB ?? "adb";

function adb(args: string[], opts: { input?: Uint8Array; binary?: boolean; timeoutMs?: number } = {}): Promise<{ out: Buffer; err: string; code: number }> {
  return new Promise((resolve) => {
    const p = execFile(ADB, args, { encoding: "buffer", maxBuffer: 64 << 20, timeout: opts.timeoutMs ?? 120_000 }, (e, out, err) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : -1) : 0;
      resolve({ out: out as Buffer, err: (err as Buffer).toString(), code });
    });
    if (opts.input) p.stdin?.end(Buffer.from(opts.input));
  });
}

/** The goggles' server as a control protocol pipe: its socket (connected by the caller) carries the
 *  frames, `shell` is the process that started it (ADB's shell; in tests the server itself), whose
 *  stdout said it was ready. Fails once either ends (with the end of the shell's output); closing
 *  it closes both, which ends the server. */
export function socketPipe(sock: Socket, shell: ChildProcessWithoutNullStreams, what: string, onClose?: () => void): Pipe {
  const chunks: Uint8Array[] = [];
  let ended: Error | null = null, wake: (() => void) | null = null, said = "";
  let shellGone: string | null = null;
  const end = (why: string) => { ended ??= new Error(`${why}${said.trim() ? `: ${said.trim()}` : ""}`); wake?.(); };
  sock.on("data", (c: Buffer) => { chunks.push(new Uint8Array(c)); wake?.(); });
  // "close" comes after the last data: what the server sent before it ended is read first
  sock.on("close", () => end(shellGone ?? `${what} closed the connection`));
  sock.on("error", (e) => end(`${what}: ${e.message}`));
  const collect = (c: Buffer) => { said = (said + c.toString()).slice(-400); };
  shell.stdout.on("data", collect);
  shell.stderr.on("data", collect);
  // the server's last frames (a refusal's Welcome and Closing) can still be on their way through
  // ADB's forward when the shell ends: the socket gets a moment to deliver them
  shell.on("close", (code, sig) => {
    shellGone = `${what} ended (${sig ?? `exit ${code}`})`;
    if (sock.destroyed) { end(shellGone); return; }
    setTimeout(() => { end(shellGone!); sock.destroy(); }, 1000).unref();
  });
  shell.on("error", (e) => end(`${what}: ${e.message}`));
  shell.stdin.on("error", () => {});
  return {
    send: (d) => new Promise<void>((ok, fail) => {
      if (ended) { fail(ended); return; }
      sock.write(d, (e) => (e ? fail(ended ?? e) : ok()));
    }),
    async recv() {
      while (!chunks.length) {
        if (ended) throw ended;
        await new Promise<void>((ok) => { wake = ok; });
        wake = null;
      }
      return chunks.shift()!;
    },
    async close() {
      sock.destroy();
      shell.stdin.end();
      if (shell.exitCode === null && shell.signalCode === null) setTimeout(() => shell.kill(), 1000).unref();
      onClose?.();
    },
  };
}

/** Resolves once the process printed `line` on its stdout; fails when it ends first or after
 *  `timeoutMs` (with what it said). */
export function readyLine(p: ChildProcessWithoutNullStreams, line: string, timeoutMs: number, what: string): Promise<void> {
  return new Promise((ok, fail) => {
    let out = "", err = "";
    const done = (e?: Error) => {
      clearTimeout(t);
      p.stdout.off("data", onOut);
      p.off("close", onClose);
      if (e) fail(e); else ok();
    };
    const said = () => (err + out).trim().slice(-400);
    const onOut = (c: Buffer) => { out += c.toString(); if (out.split(/\r?\n/).includes(line)) done(); };
    const onClose = (code: number | null, sig: string | null) => done(new Error(`${what} ended before it was ready (${sig ?? `exit ${code}`})${said() ? `: ${said()}` : ""}`));
    // a program that cannot start says so with "error" (and maybe no "close"); kept on: a late one would throw
    p.on("error", (e) => done(new Error(`${what} could not start: ${e.message}`)));
    const t = setTimeout(() => done(new Error(`${what} was not ready within ${timeoutMs / 1000} s${said() ? `: ${said()}` : ""}`)), timeoutMs);
    p.stdout.on("data", onOut);
    p.stderr.on("data", (c: Buffer) => { err = (err + c.toString()).slice(-400); });
    p.on("close", onClose);
  });
}

export function adbAvailable(): boolean {
  return spawnSync(ADB, ["version"], { encoding: "utf8" }).status === 0;
}

export async function adbDevices(): Promise<{ serial: string; state: string }[]> {
  const r = await adb(["devices"]);
  return r.out.toString().split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2)
    .map(([serial, state]) => ({ serial, state }));
}

export class AdbDevice implements Device {
  readonly label: string;
  readonly serial: string | undefined;
  /** set by selinux.ts `connected` */
  firmware!: FirmwareInfo;
  private readonly sel: string[];

  constructor(serial?: string) {
    this.serial = serial;
    this.sel = serial ? ["-s", serial] : [];
    this.label = serial ? `adb ${serial}` : "adb";
  }

  async sh(cmd: string): Promise<ShellResult> {
    const r = await adb([...this.sel, "shell", wrapRc(cmd)]);
    if (r.code !== 0 && !r.out.length) throw new Error(`adb: ${r.err.trim() || "failed"}`);
    return parseRc(r.out.toString("utf8"));
  }

  async push(path: string, data: Uint8Array): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "tg-push-"));
    try {
      const f = join(dir, "f");
      writeFileSync(f, data);
      const r = await adb([...this.sel, "push", f, path]);
      if (r.code !== 0) throw new Error(`adb push ${path}: ${r.err.trim() || r.out.toString().trim()}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async pull(path: string): Promise<Uint8Array> {
    const dir = mkdtempSync(join(tmpdir(), "tg-pull-"));
    try {
      const f = join(dir, "f");
      const r = await adb([...this.sel, "pull", path, f]);
      if (r.code !== 0) throw new Error(`adb pull ${path}: ${r.err.trim() || r.out.toString().trim()}`);
      return new Uint8Array(readFileSync(f));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The server runs in `adb shell -T` (kept open: its stdin ending ends the server); the frames go
   *  through `adb forward` to its abstract socket, not through adb's stdio, which Windows'
   *  adb.exe translates as text. */
  async connectServer(cmd: string, ready: string, socket: string, timeoutMs: number): Promise<Pipe> {
    const what = "the goggles' server";
    const shell = spawn(ADB, [...this.sel, "shell", "-T", cmd], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stop = () => { shell.stdin.end(); setTimeout(() => shell.kill(), 1000).unref(); };
    try {
      await readyLine(shell, ready, timeoutMs, what);
    } catch (e) { stop(); throw e; }
    const fwd = await adb([...this.sel, "forward", "tcp:0", `localabstract:${socket}`], { timeoutMs });
    const port = Number(fwd.out.toString().trim());
    if (fwd.code !== 0 || !Number.isInteger(port) || port <= 0) {
      stop();
      throw new Error(`adb forward to ${what}: ${fwd.err.trim() || fwd.out.toString().trim() || `exit ${fwd.code}`}`);
    }
    const unforward = () => { void adb([...this.sel, "forward", "--remove", `tcp:${port}`], { timeoutMs: 10_000 }); };
    const sock = connect({ host: "127.0.0.1", port });
    sock.setNoDelay(true);
    try {
      await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
    } catch (e) { sock.destroy(); unforward(); stop(); throw new Error(`${what} through adb forward: ${(e as Error).message}`); }
    return socketPipe(sock, shell, what, unforward);
  }

  async reconnect(): Promise<void> {
    await adb([...this.sel, "wait-for-device"], { timeoutMs: 20_000 });
    await sleep(500);
  }
}

/** The one connected goggle (or the one named by --serial / $ANDROID_SERIAL), made permissive
 *  by the host's server (adblink.ts; refused where that does not take). `platformHint`: what the DUML
 *  handshake said, for goggles whose properties do not say. */
export async function connectDevice(serial?: string, platformHint?: string): Promise<AdbDevice> {
  if (!adbAvailable()) throw new Error("adb not found: install Android platform-tools (or set $ADB)");
  const want = serial ?? process.env.ANDROID_SERIAL;
  const devs = (await adbDevices()).filter((d) => d.state === "device");
  // Two goggles can report the same (placeholder) serial: `usb:<bus>-<port>` names one of them, which
  // `adb -s` takes and the list does not show.
  const usbPath = want !== undefined && /^usb:[0-9]+-[0-9]+(\.[0-9]+)*$/.test(want);
  if (want && !usbPath && !devs.some((d) => d.serial === want)) throw new Error(`device ${want} not connected (adb devices)`);
  if (want && usbPath) {
    const r = await adb(["-s", want, "get-state"]);
    if (r.out.toString().trim() !== "device") throw new Error(`device ${want} not connected (adb devices)`);
  }
  if (!want && !devs.length) throw new Error("no ADB device: connect the goggles and run tg adb to enable ADB");
  if (!want && devs.length > 1) throw new Error(`several ADB devices (${devs.map((d) => d.serial).join(", ")}): use --serial`);
  const dev = new AdbDevice(want ?? devs[0].serial);
  await connected(dev, platformHint);
  return dev;
}
