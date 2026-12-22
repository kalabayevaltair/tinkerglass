import assert from "node:assert/strict";
import { test } from "node:test";
import { supportsFirmware, validateManifest } from "../src/mod/manifest.ts";

const example = (platforms: Record<string, string>) => validateManifest({
  schema: 3, sdk: "^1.5.0", id: "example", name: "Example", version: "1.0.0",
  summary: "test", platforms, build: { preload: { src: ["main.c"] } },
});

test("padded decimal firmware matches only on a declared platform", () => {
  const m = example({ zv300: "1.0.900", zv902: "1.0.1600" });
  assert.ok(supportsFirmware(m, "zv300", "01.00.0900"));
  assert.ok(supportsFirmware(m, "zv902", "01.00.1600"));
  assert.ok(!supportsFirmware(m, "zv902", "01.00.0900"));
  assert.ok(!supportsFirmware(m, "zv300", "01.00.1600"));
  for (const id of ["", "n3", "e3t_zv300", "unknown"]) {
    assert.ok(!supportsFirmware(m, id, "01.00.0900"));
  }
});

test("non-decimal or incomplete firmware cannot masquerade as a version, even with a wildcard", () => {
  for (const range of ["1.0.900", "*"]) {
    const m = example({ zv300: range });
    for (const v of ["1..900", "1. .900", "1.0.9e2", "1.0.0x384", "1.0.+900", "1.0.900\n",
      "1.0.900 ", "1.0", "1.0.900.0", "", "1.0.9007199254740993"]) {
      assert.equal(supportsFirmware(m, "zv300", v), false, JSON.stringify({ range, v }));
    }
  }
});
