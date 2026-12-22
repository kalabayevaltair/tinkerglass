// When the page goes back from ADB to the control link (lib/transport.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { linkCanTakeOver } from "../src/lib/transport.ts";

test("back on the link once the mods run in the tinkerglass USB mode", () => {
  const s = { running: true, usbActive: true, outdated: false };
  assert.equal(linkCanTakeOver(s), true);
  for (const k of ["running", "usbActive"] as const) assert.equal(linkCanTakeOver({ ...s, [k]: false }), false);
  assert.equal(linkCanTakeOver({ ...s, outdated: true }), false);
});
