// The server of tg's reads: its key (what it is built from) and the cache that skips the build.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cachedServer, serverKey } from "../src/treeserver.ts";
import { tmpDir } from "../../leftovers.ts";

function repo(): string {
  const dir = tmpDir("treeserver-");
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
  git("init", "-q");
  for (const [f, c] of Object.entries({ "package.json": '{"version":"1.0.0"}', ".gitignore": "out/\n*.o\n", "device/core/link/link.c": "int main;\n", "contract/device.json": "{}\n", "mods/x/x.c": "x\n" })) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  git("add", "-A");
  git("commit", "-qm", "first");
  return dir;
}

test("the server's key: device/ and contract/ files, tracked or new, not ignored ones or mods", () => {
  const dir = repo();
  const k0 = serverKey(dir, "/ndk/27");
  assert.equal(serverKey(dir, "/ndk/27"), k0, "an unchanged tree: the same key");
  assert.notEqual(serverKey(dir, "/ndk/28"), k0, "another NDK");
  writeFileSync(join(dir, "mods/x/x.c"), "changed\n");
  writeFileSync(join(dir, "device/core/link/link.o"), "ignored");
  assert.equal(serverKey(dir, "/ndk/27"), k0, "mods and ignored files do not count");
  writeFileSync(join(dir, "device/core/link/new.h"), "#define X 1\n");
  const k1 = serverKey(dir, "/ndk/27");
  assert.notEqual(k1, k0, "a new file counts before it is added");
  writeFileSync(join(dir, "contract/device.json"), '{"a":1}\n');
  assert.notEqual(serverKey(dir, "/ndk/27"), k1, "a changed contract");
});

test("the cache: an unchanged key builds nothing; a new key or a damaged binary builds again", async () => {
  const out = join(repo(), "out");
  let made = 0;
  const make = async () => {
    made++;
    const data = new TextEncoder().encode(`server ${made}`);
    return { server: { data, sha256: createHash("sha256").update(data).digest("hex") }, version: `v${made}` };
  };
  const a = await cachedServer(out, "k1", make);
  assert.deepEqual([made, a.cached, a.version], [1, false, "v1"]);
  const b = await cachedServer(out, "k1", make);
  assert.deepEqual([made, b.cached, b.version, new TextDecoder().decode(b.server.data)], [1, true, "v1", "server 1"]);
  assert.equal(b.server.sha256, a.server.sha256);
  const c = await cachedServer(out, "k2", make);
  assert.deepEqual([made, c.cached, c.version], [2, false, "v2"]);
  writeFileSync(join(out, "cache/server/tinkerglass_link"), "cut sh");
  const d = await cachedServer(out, "k2", make);
  assert.deepEqual([made, d.cached], [3, false], "a binary that does not match its sha256 is made again");
});
