// Dynamic symbol lookup across RTLD_LOCAL libraries (device/sdk/tg_sym.h): verifies
// dlsym(RTLD_DEFAULT/RTLD_NEXT) fails for RTLD_LOCAL objects on glibc and tg_sym / tg_sym_next
// resolve them via both the dlopen(RTLD_NOLOAD) path and the raw ELF dynsym fallback (DT_GNU_HASH
// and DT_HASH), with caching and concurrent lookups.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";
import { fileURLToPath } from "node:url";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("tg-sym-");
const LIB_A = join(TMP, "liblocal_a.so");
const LIB_B = join(TMP, "liblocal_b.so");
const BIN = join(TMP, "sym_driver");
const CFLAGS = ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11"];

before(() => {
  execFileSync("cc", [...CFLAGS, "-shared", "-fPIC", "-Wl,--hash-style=both", "-o", LIB_A, resolve(HERE, "sym_lib_a.c")]);
  execFileSync("cc", [...CFLAGS, "-shared", "-fPIC", "-Wl,--hash-style=sysv", "-o", LIB_B, resolve(HERE, "sym_lib_b.c"), "-Wl,--no-as-needed", LIB_A]);
  execFileSync("cc", [...CFLAGS, "-DTG_HOST", "-rdynamic", "-pthread", "-I", resolve(HERE, ".."),
    "-o", BIN, resolve(HERE, "sym_driver.c"), "-ldl"]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("tg_sym and tg_sym_next resolve RTLD_LOCAL symbols via NOLOAD and raw dynsym (GNU and SysV hash)", () => {
  assert.equal(execFileSync(BIN, [LIB_A, LIB_B], { timeout: 15000 }).toString().trim(), "tg_sym ok");
});

test("a late anchor stays excluded when a later library depends on it", () => {
  const empty = join(TMP, "empty.so");
  execFileSync("cc", ["-shared", "-fPIC", "-x", "c", "/dev/null", "-o", empty]);
  const beforeAnchor = Array.from({ length: 65 }, (_, i) => join(TMP, `before-${i}.so`));
  for (const path of beforeAnchor) copyFileSync(empty, path);
  assert.equal(execFileSync(BIN, [LIB_A, LIB_B, ...beforeAnchor], { timeout: 15000 }).toString().trim(), "tg_sym ok");
});
