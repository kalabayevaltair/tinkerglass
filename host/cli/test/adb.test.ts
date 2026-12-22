import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { device } from "../../core/src/contract.ts";
import { readyLine, socketPipe } from "../src/adb.ts";
import { main } from "../src/cli.ts";

test("tg adb --serial opens only the matching DJI USB device, never a fallback", async () => {
  const fake = `export class WebUSB {
    async getDevices() {
      return [[${device.usb.vid}, "other"], [${device.usb.vid}, "chosen"], [0, "missing"]].map(([vendorId, serialNumber]) => ({
        vendorId, serialNumber, productName: "Goggles", async open() { throw Error("opened " + serialNumber); }
      }));
    }
  }`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === "usb" ? { url: `data:text/javascript,${encodeURIComponent(fake)}`, shortCircuit: true }
      : next(specifier, context);
  } });
  try {
    const adb = async (serial: string) => {
      const said: string[] = [];
      const code = await main(["adb", `--serial=${serial}`], (text) => { said.push(text); });
      return { code, said: said.at(-1) ?? "" };
    };
    assert.deepEqual(await adb("chosen"), { code: 1, said: "error: opened chosen" });
    const missing = await adb("missing");
    assert.equal(missing.code, 1);
    assert.match(missing.said, /no DJI USB device matches/);
  } finally {
    hook.deregister();
  }
});

test("a server program that cannot start fails the readiness wait, not the process", async () => {
  const p = spawn(join(tmpdir(), "tg-no-such-program"), [], { stdio: ["pipe", "pipe", "pipe"] });
  await assert.rejects(readyLine(p, "listening", 5000, "the server"), /^Error: the server could not start: spawn .* ENOENT$/);
});

test("frames still on their way when the server's shell ends are read before the pipe fails", async () => {
  const server = createServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const accepted = new Promise<Socket>((ok) => server.once("connection", ok));
  const sock = connect((server.address() as AddressInfo).port, "127.0.0.1");
  await new Promise<void>((ok) => sock.once("connect", ok));
  const far = await accepted;
  const shell = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), exitCode: 1, signalCode: null,
  }) as unknown as ChildProcessWithoutNullStreams;
  try {
    const pipe = socketPipe(sock, shell, "the goggles' server");
    shell.emit("close", 1, null);
    await new Promise((ok) => setTimeout(ok, 50));
    far.end(Buffer.from("last frames"));
    assert.equal(new TextDecoder().decode(await pipe.recv()), "last frames");
    await assert.rejects(pipe.recv(), /the goggles' server ended \(exit 1\)/);
  } finally { far.destroy(); sock.destroy(); server.close(); }
});
