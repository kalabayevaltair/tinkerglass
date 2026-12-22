import assert from "node:assert/strict";
import { test } from "node:test";
import { modIcon } from "../src/lib/mod-icons.ts";

test("modIcon maps known first-party mod IDs and falls back to puzzle", () => {
  assert.equal(modIcon("pcdisplay"), "monitor");
  assert.equal(modIcon("background"), "image");
  assert.equal(modIcon("sounds"), "bolt");
  assert.equal(modIcon("osd_fonts"), "type");
  assert.equal(modIcon("analog"), "radio");
  assert.equal(modIcon("network"), "wifi");
  assert.equal(modIcon("screencast"), "cast");
  assert.equal(modIcon("aircraft_list"), "plane");
  assert.equal(modIcon("unknown_mod"), "puzzle");
  assert.equal(modIcon("constructor"), "puzzle");
  assert.equal(modIcon("toString"), "puzzle");
});
