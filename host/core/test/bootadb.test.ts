// boot-adb provisioning: command shapes (254-byte cap, idempotent), the write-then-move
// sequence in a real shell, and what the probe's answers lead to.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { tmpDir } from "../../leftovers.ts";
import { BOOT_ADB_FILE, BOOT_ADB_SCRIPT, BOOT_ADB_TMP, bootAdbCommitCommand, bootAdbLineCommand, bootAdbProvisionCommands, provisionBootAdb } from "../src/bootadb.ts";
import { serviceCommandBytes } from "../src/vendorpush.ts";
import { firmware } from "../src/contract.ts";

const N3 = { command_prefix: "foo;", max_client_bytes: 254 } as const;
const TMP = tmpDir("bootadb-");
after(() => rmSync(TMP, { recursive: true, force: true }));
const SCRIPT = BOOT_ADB_SCRIPT.join("\n") + "\n";

/** The N3's grep matches nothing with an empty pattern (measured on fw 01.00.0900). */
const N3_GREP = `grep() { for a in "$@"; do [ -n "$a" ] || { echo 0; return 1; }; done; command grep "$@"; }; `;

/** The goggles' service channel over a local shell: /data/dji is a temp directory and every
 *  command runs twice, as on the hardware. `failAfter`: the link dies after that many writes. */
function channel(name: string, failAfter = Infinity) {
  const dir = join(TMP, name);
  spawnSync("mkdir", ["-p", dir]);
  const ran: string[] = [];
  const sh = (cmd: string): number => {
    ran.push(cmd);
    const local = N3_GREP + cmd.replaceAll("/data/dji", dir);
    spawnSync("sh", ["-c", local]);
    return spawnSync("sh", ["-c", local]).status === 0 ? 0x00 : 0xe8;
  };
  let writes = 0;
  return {
    ran, dir, file: join(dir, "tg-adb.sh"), tmp: join(dir, "tg-adb.sh.tmp"),
    query: async (cmd: string) => sh(cmd),
    run: async (cmd: string) => { if (writes++ >= failAfter) throw new Error("link died"); sh(cmd); },
  };
}

test("every provision command fits the 254-byte blackbox client cap", () => {
  for (const c of [...bootAdbProvisionCommands(), bootAdbCommitCommand(), `rm -f ${BOOT_ADB_TMP}`])
    assert.ok(serviceCommandBytes(c, N3) <= N3.max_client_bytes, `${c.length} B: ${c}`);
});

test("each line command is a grep-guard: appending only what is not there yet", () => {
  const c = bootAdbLineCommand(BOOT_ADB_FILE, BOOT_ADB_SCRIPT[5]);
  assert.match(c, /^grep -qxF 'setprop /);
  assert.ok(c.includes(" >> "));
  // quoting survives: a line with a single quote is still one shell argument
  const q = bootAdbLineCommand("/f", "it's");
  assert.ok(q.includes("'it'\\''s'"), q);
});

test("the script switches USB through a none phase and arms the root seclabel", () => {
  assert.ok(BOOT_ADB_SCRIPT.includes("setprop sys.usb.config none"));
  assert.ok(BOOT_ADB_SCRIPT.some((l, i) => l === "sleep 1" && BOOT_ADB_SCRIPT[i + 1]?.startsWith("setprop sys.usb.config rndis")));
  assert.ok(BOOT_ADB_SCRIPT.includes("setprop service.adb.root 1"));
});

test("a script that is already there is not written again", async () => {
  const c = channel("existing");
  writeFileSync(c.file, SCRIPT);
  assert.deepEqual(await provisionBootAdb(c.run, c.query), { provisioned: false });
  assert.equal(c.ran.length, 1);
});

test("another tool's boot-adb.sh is neither run nor touched", async () => {
  const c = channel("other-tool");
  const theirs = join(c.dir, "boot-adb.sh"), text = "#!/system/bin/sh\nexit 0\n";
  writeFileSync(theirs, text);
  assert.deepEqual(await provisionBootAdb(c.run, c.query), { provisioned: true });
  assert.equal(readFileSync(c.file, "utf8"), SCRIPT);
  assert.equal(readFileSync(theirs, "utf8"), text);
  assert.ok(!c.ran.some((cmd) => cmd.includes("boot-adb")), c.ran.join("\n"));
  assert.equal(firmware.platforms.zv300.blackbox.adb_command, `sh ${BOOT_ADB_FILE}`);
});

test("a missing script is written whole, each line once, though every command runs twice", async () => {
  const c = channel("fresh");
  assert.deepEqual(await provisionBootAdb(c.run, c.query), { provisioned: true });
  assert.equal(readFileSync(c.file, "utf8"), SCRIPT);
  assert.equal(existsSync(c.tmp), false);
});

test("an interrupted write leaves no script, and the next attempt completes it", async () => {
  const c = channel("interrupted", 4);
  await assert.rejects(provisionBootAdb(c.run, c.query), /link died/);
  assert.equal(existsSync(c.file), false, "a truncated script would switch USB off for good");
  const again = channel("interrupted");
  await provisionBootAdb(again.run, again.query);
  assert.equal(readFileSync(again.file, "utf8"), SCRIPT);
});

test("a foreign temporary file fails once and is removed", async () => {
  const c = channel("foreign");
  writeFileSync(c.tmp, "something else\n");
  await assert.rejects(provisionBootAdb(c.run, c.query), /could not write/);
  assert.equal(existsSync(c.file), false);
  await provisionBootAdb(c.run, c.query);
  assert.equal(readFileSync(c.file, "utf8"), SCRIPT);
});

test("no clear answer to the probe: nothing is written", async () => {
  for (const st of [null, 0xd7, 0xe0]) {
    const ran: string[] = [];
    await assert.rejects(provisionBootAdb(async (c) => { ran.push(c); }, async () => st), /could not check/);
    assert.deepEqual(ran, []);
  }
});

test("writes that all failed are reported", async () => {
  const logs: string[] = [];
  await assert.rejects(provisionBootAdb(async () => {}, async () => 0xe8, (s) => logs.push(s)), /could not write .*0xe8/);
  assert.ok(!logs.some((l) => l.endsWith(" written")), logs.join("\n"));
});
