// The control link's hello and every request are bounded as a whole: with the USB mode on but
// nothing serving the interface (mods stopped or uninstalled) the bulk write itself never
// completes, and a page that waited for it hung at "Reading what's on the goggles" or kept its
// last status because the health poll never counted a failure.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ServerMessage, Welcome as WelcomeCodec } from "../src/gen/tinkerglass-control.ts";
import { ControlLink, OutdatedGoggles, PROTOCOL, Protocol, Role, frame, type Pipe, type Welcome } from "../src/link.ts";

const never = () => new Promise<never>(() => {});

test("hello gives up when the write never completes", async () => {
  const pipe: Pipe = { send: never, recv: never, close: async () => {} };
  const t0 = Date.now();
  await assert.rejects(new ControlLink(pipe).hello(Role.WEB_APP, "test", 200), /write to the link interface never completed/);
  assert.ok(Date.now() - t0 < 1500, "within the timeout, not after it");
});

test("hello gives up when nothing answers after the write", async () => {
  const pipe: Pipe = { send: async () => {}, recv: never, close: async () => {} };
  await assert.rejects(new ControlLink(pipe).hello(Role.WEB_APP, "test", 200), /took the hello but did not answer/);
});

test("a status request gives up when the write never completes", async () => {
  const pipe: Pipe = { send: never, recv: never, close: async () => {} };
  const t0 = Date.now();
  await assert.rejects(new ControlLink(pipe).status(200), /status: the goggles did not answer the request in time \(200 ms\)/);
  assert.ok(Date.now() - t0 < 1500, "within the timeout, not after it");
});

test("a status request gives up when nothing answers after the write", async () => {
  const pipe: Pipe = { send: async () => {}, recv: never, close: async () => {} };
  await assert.rejects(new ControlLink(pipe).status(200), /status: the goggles did not answer the request in time \(200 ms\)/);
});

// After the hello, a request is bounded the same way: a write that never completes, or a link
// that is lost while the request waits, must not leave the caller hanging.
const welcomeOf = (w: Partial<Welcome>) =>
  frame(ServerMessage.encode({ body: { $case: "welcome", value: { protocol: PROTOCOL, version: "", ...w } } }).finish());

function linkWith(send: Pipe["send"], recvAfterWelcome: () => Promise<Uint8Array>, protocol: number = PROTOCOL) {
  let first = true;
  const pipe: Pipe = {
    send,
    recv: () => (first ? ((first = false), Promise.resolve(welcomeOf({ protocol, version: "9.0.0" }))) : recvAfterWelcome()),
    close: async () => {},
  };
  return new ControlLink(pipe);
}

test("hello fails when the goggles speak a newer control protocol: the app needs an update", async () => {
  const link = linkWith(async () => {}, never, PROTOCOL + 1);
  await assert.rejects(link.hello(Role.WEB_APP, "test", 200),
    new RegExp(`tinkerglass 9\\.0\\.0 with control protocol ${PROTOCOL + 1}; this app speaks ${PROTOCOL}: update the app`));
});

test("a request gives up when its write never completes", async () => {
  let sends = 0;
  const link = linkWith(() => (sends++ ? never() : Promise.resolve()), never);
  await link.hello(Role.CLI, "test", 200);
  await assert.rejects(link.status(200), /status: the goggles did not answer the request in time \(200 ms\)/);
});

test("a request fails as soon as the link is lost", async () => {
  let sends = 0;
  let lose!: (e: Error) => void;
  const link = linkWith(
    () => (sends++ ? never() : Promise.resolve()),
    () => new Promise((_, no) => { lose = no; }),
  );
  await link.hello(Role.CLI, "test", 200);
  const t0 = Date.now();
  const pending = link.status();
  await new Promise((r) => setTimeout(r, 10));
  lose(new Error("USB read: stall"));
  await assert.rejects(pending, /control link is gone: USB read: stall/);
  assert.ok(Date.now() - t0 < 1000, "not at the request's timeout");
});

test("goggles with an older control protocol are refused: they need an update first", async () => {
  // as tinkerglass 0.1.1 answers: V1's Welcome also listed capabilities (field 4), which a V2 client
  // skips (Welcome is frozen: it decodes in every protocol)
  const welcome = [...WelcomeCodec.encode({ protocol: Protocol.V1, version: "0.1.1" }).finish(), 0x22, 0x02, 0x01, 0x02];
  const old = frame(Uint8Array.from([0x0a, welcome.length, ...welcome]));
  let sent = false;
  const pipe: Pipe = {
    send: async () => {},
    recv: async () => { if (sent) return never(); sent = true; return old; },
    close: async () => {},
  };
  await assert.rejects(new ControlLink(pipe).hello(Role.WEB_APP, "test", 1000),
    (e: OutdatedGoggles) => e instanceof OutdatedGoggles && e.version === "0.1.1" && e.protocol === 1 && /update the goggles first/.test(e.message));
});
