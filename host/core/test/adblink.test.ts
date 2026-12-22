// connectAdb: the host's server is pushed when missing or damaged, used as it is otherwise.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { connectAdb, serverPath } from "../src/adblink.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { ClientMessage, FrameReader, PROTOCOL, Role, ServerMessage, frame, type Pipe } from "../src/link.ts";

const sha = (d: Uint8Array) => createHash("sha256").update(d).digest("hex");

/** Files in memory; the shell knows the few commands connectAdb runs; the server answers the Hello. */
class Goggles implements Device {
  readonly label = "test";
  readonly files = new Map<string, { data: Uint8Array; mode: number }>();
  pushes = 0;
  started: string[] = [];
  async sh(cmd: string): Promise<ShellResult> {
    let m = /^\[ -x '([^']+)' \] && sha256sum '([^']+)'$/.exec(cmd);
    if (m) {
      const f = this.files.get(m[1]);
      return f && f.mode & 0o100 ? { out: `${sha(f.data)}  ${m[1]}\n`, code: 0 } : { out: "", code: 1 };
    }
    m = /^mv -f '([^']+)' '([^']+)'$/.exec(cmd);
    if (m) {
      this.files.set(m[2], this.files.get(m[1])!);
      this.files.delete(m[1]);
      return { out: "", code: 0 };
    }
    m = /^chmod ([0-7]+) '([^']+)'$/.exec(cmd);
    if (m) {
      const f = this.files.get(m[2]);
      if (f) f.mode = Number.parseInt(m[1], 8);
      return { out: "", code: 0 };
    }
    throw new Error(`unexpected command: ${cmd}`);
  }
  async push(path: string, data: Uint8Array) { this.pushes++; this.files.set(path, { data, mode: 0o644 }); }
  async pull(): Promise<Uint8Array> { throw new Error("no pull"); }
  async connectServer(cmd: string, ready: string, socket: string): Promise<Pipe> {
    this.started.push(cmd);
    assert.equal(cmd, `'${[...this.files.keys()][0]}' --socket ${socket}`);
    assert.equal(ready, `listening ${socket}`);
    assert.match(socket, /^tinkerglass-[0-9a-f]{16}$/);
    const reader = new FrameReader();
    const out: Uint8Array[] = [];
    return {
      async send(d) {
        for (const f of reader.push(d))
          if (ClientMessage.decode(f.payload).body?.$case === "hello")
            out.push(frame(ServerMessage.encode({ body: { $case: "welcome", value: { protocol: PROTOCOL, version: "test" } } }).finish()));
      },
      async recv() { return out.shift() ?? new Promise<Uint8Array>(() => {}); },
      async close() {},
    };
  }
}

test("the server is pushed when missing or damaged, and used as it is when intact", async () => {
  const data = Uint8Array.from({ length: 1000 }, (_, i) => i & 0xff);
  const server = { data, sha256: sha(data) };
  const bin = serverPath(server.sha256);
  const g = new Goggles();
  const connect = async () => (await connectAdb(g, server, Role.CLI, "tg test")).close();

  await connect();
  assert.equal(g.pushes, 1, "missing: pushed");
  assert.deepEqual(g.files.get(bin)?.data, data);
  assert.deepEqual([...g.files.keys()], [bin], "no upload left under its temporary name");

  await connect();
  assert.equal(g.pushes, 1, "intact: used as it is");
  assert.notEqual(g.started[0].split(" ").pop(), g.started[1].split(" ").pop(), "a new socket name each time");

  g.files.set(bin, { data: data.slice(0, 400), mode: 0o755 });
  await connect();
  assert.equal(g.pushes, 2, "cut short: pushed again");
  assert.deepEqual(g.files.get(bin)?.data, data);

  g.files.set(bin, { data, mode: 0o644 });
  await connect();
  assert.equal(g.pushes, 3, "not executable: pushed again");
});
