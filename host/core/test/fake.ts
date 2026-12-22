// Fake goggles for host tests: shell commands run locally with device paths mapped into a temp
// root, and the host's server (core.link --socket, the host build) runs from where the host pushed
// it, so the real install flow runs as over ADB: the server runs the host tgd for every change.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import { connectAdb, type Server } from "../src/adblink.ts";
import { firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { LinkGoggles } from "../src/goggles.ts";
import { Role, type Pipe } from "../src/link.ts";
import { readyLine, socketPipe } from "../../cli/src/adb.ts";
import { fakeEnv } from "../../../device/runtime/tgd/test/hostbuild.ts";

export class FakeGoggles implements Device {
  readonly label = "fake";
  readonly commands: string[] = [];
  /** the servers this host started (one per connection) */
  readonly servers: ChildProcess[] = [];
  /** extra environment for the server and the tgd it runs (TG_TEST_* faults) */
  env: NodeJS.ProcessEnv = {};
  /** Android properties returned by `getprop <key>` (defaults to Goggles 3 fw 01.00.1600). */
  props: Record<string, string> = {
    "ro.product.device": "e3t_zv902",
    "ro.product.name": "e3t_zv902",
    "ro.dji.build.version": "10.00.67.17",
  };
  constructor(readonly root: string) {}

  protected shellEnv(): NodeJS.ProcessEnv { return fakeEnv(this.root); }

  /** /vendor/x, /data/x, /system/x → <root>/vendor/x … (not /proc, /sys, /dev). */
  map(cmd: string): string {
    return cmd.replace(/(^|[\s'"=(;])\/(vendor|data|system)(?=[/\s'";)]|$)/g, `$1${this.root}/$2`);
  }

  async sh(cmd: string): Promise<ShellResult> {
    this.commands.push(cmd);
    const gp = /^getprop\s+(\S+)$/.exec(cmd.trim());
    if (gp) return { out: `${this.props[gp[1]] ?? ""}\n`, code: 0 };
    const r = spawnSync("sh", ["-c", this.map(cmd)], { env: this.shellEnv(), encoding: "utf8", timeout: 30000 });
    return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? -1 };
  }

  async push(path: string, data: Uint8Array): Promise<void> {
    const p = this.root + path;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }

  async pull(path: string): Promise<Uint8Array> {
    return new Uint8Array(readFileSync(this.root + path));
  }

  /** As over ADB: the pushed server in a shell kept open, its abstract socket. */
  async connectServer(cmd: string, ready: string, socket: string, timeoutMs: number): Promise<Pipe> {
    this.commands.push(cmd);
    const p = spawn("sh", ["-c", `exec ${this.map(cmd)}`], { env: { ...this.shellEnv(), ...this.env }, stdio: ["pipe", "pipe", "pipe"] });
    this.servers.push(p);
    try {
      await readyLine(p, ready, timeoutMs, "the goggles' server");
    } catch (e) { p.kill(); throw e; }
    const sock = connect({ path: `\0${socket}` });
    await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
    return socketPipe(sock, p, "the goggles' server");
  }
}

/** A Goggles N3: SELinux stays enforcing, a root shell may not run the programs in /vendor, and
 *  `service` is the dji_services channel, which may, and runs every command twice. */
export class FakeFlatGoggles extends FakeGoggles {
  readonly firmware = firmwareInfo("01.00.0900", "zv300");
  readonly served: string[] = [];
  private rw = false;

  constructor(root: string) {
    super(root);
    mkdirSync(`${root}/data/dji`, { recursive: true });
    mkdirSync(`${root}/bin`, { recursive: true });
    writeFileSync(`${root}/bin/getprop`, '#!/bin/sh\ncat "$TG_ROOT/props/$1"\n', { mode: 0o755 });
    writeFileSync(`${root}/stock_age`, "60000\n");
  }

  protected override shellEnv() { return { ...super.shellEnv(), PATH: `${this.root}/bin:${process.env.PATH}` }; }

  override async sh(cmd: string): Promise<ShellResult> {
    const mount = /^mount(?: -o remount,(r[ow]) \/vendor)?$/.exec(cmd);
    if (mount) {
      if (mount[1]) this.rw = mount[1] === "rw";
      return { out: `/dev/block/x /vendor ext4 ${this.rw ? "rw" : "ro"},seclabel 0 0\n`, code: 0 };
    }
    if (/(^|[;&|] *)\/vendor\//.test(cmd)) return { out: "sh: can't execute: Permission denied\n", code: 126 };
    return super.sh(cmd);
  }

  /** The goggles through this host's own server, as `tg` and the app have them; the root shell the
   *  flat layout's install uses over that link is this fake's (it maps the paths). */
  async connect(server: Server): Promise<LinkGoggles> {
    const g = new LinkGoggles(await connectAdb(this, server, Role.CLI, "test"), "adb");
    g.device = () => this as never;
    return g;
  }

  readonly service = async () => ({
    run: async (cmd: string) => {
      this.served.push(cmd);
      for (let i = 0; i < 2; i++) spawnSync("sh", ["-c", this.map(cmd)], { env: this.shellEnv(), stdio: "ignore", timeout: 30000 });
    },
    close: async () => {},
  });
}
