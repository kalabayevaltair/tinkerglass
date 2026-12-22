// The page's own log kept in sessionStorage across a reload (lib/keptlog.ts): bounded, and a
// broken or missing store gives an empty log instead of an error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LINES, keepLog, keptLog } from "../src/lib/keptlog.ts";

test("the page's log survives a reload, only its last lines, and a broken store is no log", () => {
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  assert.deepEqual(keptLog(store), []);
  keepLog(Array.from({ length: LINES + 50 }, (_, i) => `line ${i}`), store);
  const kept = keptLog(store);
  assert.equal(kept.length, LINES);
  assert.equal(kept[0], "line 50");
  assert.equal(kept.at(-1), `line ${LINES + 49}`);
  m.set("tg.log", "{not json");
  assert.deepEqual(keptLog(store), []);
  assert.deepEqual(keptLog(undefined), []);
  keepLog(["x"], { setItem: () => { throw new Error("quota"); } });
});

test("a browser that denies sessionStorage (its getter throws) gives an empty log", () => {
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("SecurityError"); } });
  try {
    assert.deepEqual(keptLog(), []);
    keepLog(["x"]);
  } finally { delete (globalThis as { sessionStorage?: unknown }).sessionStorage; }
});
