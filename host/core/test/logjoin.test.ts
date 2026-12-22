// A log follow: the history (read after the Subscribe) and the live lines join without a line lost
// or shown twice; only the run that came both ways is dropped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LogJoin } from "../src/goggles.ts";

const follow = (history: string[], live: string[]) => {
  const j = new LogJoin(history);
  return live.flatMap((l) => j.push(l));
};

test("a later line equal to a history line is shown", () => {
  assert.deepEqual(follow(["a", "tick", "b"], ["tick", "c", "tick"]), ["tick", "c", "tick"]);
  assert.deepEqual(follow(["tick"], ["x", "tick", "tick"]), ["x", "tick", "tick"]);
});

test("the history's last lines that also came live are dropped once", () => {
  assert.deepEqual(follow(["a", "b", "c"], ["b", "c", "d", "b", "c"]), ["d", "b", "c"]);
  assert.deepEqual(follow(["a", "b", "c"], ["c", "c"]), ["c"]);
  assert.deepEqual(follow(["a", "a"], ["a", "a", "a"]), ["a", "a"]);
});

test("without overlap every live line is shown, a held run included", () => {
  assert.deepEqual(follow(["a", "b", "c"], ["a", "b", "x"]), ["a", "b", "x"]);
  assert.deepEqual(follow([], ["a", "a"]), ["a", "a"]);
});
