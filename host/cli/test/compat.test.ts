import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function runCli(args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "host/cli/src/main.ts", ...args], {
    cwd: REPO, encoding: "utf8", timeout: 30000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("tg dev check --json reports N3 findings and supports --target=g3", () => {
  const n3 = runCli(["dev", "check", "--json", "template"]);
  assert.equal(n3.code, 1, n3.err);
  const report = JSON.parse(n3.out);
  assert.equal(report.ok, false);
  assert.equal(report.target, "n3");
  assert.equal(report.platform, "zv300");
  assert.equal(report.reports[0].profile.platform, "zv300");
  assert.equal(report.reports.length, 1);
  assert.equal(report.reports[0].issues[0].rule, "manifest.platform-missing");

  const g3 = runCli(["dev", "check", "--json", "--target=g3", "template"]);
  assert.equal(g3.code, 0, g3.err);
  assert.equal(JSON.parse(g3.out).ok, true);
});

test("tg dev check --strict fails on warnings, --list-rules and bad options behave", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-cli-compat-"));
  try {
    writeFileSync(join(dir, "mod.json"), JSON.stringify({
      schema: 3, sdk: "^1.0.0", id: "warnonly", name: "Warn only", version: "1.0.0", summary: "test",
      platforms: { zv300: "1.0.900" }, build: { preload: { src: ["main.c"] } },
    }));
    writeFileSync(join(dir, "main.c"), "const char *g3 = \"ZV902Resources_GetBackgroundExternalBitmap\";\n");
    const relaxed = runCli(["dev", "check", "--json", `--dir=${dir}`]);
    assert.equal(relaxed.code, 0, relaxed.err);
    const r1 = JSON.parse(relaxed.out);
    assert.equal(r1.ok, true);
    assert.equal(r1.summary.warnings, 1);
    const strict = runCli(["dev", "check", "--json", "--strict", `--dir=${dir}`]);
    assert.equal(strict.code, 1, strict.err);
    assert.equal(JSON.parse(strict.out).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const list = runCli(["dev", "check", "--list-rules", "--json"]);
  assert.equal(list.code, 0);
  const rules = JSON.parse(list.out).rules as { id: string; description: string }[];
  assert.ok(rules.some((r) => r.id === "n3.selinux-bypass"));
  assert.ok(rules.every((r) => r.description));

  const bad = runCli(["dev", "check", "--target=x", "--json"]);
  assert.equal(bad.code, 1);
  assert.match(JSON.parse(bad.out).error, /--target/);
  const both = runCli(["dev", "check", "--dir=a", "--release=b", "--json"]);
  assert.equal(both.code, 1);
  assert.match(JSON.parse(both.out).error, /cannot be used with/);
});
