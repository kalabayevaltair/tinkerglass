// tg_ui_open_canvas on the host: fonts and a transparent canvas, nothing taken. Run: pnpm test
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("tg-canvas-");
const BIN = join(TMP, "canvas");

before(() => {
  execFileSync("cc", [
    "-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", "-Wno-format-truncation", "-std=gnu11",
    "-I", join(REPO, "device/sdk"), "-I", join(REPO, "device/runtime/common"), "-I", join(REPO, "device/lib/ui"),
    "-o", BIN, join(REPO, "device/lib/ui/test/canvas_test.c"), join(REPO, "device/lib/ui/ui.c"),
    join(REPO, "device/lib/ui/draw.c"), join(REPO, "device/runtime/common/tgc.c"), "-lm", "-lpthread",
  ], { stdio: "inherit" });
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("a canvas starts transparent, draws with the fonts, presents nothing and takes nothing", () => {
  const root = join(TMP, "root"), run = join(root, "data/tinkerglass/run");
  mkdirSync(join(run, "display"), { recursive: true });
  mkdirSync(join(root, "data/tinkerglass/log"), { recursive: true });
  const p = spawnSync(BIN, [], {
    env: { ...process.env, TG_ROOT: root, TG_RUN_ROOT: run, TG_UI_FONTS: join(REPO, "device/lib/ui/font") },
    encoding: "utf8",
  });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  // straight alpha over transparency keeps the colour's own alpha (the overlay card premultiplies)
  assert.equal(p.stdout, "palette=5fd4c4/112233 corner=40/20 styled=0/1 invalid=0\nblank=0 text_w=1 drawn=1 half_alpha=128 present=-1 key=1\n");
  assert.deepEqual(readdirSync(join(run, "display")), [], "no lease, no popup");
});

test("no fonts: NULL", () => {
  const p = spawnSync(BIN, [], { env: { ...process.env, TG_ROOT: TMP, TG_UI_FONTS: join(TMP, "none") }, encoding: "utf8" });
  assert.equal(p.status, 1);
  assert.equal(p.stdout, "open failed\n");
});
