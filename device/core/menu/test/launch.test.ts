// core.menu on the host: which menu-file entries go into the More menu, and its launch requests
// (device/sdk/tg_request.h): every request is started once, none replaces or removes another.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("menu-launch-");
const BIN = join(TMP, "launch");
before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Wno-unused-function", "-Wno-format-truncation", "-Werror", "-std=gnu11", "-U_FORTIFY_SOURCE",
    "-DTG_HOST", "-I", resolve(HERE, "../../../sdk"), "-I", resolve(HERE, "../../../runtime/common"),
    "-o", BIN, resolve(HERE, "launch_driver.c"), resolve(HERE, "../../../runtime/common/tgc.c"), "-ldl", "-lpthread"]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

// The app is a detached process (core.menu double-forks it): poll for what it wrote.
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 100 && !ok(); i++) await sleep(20);
  assert.ok(ok(), what);
}

function setup() {
  const dir = mkdtempSync(join(TMP, "run-"));
  const out = join(dir, "out"), by = join(dir, "by"), app = join(dir, "app");
  writeFileSync(app, `#!/bin/sh\necho "$*" >> "${out}"\necho "$* $TG_LAUNCHED_BY" >> "${by}"\n`);
  chmodSync(app, 0o755);
  const drive = (...cmds: string[]) =>
    execFileSync(BIN, [join(dir, "launch-"), app], { input: ["line demo.0|1|Demo|||mods/demo/bin/app|", ...cmds].join("\n") + "\n" })
      .toString().trim().split("\n").slice(1);
  const started = () => (existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).sort() : []);
  const left = () => readdirSync(dir).filter((f) => f.includes("launch-"));
  const launchedBy = () => (existsSync(by) ? readFileSync(by, "utf8").split("\n").filter(Boolean).sort() : []);
  return { dir, drive, started, left, launchedBy };
}

test("a request left while the worker reads another waits for its next turn", async () => {
  const { drive, started, left } = setup();
  drive("put demo.0 first", "race demo.0 second", "take");
  await until(() => started().length === 1, "the request read is started");
  assert.deepEqual(started(), ["first"]);
  assert.equal(left().length, 1, "the later one is still there, and nothing else");
  drive("take");
  await until(() => started().length === 2, "the next turn starts it");
  assert.deepEqual(left(), [], "taken requests are gone");
});

test("the console's and the console key's requests start an app as a tap does (TG_LAUNCHED_BY=menu); the PC's and tgd's are requests", async () => {
  const { drive, launchedBy } = setup();
  drive("from settings demo.0 apps", "from display demo.0 --console-key", "from link demo.0 pc", "from host demo.0 adb", "from tgd demo.0 boot", "take");
  await until(() => launchedBy().length === 5, "all five started");
  assert.deepEqual(launchedBy(), ["--console-key menu", "adb request", "apps menu", "boot request", "pc request"]);
});

test("requests from several writers at once: each started once", async () => {
  const { drive, started, left } = setup();
  drive("put demo.0 a", "put demo.0 b", "put demo c", "take", "take");
  await until(() => started().length === 3, "all three started");
  assert.deepEqual(started(), ["a", "b", "c"]);
  assert.deepEqual(left(), []);
});

test("a new UI drops every request from before it, unread, and leaves a writer's unpublished one alone", async () => {
  const { dir, drive, started, left } = setup();
  writeFileSync(join(dir, ".launch-host-1-1"), "demo.0 aside\n");
  drive(...Array.from({ length: 20 }, (_, i) => `put demo.0 old${i}`), "stale");   // more than one batch
  assert.deepEqual(left(), [".launch-host-1-1"]);
  await sleep(100);
  assert.deepEqual(started(), [], "never started");
});

test("the More menu: core entries only, and no hidden one", () => {
  const { drive } = setup();
  assert.deepEqual(drive("line core.settings.0|100|tinkerglass|||core/bin/s|", "line core.tool.0|110|Tool|||core/bin/t||hidden|",
    "line demo.1|200|Other|||mods/demo/bin/o||app|", "more core.settings.0", "more core.tool.0", "more demo.0", "more demo.1"),
    ["added", "added", "added", "more 1", "more 0", "more 0", "more 0"]);
});

test("an icon too large for the N3's sidebar is scaled to fit; a smaller one stays as it is", () => {
  const { drive } = setup();
  const red = "ff0000ff", blue = "0000ffff", clear = "00000000";
  const shrink = (w: number, h: number, maxw: number, maxh: number, px: string[]) =>
    drive(`shrink ${w} ${h} ${maxw} ${maxh} ${px.join(" ")}`)[0];
  assert.equal(shrink(2, 1, 4, 4, [red, blue]), `2 1 ${red} ${blue}`, "never enlarged");
  assert.equal(shrink(4, 2, 2, 2, [red, red, blue, blue, red, red, blue, blue]), `2 1 ${red} ${blue}`, "keeps its shape");
  assert.equal(shrink(2, 4, 8, 2, Array(8).fill(red)), `1 2 ${red} ${red}`, "the height limits too");
  assert.equal(shrink(2, 1, 1, 1, [red, clear]), "1 1 ff000080", "a half covered edge fades, it does not darken");
  assert.equal(shrink(3, 1, 2, 1, [red, blue, red]), "2 1 aa0055ff aa0055ff", "a pixel counts by the part covered");
  // in place at the sizes used on the goggles: no pixel is overwritten before it is read
  const px = Array.from({ length: 104 * 104 }, (_, i) => `${((i % 104) * 2).toString(16).padStart(2, "0")}${(Math.floor(i / 104) * 2).toString(16).padStart(2, "0")}00ff`);
  const [w, h, ...out] = shrink(104, 104, 64, 64, px).split(" ");
  assert.deepEqual([w, h, out.length], ["64", "64", 64 * 64]);
  for (const [i, v] of out.entries())
    for (const [at, pos] of [[0, i % 64], [2, Math.floor(i / 64)]]) {
      const want = ((pos + 0.5) * 104 / 64 - 0.5) * 2;
      assert.ok(Math.abs(parseInt(v.slice(at, at + 2), 16) - want) <= 1, `pixel ${i}: ${v}, want ${want}`);
    }
});
