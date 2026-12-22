import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const workflow = readFileSync(join(root, ".github/workflows/mod-release.yml"), "utf8");

function step(name: string): string {
  const section = workflow.split(`      - name: ${name}\n`)[1]?.split("\n      - name: ")[0];
  const body = section?.concat("\n").match(/        run: \|\n((?:          .*\n)+)/)?.[1];
  if (!body) throw new Error(`workflow step missing: ${name}`);
  return body.replace(/^ {10}/gm, "");
}

test("release workflow validates a mod and announces its tag on the proxy route", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-release-workflow-"));
  try {
    const platform = join(dir, "platform"), mod = join(dir, "mod"), bin = join(dir, "bin");
    mkdirSync(platform); mkdirSync(mod); mkdirSync(bin);
    symlinkSync(join(root, "host"), join(platform, "host"));
    symlinkSync(join(root, "node_modules"), join(platform, "node_modules"));
    writeFileSync(join(mod, "mod.json"), JSON.stringify({
      schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
      platforms: { zv902: "1.0.1600" }, sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
    }));
    for (const publishes of [/subject-path: platform\/out\/tinkerglass-mod\*\.zip/, /gh release create "\$GITHUB_REF_NAME" out\/tinkerglass-mod\*\.zip /])
      assert.match(workflow, publishes, "every goggles model's archive is attested and published");
    const output = join(dir, "output"), calls = join(dir, "calls");
    const env = { ...process.env, GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.0.0", GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "owner/example", MOD_PROXY: "https://proxy.example/", CALLS: calls, PATH: `${bin}:${process.env.PATH}` };
    execFileSync("sh", ["-c", step("Verify mod and release tag")], { cwd: platform, env });
    assert.match(readFileSync(output, "utf8"), /id=alpha\npanel=false/);
    for (const tag of ["v2.0.0", "1.0.0"]) {
      const invalid = spawnSync("sh", ["-c", step("Verify mod and release tag")], {
        cwd: platform, env: { ...env, GITHUB_REF_NAME: tag }, encoding: "utf8",
      });
      assert.notEqual(invalid.status, 0);
      assert.match(invalid.stderr, new RegExp(`tag ${tag.replace(/\./g, "\\.")} does not match version 1\\.0\\.0 in mod\\.json: tag the release v1\\.0\\.0`));
    }
    const curl = join(bin, "curl");
    writeFileSync(curl, [
      "#!/bin/sh",
      "printf '%s\\n' \"$@\" > \"$CALLS\"",
      "while [ $# -gt 0 ]; do",
      "  case \"$1\" in -o) out=$2; shift ;; -w) fmt=$2; shift ;; esac",
      "  shift",
      "done",
      "if [ -n \"$out\" ]; then printf '%s' \"$STUB_BODY\" > \"$out\"; fi",
      "if [ -n \"$STUB_EXIT\" ]; then exit \"$STUB_EXIT\"; fi",
      "if [ \"$STUB_STATUS\" -ge 400 ]; then [ \"$fmt\" = %{http_code} ] && printf '%s' \"$STUB_STATUS\"; exit 22; fi",
      "[ \"$fmt\" = %{http_code} ] && printf '%s' \"$STUB_STATUS\"",
      "exit 0",
      "",
    ].join("\n"));
    chmodSync(curl, 0o755);
    const announce = (stub: Record<string, string>) => spawnSync("bash", ["-e", "-c", step("Announce release to the mod proxy")], {
      cwd: platform, env: { ...env, STUB_BODY: "", STUB_STATUS: "", STUB_EXIT: "", ...stub }, encoding: "utf8",
    });
    for (const status of ["200", "202", "204"]) {
      const ok = announce({ STUB_STATUS: status, STUB_BODY: "accepted" });
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, new RegExp(`accepted\\nmod proxy: HTTP ${status}\\n`));
    }
    const args = readFileSync(calls, "utf8").trim().split("\n");
    assert.ok(args.includes("POST"));
    assert.ok(args.includes("https://proxy.example/repos/github.com/owner/example/-/releases/v1.0.0"));
    for (const [status, body] of [["302", "moved"], ["500", "boom"]]) {
      const bad = announce({ STUB_STATUS: status, STUB_BODY: body });
      assert.notEqual(bad.status, 0);
      assert.match(bad.stdout, new RegExp(`${body}\\nmod proxy: HTTP ${status}\\n`));
    }
    const transport = announce({ STUB_EXIT: "7", STUB_BODY: "partial" });
    assert.equal(transport.status, 7);
    assert.match(transport.stdout, /partial\nmod proxy: HTTP \n/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
