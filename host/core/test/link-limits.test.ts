// What the client refuses or cuts off itself: a request the server could not decode (a field
// beyond nanopb.options' room), a shell command's output beyond SHELL_OUT_MAX.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ClientMessage, ServerMessage } from "../src/gen/tinkerglass-control.ts";
import { Code, CommitUnconfirmed, ControlLink, FIELD_MAX, FILE_CHUNK, FrameReader, LinkError, PROTOCOL, Role, SHELL_OUT_MAX, TIMEOUTS, frame, utf8Prefix, type Pipe, type Request } from "../src/link.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** A scripted server: `answer` gets each request and returns the messages to send back. */
function fakeServer(answer: (q: Request) => ServerMessage[]) {
  const reader = new FrameReader();
  const out: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  const push = (m: ServerMessage) => { out.push(frame(ServerMessage.encode(m).finish())); wake?.(); };
  const requests: Request[] = [];
  const pipe: Pipe = {
    async send(data) {
      for (const f of reader.push(data)) {
        const m = ClientMessage.decode(f.payload).body;
        if (m?.$case === "hello") push({ body: { $case: "welcome", value: { protocol: PROTOCOL, version: "test" } } });
        if (m?.$case === "request") { requests.push(m.value); for (const r of answer(m.value)) push(r); }
      }
    },
    async recv() {
      while (!out.length) await new Promise<void>((ok) => { wake = ok; });
      return out.shift()!;
    },
    close: async () => {},
  };
  return { link: new ControlLink(pipe), requests, push };
}

test("shellExec fails once the output passes SHELL_OUT_MAX, at once and with why", async () => {
  const chunk = new Uint8Array(8192).fill(0x78);
  const { link } = fakeServer((q) => [
    ...Array.from({ length: SHELL_OUT_MAX / chunk.length + 1 }, () => ({
      body: { $case: "event" as const, value: { body: { $case: "shell" as const, value: { id: q.id, session: 0, data: chunk, exited: false, exitCode: 0 } } } },
    })),
    // never answered: the failure must not wait for the timeout
  ]);
  await link.hello(Role.CLI, "test", 500);
  const t0 = Date.now();
  await assert.rejects(link.shellExec("yes"), /running a shell command: the command's output is over 16 MiB/);
  assert.ok(Date.now() - t0 < 5000, `after ${Date.now() - t0} ms`);
  assert.equal(link.lost, null, "the link goes on");
});

test("the client's field limits are the server's (nanopb.options), each field of those requests listed", () => {
  const options = new Map<string, { size?: number; count?: number }>();
  for (const line of readFileSync(join(REPO, "device/core/link/nanopb.options"), "utf8").split("\n")) {
    const m = /^tinkerglass\.control\.v1\.(\w+\.\w+)\s+(.*)$/.exec(line);
    if (!m) continue;
    options.set(m[1], { size: Number(/max_size:(\d+)/.exec(m[2])?.[1]) || undefined, count: Number(/max_count:(\d+)/.exec(m[2])?.[1]) || undefined });
  }
  const nested: Record<string, string> = { "setConfig.values": "Setting" };
  const messages = new Set<string>();
  const listed = new Set<string>();
  for (const [key, max] of Object.entries(FIELD_MAX)) {
    const parts = key.replace(/#$/, "").split(".");
    const msg = parts.length > 2 ? nested[`${parts[0]}.${parts[1]}`] : parts[0][0].toUpperCase() + parts[0].slice(1);
    const name = `${msg}.${parts.at(-1)!.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
    messages.add(msg);
    listed.add(`${name}${key.endsWith("#") ? "#" : ""}`);
    assert.equal(key.endsWith("#") ? options.get(name)?.count : options.get(name)?.size, max, key);
  }
  for (const [name, o] of options) {
    if (!messages.has(name.split(".")[0])) continue;
    if (o.size) assert.ok(listed.has(name), `${name} max_size is missing in FIELD_MAX`);
    if (o.count) assert.ok(listed.has(`${name}#`), `${name} max_count is missing in FIELD_MAX`);
  }
});

test("a field the server could not decode fails at once, nothing sent", async () => {
  const { link, requests } = fakeServer((q) => [{
    body: { $case: "response", value: { id: q.id, code: Code.OK, message: "", body: { $case: "shellExit", value: { exitCode: 0 } } } },
  }]);
  await link.hello(Role.CLI, "test", 500);
  await assert.rejects(link.shellExec("x".repeat(8192)),
    (e: LinkError) => e.code === Code.INVALID && /running a shell command: command is 8192 bytes; the goggles take at most 8191/.test(e.message));
  await assert.rejects(link.shellExec("ä".repeat(4096)), /command is 8192 bytes/, "bytes, not characters");
  await assert.rejects(link.setConfig("m", Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, "v"])), false),
    /saving the settings: values has 33 entries; the goggles take at most 32/);
  await assert.rejects(link.readFile(`/${"p".repeat(255)}`), /path is 256 bytes; the goggles take at most 255/);
  assert.equal(requests.length, 0);
  assert.equal((await link.shellExec("x".repeat(8191))).code, 0, "what fits goes");
  assert.equal(requests.length, 1);
});

test("shell input: a key typed during a long paste is sent after the paste's last byte", async () => {
  const ok = (id: number) => ({ body: { $case: "response" as const, value: { id, code: Code.OK, message: "" } } });
  const { link, requests, push } = fakeServer((q) => {
    if (q.body?.$case === "shellOpen") {
      return [{ body: { $case: "response", value: { id: q.id, code: Code.OK, message: "", body: { $case: "shellOpened", value: { session: 7 } } } } }];
    }
    if (q.body?.$case === "shellClose") return [ok(q.id)];
    return [];                                  // ShellInput answers are released below
  });
  await link.hello(Role.CLI, "test", 500);
  const sh = await link.openShell({ command: "sh", onData: () => {} });
  const input = () => requests.filter((r) => r.body?.$case === "shellInput");
  const until = async (n: number) => {
    for (let i = 0; i < 200 && input().length < n; i++) await new Promise((ok) => setTimeout(ok, 5));
    assert.equal(input().length, n, `expected ${n} shell input requests`);
  };
  const paste = sh.write("a".repeat(4096 + 10));
  const key = sh.write("k");
  await until(1);
  assert.equal(input()[0].body?.$case === "shellInput" && input()[0].body.value.data.length, 4096);
  push(ok(input()[0].id));
  await until(2);
  assert.equal(input()[1].body?.$case === "shellInput" && input()[1].body.value.data.length, 10, "the paste's second piece, not the key");
  push(ok(input()[1].id));
  await until(3);
  const last = input()[2].body;
  assert.equal(last?.$case === "shellInput" && new TextDecoder().decode(last.value.data), "k");
  push(ok(input()[2].id));
  await paste;
  await key;
  await sh.close();
});

test("a commit without an answer ends at its deadline as unconfirmed, not failed", async (t) => {
  const { link } = fakeServer(() => []);
  await link.hello(Role.CLI, "test", 500);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const commit = link.commit("/stage", false);
  t.mock.timers.tick(TIMEOUTS.commit - 1);
  let settled = false;
  void commit.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, "still waiting just before the deadline");
  t.mock.timers.tick(1);
  await assert.rejects(commit, (e: Error) => e instanceof CommitUnconfirmed && /commit: no answer in 10 minutes; its result is unconfirmed/.test(e.message));
});

test("a commit whose link goes before the answer is unconfirmed too", async () => {
  const { link, push } = fakeServer(() => []);
  await link.hello(Role.CLI, "test", 500);
  const commit = link.commit("/stage", false);
  await new Promise((ok) => setTimeout(ok, 10));
  push({ body: { $case: "event", value: { body: { $case: "closing", value: { reason: "the session stops" } } } } });
  await assert.rejects(commit, (e: Error) => e instanceof CommitUnconfirmed && /the link went before the answer \(the session stops\)/.test(e.message));
});

test("the journal line is cut within the field's UTF-8 room, between characters", async () => {
  assert.equal(utf8Prefix("abc", 3), "abc");
  assert.equal(utf8Prefix("aä", 2), "a");
  assert.equal(utf8Prefix("a😀b", 4), "a");
  const { link, requests } = fakeServer((q) => [{ body: { $case: "response", value: { id: q.id, code: Code.OK, message: "" } } }]);
  await link.hello(Role.CLI, "test", 500);
  await link.journal("ä".repeat(400));
  const text = requests[0].body?.$case === "journal" ? requests[0].body.value.text : "";
  assert.equal(text, "ä".repeat(149));
  assert.ok(new TextEncoder().encode(text).length <= FIELD_MAX["journal.text"] - 1);
});

test("a progress callback that throws fails the write after every piece in flight was answered", async () => {
  const held: number[] = [];
  const { link, requests, push } = fakeServer((q) => { held.push(q.id); return []; });
  await link.hello(Role.CLI, "test", 500);
  const answer = (id: number) => push({ body: { $case: "response", value: { id, code: Code.OK, message: "" } } });
  let settled = false;
  const write = link.writeFile("/f", new Uint8Array(FILE_CHUNK * 4), () => { throw new Error("progress broke"); });
  void write.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 100 && held.length < 3; i++) await new Promise((ok) => setTimeout(ok, 5));
  assert.equal(held.length, 3, "the window's pieces are on their way");
  answer(held[0]);
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(settled, false, "waits for the other pieces in flight");
  for (const id of held.slice(1)) answer(id);
  await assert.rejects(write, /progress broke/);
  assert.ok(!requests.some((r) => r.body?.$case === "writeFile" && r.body.value.last), "never published");
});

test("a progress callback that throws a falsy value still fails the write, with that value", async () => {
  const { link, requests } = fakeServer((q) => [{ body: { $case: "response", value: { id: q.id, code: Code.OK, message: "" } } }]);
  await link.hello(Role.CLI, "test", 500);
  for (const thrown of [undefined, null, 0, ""]) {
    const before = requests.length;
    const err = await link.writeFile("/f", new Uint8Array(FILE_CHUNK * 3), () => { throw thrown; }).then(() => "resolved", (e: unknown) => ({ e }));
    assert.deepEqual(err, { e: thrown });
    assert.ok(!requests.slice(before).some((r) => r.body?.$case === "writeFile" && r.body.value.last), "never published");
  }
});

test("a progress callback that throws leaves the link and its request alone", async () => {
  const { link } = fakeServer((q) => q.body?.$case === "start" ? [
    { body: { $case: "event", value: { body: { $case: "progress", value: { request: q.id, step: "starting", writing: false } } } } },
    { body: { $case: "response", value: { id: q.id, code: Code.OK, message: "started" } } },
  ] : [{ body: { $case: "response", value: { id: q.id, code: Code.OK, message: "" } } }]);
  await link.hello(Role.CLI, "test", 500);
  assert.equal(await link.start(() => { throw new Error("view broke"); }), "started");
  assert.equal(link.lost, null);
  await link.removeFile("/f");
});

test("an event listener that throws leaves the link and the other listeners alone", async () => {
  const { link, push } = fakeServer((q) => [{ body: { $case: "response", value: { id: q.id, code: Code.OK, message: "" } } }]);
  await link.hello(Role.CLI, "test", 500);
  const heard: string[] = [];
  link.onEvent(() => { throw new Error("listener broke"); });
  link.onEvent((e) => heard.push(e.$case));
  push({ body: { $case: "event", value: { body: { $case: "config", value: {} } } } });
  await link.removeFile("/f");
  assert.deepEqual(heard, ["config"]);
  assert.equal(link.lost, null);
});
