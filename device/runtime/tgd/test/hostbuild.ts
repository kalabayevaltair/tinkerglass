// Host-side test fixtures for tgd: a host build (-DTG_HOST: paths under
// $TG_ROOT, simulated properties, mounts and keys) and a fake goggles root
// with a fake dji_glasses. Shared by the tgd, planner and install tests.
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, ftruncateSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { tgdSources } from "../../../../host/cli/src/build.ts";
import { gen, genHeader } from "../../../../host/cli/src/gen.ts";
import { firmwareInfo } from "../../../../host/core/src/contract.ts";

/** tgd for the Goggles 3, or as it is built for `platform`: its contract header lies next to `out`. */
export function buildHostTgd(repo: string, out: string, platform?: string): void {
  gen(repo, false);   // the contract header, as tg dev build writes it
  const header = platform ? [`${out}.contract.h`] : [];
  for (const h of header) writeFileSync(h, genHeader(platform));
  const control = join(repo, "device/core/link/gen"), pb = join(repo, "device/lib/nanopb");
  execFileSync("cc", [
    "-DTG_HOST", '-DTG_BUILD_VERSION="test"', "-O1", "-g", "-Wall", "-Wextra", "-Wno-unused-parameter",
    "-Wno-format-truncation", "-std=gnu11", ...header.flatMap((h) => ["-include", h]), "-I", join(repo, "device/sdk"), "-I", join(repo, "device/runtime/common"),
    "-I", control, "-I", pb,
    "-o", out, ...tgdSources(repo, !!platform && !!firmwareInfo(null, platform).flat),
    join(repo, "device/runtime/common/tgc.c"),
  ], { stdio: "inherit" });
}

/** The hub (core.hub) for the host: paths under $TG_ROOT, a fake MCU instead of DJI's bus
 *  ($TG_ROOT/mcu, mcu.log; behaviour from $TG_TEST_IMU, see device/core/hub/mcu_fake.c). */
export function buildHostHub(repo: string, out: string): void {
  gen(repo, false);
  const hub = join(repo, "device/core/hub");
  execFileSync("cc", [
    "-DTG_HOST", '-DTG_BUILD_VERSION="test"', "-O1", "-g", "-Wall", "-Wextra", "-Wno-unused-parameter",
    "-Wno-format-truncation", "-std=gnu11", "-I", join(repo, "device/sdk"), "-I", join(repo, "device/runtime/common"),
    "-o", out, ...["hub", "imu", "mcu_fake", "usb", "usb_fake"].map((f) => join(hub, `${f}.c`)), join(repo, "device/runtime/common/tgc.c"),
    "-lm", "-lpthread",
  ], { stdio: "inherit" });
}

/** core.link's own sources (its mod.json lists the same) */
const LINK_SRC = ["link.c", "conn.c", "streams.c", "shell.c", "changes.c", "events.c"];

/** tgd's sources that core.link links in for the status (its mod.json lists the same) */
const LINK_TGD_SRC = ["state", "index", "plat", "tree", "boot", "usb", "selinux"];

/** The link (core.link) for the host: paths under $TG_ROOT; its endpoints are files (fifos in the
 *  tests) at $TG_ROOT/dev/usb-ffs/<function>/ep1 and ep2. `platform` as for buildHostTgd. */
export function buildHostLink(repo: string, out: string, platform?: string): void {
  gen(repo, false);
  const header = platform ? [`${out}.contract.h`] : [];
  for (const h of header) writeFileSync(h, genHeader(platform));
  const link = join(repo, "device/core/link"), pb = join(repo, "device/lib/nanopb");
  execFileSync("cc", [
    "-DTG_HOST", '-DTG_BUILD_VERSION="test"', "-O1", "-g", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter",
    "-Wno-format-truncation", "-std=gnu11", ...header.flatMap((h) => ["-include", h]), "-I", join(repo, "device/sdk"), "-I", join(repo, "device/runtime/common"),
    "-I", join(link, "gen"), "-I", pb, "-I", join(repo, "device/runtime/tgd"),
    "-o", out, ...LINK_SRC.map((f) => join(link, f)), join(link, "gen/tinkerglass-control.pb.c"), join(repo, "device/runtime/common/tgc.c"),
    ...LINK_TGD_SRC.map((f) => join(repo, `device/runtime/tgd/${f}.c`)),
    ...["pb_common", "pb_encode", "pb_decode"].map((f) => join(pb, `${f}.c`)), "-lpthread",
  ], { stdio: "inherit" });
}

// The fake daemons below loop while their root exists, so a test that removes its root (or whose
// run's temp base goes) ends them.

// Fake link (core/bin/tinkerglass_link): logs its argument (the version dir), stops on SIGTERM.
export const FAKE_LINK = `#!/bin/sh
R="$TG_ROOT"
echo "start pid=$$ dir=$1" >> "$R/link.log"
trap 'echo "stop pid=$$" >> "$R/link.log"; exit 0' TERM
while [ -d "$R" ]; do sleep 0.05; done
`;

// Fake UI. Behaviour from $TG_ROOT/ui.mode: ok | crash | crash-in-init | silent | late-crash | report-then-crash
// (reports healthy modules, then crashes after a second: fine at the early report, never healthy)
// | held (modules loaded but no frame drawn until $TG_ROOT/ui.draw exists).
// On SIGTERM it first runs $TG_ROOT/ui.onstop once (sh), as a writer that publishes on its way out.
export const FAKE_UI = `#!/bin/sh
R="$TG_ROOT"
echo "start pid=$$ preload=$LD_PRELOAD expect=$TG_EXPECT\${TG_CURRENT_DIR:+ current=$TG_CURRENT_DIR}" >> "$R/ui.log"
RUN="$R/data/tinkerglass/run"
trap 'if [ -f "$R/ui.onstop" ]; then . "$R/ui.onstop"; rm -f "$R/ui.onstop"; fi; echo "stop pid=$$" >> "$R/ui.log"; exit 0' TERM
case "$(cat "$R/ui.mode" 2>/dev/null)" in
  crash) kill -SEGV $$ ;;
  crash-in-init) echo "init $R/vendor/tinkerglass/vX/mods/bad/bad.so" > "$RUN/breadcrumb"; kill -SEGV $$ ;;
  silent) ;;
  late-crash) echo "pid=$$ loaded=$TG_EXPECT expected=$TG_EXPECT frames=12 t=10" > "$RUN/health"; sleep 1; kill -SEGV $$ ;;
  report-then-crash) echo "pid=$$ loaded=$TG_EXPECT expected=$TG_EXPECT frames=12 t=10" > "$RUN/health"
                     while [ ! -e "$R/ui.crash" ]; do sleep 0.01; done
                     kill -SEGV $$ ;;
  held) echo "pid=$$ loaded=$TG_EXPECT expected=$TG_EXPECT frames=0 t=1" > "$RUN/health"
        while [ ! -e "$R/ui.draw" ]; do sleep 0.05; done
        echo "pid=$$ loaded=$TG_EXPECT expected=$TG_EXPECT frames=12 t=30" > "$RUN/health" ;;
  *) echo "pid=$$ loaded=$TG_EXPECT expected=$TG_EXPECT frames=12 t=30" > "$RUN/health" ;;
esac
while [ -d "$R" ]; do sleep 0.05; done
`;

// Fake hub (core/bin/tinkerglass_hub). Behaviour from $TG_ROOT/hub.mode: ok | crash | stubborn
// (ignores SIGTERM and leaves the IMU marker, like a hub whose helper died with the stream on).
// `-Z` is its stopper: logged, and it removes the marker.
export const FAKE_HUB = `#!/bin/sh
R="$TG_ROOT"
M="$R/data/tinkerglass/run/hub/imu_on"
if [ "$1" = "-Z" ]; then echo "stopper $*" >> "$R/hub.log"; rm -f "$M"; exit 0; fi
echo "start pid=$$" >> "$R/hub.log"
case "$(cat "$R/hub.mode" 2>/dev/null)" in
  crash) exit 1 ;;
  stubborn) echo "helper 1" > "$M"; trap '' TERM ;;
  *) trap 'echo "stop pid=$$" >> "$R/hub.log"; exit 0' TERM ;;
esac
while [ -d "$R" ]; do sleep 0.05; done
`;

// /dev/mem as a sparse file: physical address = file offset. The matrix's addresses
// (contract/firmware.json) are 0x17b6648 and 0x17e6888.
export const MEM_A = 0x17b6648, MEM_B = 0x17e6888;
export function fakeMem(dir: string, words: Record<number, number>) {
  mkdirSync(join(dir, "dev"), { recursive: true });
  const fd = openSync(join(dir, "dev/mem"), "w");
  ftruncateSync(fd, 0x1800000);
  for (const [at, w] of Object.entries(words)) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(w);
    writeSync(fd, b, 0, 4, Number(at));
  }
  closeSync(fd);
}

/** /vendor, a fake /system/bin/dji_glasses, the build properties and an enforcing kernel whose
 *  selinux_state is at a matrix address (tgd boot's switch succeeds). */
export function makeFakeRoot(dir: string): void {
  mkdirSync(join(dir, "vendor/etc"), { recursive: true });   // stock; tgd never creates it
  mkdirSync(join(dir, "data"), { recursive: true });  // the data partition
  mkdirSync(join(dir, "system/bin"), { recursive: true });
  writeFileSync(join(dir, "system/bin/dji_glasses"), FAKE_UI);
  chmodSync(join(dir, "system/bin/dji_glasses"), 0o755);
  mkdirSync(join(dir, "props"), { recursive: true });
  // boot gates: a normal boot; no /data/dji/amt/state (not an aging mode)
  const bootmode = join(dir, "sys/devices/platform/soc/soc:bootmode/bootmode");
  mkdirSync(dirname(bootmode), { recursive: true });
  writeFileSync(bootmode, "0\n");
  writeFileSync(join(dir, "props/ro.dji.build.version"), "10.00.67.17");
  writeFileSync(join(dir, "props/ro.build.display.id"), "test-build");
  writeFileSync(join(dir, "props/init.svc.dji_glasses"), "running");
  fakeMem(dir, { [MEM_B]: 0x01000100 });
}

/** Short timers so sessions become healthy within ~1 s. */
export function fakeEnv(dir: string): NodeJS.ProcessEnv {
  return { ...process.env, TG_ROOT: dir, TG_TEST_HEALTH_MS: "1200", TG_TEST_SETTLE_MS: "0", TG_TEST_BYPASS_MS: "200", TG_TEST_RESPAWN_MS: "50", TG_TEST_HUB_RESTART_MS: "100" };
}
