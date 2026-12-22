// The host bridge's TCP listener when the kernel refuses a socket: an LD_PRELOAD shim makes
// socket(AF_INET) fail, and the bridge must name that failure and fall back to the link stream only.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../host/testing.ts";
import { killAll, tmpDir } from "../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BIN = tmpDir("pcd-listen-");
const BRIDGE = join(BIN, "pcdisplay_bridge_host");
const SHIM = join(BIN, "nosocket.so");
const procs: ChildProcess[] = [];

before(() => {
  execFileSync(join(REPO, "mods/pcdisplay/bridge/build.sh"), [BIN], { stdio: "ignore" });
  writeFileSync(join(BIN, "nosocket.c"), `#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <sys/socket.h>
int socket(int domain, int type, int protocol) {
    if (domain == AF_INET) { errno = EMFILE; return -1; }
    int (*real)(int, int, int) = (int (*)(int, int, int))dlsym(RTLD_NEXT, "socket");
    return real(domain, type, protocol);
}
`);
  execFileSync("cc", ["-shared", "-fPIC", "-o", SHIM, join(BIN, "nosocket.c"), "-ldl"]);
});
after(async () => {
  await killAll(procs);
  rmSync(BIN, { recursive: true, force: true });
});

test("a refused socket is reported as such and the bridge stays up for the link stream", { timeout: 30_000 }, async () => {
  const run = tmpDir("pcd-listen-run-");
  mkdirSync(join(run, "pcdisplay"));
  const b = spawn(BRIDGE, ["-V", "-p", "0", "-l", "-"], {
    env: { ...process.env, LD_PRELOAD: SHIM, TG_RUN_ROOT: run, TG_RUN_DIR: join(run, "pcdisplay") },
    stdio: ["ignore", "ignore", "pipe"],
  });
  procs.push(b);
  let err = "";
  b.stderr!.on("data", (d: Buffer) => { err += d.toString(); });
  const end = Date.now() + 10_000;
  while (!/link stream only/.test(err) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.equal(b.exitCode, null, err);
  b.kill("SIGTERM");
  rmSync(run, { recursive: true, force: true });
  assert.match(err, /socket: Too many open files \(link stream only\)/);
  assert.doesNotMatch(err, /bind\/listen/);
});
