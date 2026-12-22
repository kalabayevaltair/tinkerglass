import assert from "node:assert/strict";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { genMod, genModHeader, modContractHeader } from "../src/gen.ts";

const root = join(import.meta.dirname, "../../..");

test("a mod contract becomes TG_<BLOCK>_<KEY> defines", () => {
  const h = genModHeader("my_mod", {
    $comment: "ignored",
    my_mod: { state: "my_mod.state", poll_ms: 250, $note: "ignored" },
    limit: { my_mod_frames: [1, 2, 4], my_mod_names: ["a", "b"] },
  });
  assert.match(h, /^#ifndef TG_MY_MOD_CONTRACT_H$/m);
  assert.match(h, /^#define TG_MY_MOD_STATE "my_mod.state"$/m);
  assert.match(h, /^#define TG_MY_MOD_POLL_MS 250$/m);
  assert.match(h, /^#define TG_LIMIT_MY_MOD_FRAMES_COUNT 3$/m);
  assert.match(h, /^#define TG_LIMIT_MY_MOD_FRAMES \{ 1, 2, 4 \}$/m);
  assert.match(h, /^#define TG_LIMIT_MY_MOD_NAMES \{ "a", "b" \}$/m);
  assert.doesNotMatch(h, /COMMENT|NOTE/);
});

test("a mod contract cannot redefine a platform name", () => {
  assert.throws(() => genModHeader("my_mod", { path: { current: "/x" } }), /TG_PATH_CURRENT is a platform contract name/);
});

test("two keys that map to one name are refused", () => {
  assert.throws(() => genModHeader("my_mod", { a: { b_c: 1 }, a_b: { c: 2 } }), /TG_A_B_C is defined twice/);
});

test("a key that maps to the include guard is refused", () => {
  assert.throws(() => genModHeader("my_mod", { my_mod: { contract_h: 0 } }), /TG_MY_MOD_CONTRACT_H is defined twice/);
});

test("a string that is not printable ASCII is refused: it would not be a C string literal", () => {
  assert.throws(() => genModHeader("my_mod", { my_mod: { reset: "\u001b[0m" } }), /contract.json/);
  assert.throws(() => genModHeader("my_mod", { my_mod: { names: ["a", "b\u0000"] } }), /contract.json/);
  assert.throws(() => genModHeader("my_mod", { my_mod: { del: "a\u007f" } }), /contract.json/);
  assert.throws(() => genModHeader("my_mod", { my_mod: { half: "\ud800" } }), /contract.json/);
  assert.throws(() => genModHeader("my_mod", { my_mod: { name: "café" } }), /contract.json/);
  assert.match(genModHeader("my_mod", { my_mod: { quoted: "a \"b\" \\c ~" } }), /^#define TG_MY_MOD_QUOTED "a \\"b\\" \\\\c ~"$/m);
});

test("the schema refuses nested objects and odd names", () => {
  assert.throws(() => genModHeader("my_mod", { block: { key: { zv902: { nested: 1 } } } }), /contract.json/);
  assert.throws(() => genModHeader("my_mod", { Block: { key: 1 } }), /contract.json/);
  assert.throws(() => genModHeader("my_mod", { block: 1 }), /contract.json/);
});

test("a value can map platform IDs; the target platform's value is emitted", () => {
  const contract = { block: { key: { zv902: 1, zv300: 2 }, name: { zv902: "a", zv300: "b" }, arr: { zv902: [1, 2], zv300: [3, 4, 5] } } };
  const h902 = genModHeader("my_mod", contract, "zv902");
  assert.match(h902, /^#define TG_BLOCK_KEY 1$/m);
  assert.match(h902, /^#define TG_BLOCK_NAME "a"$/m);
  assert.match(h902, /^#define TG_BLOCK_ARR_COUNT 2$/m);
  const h300 = genModHeader("my_mod", contract, "zv300");
  assert.match(h300, /^#define TG_BLOCK_KEY 2$/m);
  assert.match(h300, /^#define TG_BLOCK_NAME "b"$/m);
  assert.match(h300, /^#define TG_BLOCK_ARR_COUNT 3$/m);
  assert.match(h300, /^#define TG_BLOCK_ARR \{ 3, 4, 5 \}$/m);
  assert.throws(() => genModHeader("my_mod", { block: { key: { zv902: 1 } } }, "zv300"), /has no value for platform zv300/);
});

test("genMod writes the header into the mod's gen/ and reports drift in check mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-mod-contract-"));
  try {
    assert.deepEqual(genMod(dir, "my_mod", false), []);
    writeFileSync(join(dir, "contract.json"), JSON.stringify({ my_mod: { x: 1 } }));
    assert.deepEqual(genMod(dir, "my_mod", true), [{ path: "my_mod/gen/tg_my_mod_contract.h", changed: true }]);
    assert.ok(!existsSync(join(dir, "gen")));
    assert.equal(genMod(dir, "my_mod", false)[0].changed, true);
    assert.match(readFileSync(join(dir, "gen/tg_my_mod_contract.h"), "utf8"), /#define TG_MY_MOD_X 1/);
    assert.equal(genMod(dir, "my_mod", true)[0].changed, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const modId = (dir: string) => (JSON.parse(readFileSync(join(dir, "mod.json"), "utf8")) as { id: string }).id;

test("every tracked mod's committed contract header is current", () => {
  for (const f of globSync("mods/*/contract.json", { cwd: root })) {
    const dir = join(root, dirname(f));
    for (const g of genMod(dir, modId(dir), true)) assert.equal(g.changed, false, `${basename(dir)}: run tg dev build --experimental and commit ${g.path}`);
  }
});

test("every committed mod contract header has its contract.json", () => {
  for (const f of globSync("mods/*/gen/tg_*_contract.h", { cwd: root })) {
    const dir = join(root, dirname(dirname(f)));
    assert.ok(existsSync(join(dir, "contract.json")) && f.endsWith(modContractHeader(modId(dir))), `${f}: no contract.json generates it; delete it`);
  }
});
