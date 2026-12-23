# Architecture

See [Platform compatibility](platforms.md) for model differences and firmware coverage.

tinkerglass turns a rooted DJI Goggles 3 into a small, safe mod platform. It has four parts that
share one contract ([`contract/`](../contract)):

| Part | Where it runs | Language | Directory |
|---|---|---|---|
| runtime: `tgd`, loader, core services | goggles | C (Android NDK, bionic, API 28) | [`device/`](../device) |
| mods | goggles (+ optional sandboxed web panel) | C | separate Git repositories |
| host core + `tg` dev CLI | browser and Node | TypeScript | [`host/core`](../host/core), [`host/cli`](../host/cli) |
| web app | browser (static site) | SvelteKit | [`host/web`](../host/web) |

Names: the platform is **tinkerglass**; its dev CLI is `tg`, the device binary `tgd`, the C prefix
`tg_`/`TG_` (short, one stem everywhere). What users install are **mods**. They are not typed: what a mod does follows from what it
contains (code inside the stock UI, programs, menu entries, settings, data; see mods.md), and
modules with the `core.` prefix are first-party and always installed. "Mod" is the word the
goggles scene uses and says honestly that DJI's software is modified; "plugin" would be wrong
for programs (separate processes), "extension"/"add-on" hide that.

Rule of thumb: **the device does the transaction, the host does the thinking.** Host code reads
manifests, plans an install and transfers an extracted staging tree with a line-based `index`.
`tgd` never parses JSON or zip files; it checks hashes, copies, labels, syncs and swaps.

## On-device layout

```
/vendor/tinkerglass/boot.rc                fixed content, same for every version; init parses it on
                                       ctl.loadrc, which the boot trigger plants in /cache
/vendor/tinkerglass/current -> v<ver>-<id> atomic symlink swap
/vendor/tinkerglass/v<ver>-<id>/
  index                                 what is installed (files, preload order, mods)
  menu                                  menu entries generated from mod manifests
  settings                              settings schema generated from mod manifests (line-based)
  manifests/<id>.json                   each mod's mod.json, compact, for clients (get_manifest)
  bin/tgd                               launcher, supervisor, installer (label dji_services_exec)
  lib/loader.so                         the only always-preloaded library (vendor_file)
  core/display.so  core/menu.so         core services in the UI (vendor_file)
  core/bin/tinkerglass_hub                 the hub; core/bin/tinkerglass_settings the settings app
                                       (dji_services_exec)
  mods/<id>/...                         mod libraries, binaries, assets
/data/tinkerglass/
  config/<id>.conf                      user settings (key=value), never touched by an install
  data/<id>/                            user data (images, ...), kept on uninstall unless purged
  state/                                armed, attempts, disabled, build, install_id, last_boot, last_crash
  log/tinkerglass.log(.1)                  ring log, 2 x 256 KiB, shared by all components
  run/                                  cleared on every start: health, breadcrumb, session, leases
  run/hub/                              the hub's socket and lock; imu_on (kept until a stop
                                       of the MCU attitude stream is confirmed)
  run/ui/palette                        shared tg_palette_file (or tg_style_file: palette and shapes) for dynamic tg_ui theming
  tmp/                                  temp folder (`paths.tmp`), emptied once per boot (below);
                                       tmp/stage-<16hex>/ is one install's upload
/cache/upgrade_test/                    derived state, re-planted by every boot start:
  upgrade_info                          upgrade_tag:client_saved_cmd_size + its value
  UP_INFO_BLK_UP_TEST_SAVED_CMD         the fixed command line init gets
```

Every directory above has the mode and SELinux label that `contract/device.json` (`tree`) gives
its class; `tgd` creates and repairs them at every commit and session start (umask 022), so two
units end up identical whatever created a folder first (the ADB shell has umask 000, init 077).
The host never creates a folder itself: it asks core.link for a stage (`new_stage`), and the
server makes `tmp/stage-<16hex>` (after the temp folder's per-boot cleanup). The commit runs the
stage's own `tgd`, which removes the stage; the server removes what is left of it after a
failed commit. A connection lost during the upload leaves the stage in the temp folder, and
the next boot's cleanup or the next uninstall removes it.
A RAM try is a tmpfs that `tgd commit --ram` mounts over
`/vendor/tinkerglass` itself (creating the empty mount point once); a real install or an uninstall
unmounts it first.

Why `/data/tinkerglass`, and why labeled `system_data_file`: under enforcing SELinux the stock UI
domain `dji_services` may not write `/data/local/tmp`, and on `vendor_data_file` it may use files
but not directories. `dji_domain`, which contains `dji_services`, has full rights on
`core_data_file_type`, the label of DJI's own `/data/dji` (`system_data_file`), so the data tree
carries that label. That is also the `file_contexts` default for `/data/tinkerglass`, so a
relabel leaves it alone. Versions up to 0.3.0 used `/data/vendor/tinkerglass`. On some units
init relabels everything under `/data/vendor` to `vendor_data_file` early in the boot (seen on
one 01.00.1600 unit at every boot: the directories' change time is about a second after
power-on; on another 01.00.1600 unit the labels survived, cause unknown). There `tgd boot` could
not open its own tree and every boot start ended in the stock UI. A commit moves such a tree over (config,
data, state, log) and removes it. Libraries keep the default `/vendor` label (`vendor_file`),
which `dji_services` may map and execute. Labels are set on our own files at install time; no
policy or `file_contexts` file is edited.

The temp folder `/data/tinkerglass/tmp` holds what the ADB shell runs from outside `/vendor`: a
host's control server (`host-<sha16>/tinkerglass_link`, one folder per build, pushed only when
missing; `adb push` creates the folders and the `file_contexts` label, which is the data tree's,
but this firmware's adbd runs `fs_config` for `/data` paths and writes a pushed file 0644
whatever mode the sync protocol asks, so `pushFile` chmods it through the shell after the
transport writes it; the tree check does not look at `tmp`, and the next commit repairs
`/data/tinkerglass` itself) and `tgd`'s copy of itself for an uninstall (`tgd.<pid>`). It is not
mapped to the tree of 0.3.0 and older (`tgc_legacy_data`). One accessor, `tgc_tmp_dir`, owns it:
the first call after a boot (a `.boot` marker with the kernel's boot id, under a `flock`) empties
it, keeping the running program's own file. Rule: a host starts its server before it writes
anything else there, so that cleanup never removes a file in use. Every uninstall removes it (it
is not user data). The session never uses it. The host still runs a copy of a leftover `tgd` from
`/data/local/tmp/tinkerglass-tgd.<hex>` to uninstall it, and every uninstall removes
`/data/local/tmp/tinkerglass-*` (such copies, and the `tinkerglass-dev` dir of earlier dev tools).

### Two layouts, two backends

The tree above is the Goggles 3's. The Goggles N3 (`zv300`) stays SELinux enforcing, because no address of
its `selinux_state` is known, and there that tree cannot be created: the root shell (`su`) may remount
`/vendor` but not write in it, and `dji_services` may write files there but not create directories. So its
libraries, programs, boot rc and boot starter are flat `/vendor/tg_*` files: `su` remounts and
puts each file on `/data`, `dji_services` copies it over, and `su` reads it back
([vendorpush.ts](../host/core/src/vendorpush.ts)). The commands reach `dji_services` through DJI's
`dji_blackbox` DUML handler ([blackbox.ts](../host/core/src/blackbox.ts); the contract's `blackbox`). The
rest is in `/data/tinkerglass/current` with `flat.index` as its index.

Both are reached through the control protocol (below): status, settings, files, logs, stop, reload,
the kill switch and the reboot are the same requests on both. Install, uninstall, start and start at
power-on differ, so the host has a backend for each layout: the versioned one is
[install.ts](../host/core/src/install.ts), the flat one
[flatbackend.ts](../host/core/src/flatbackend.ts). [backend.ts](../host/core/src/backend.ts) picks one
from the firmware contract and says which parts the goggles have (a RAM try, the USB mode, a
rollback): `tg` and the web app ask that and never look at the layout, so a change for one model
stays out of the other's code.

Sessions, boot start, the kill switch, status, log and settings are `tgd`'s on both. For the flat layout
it is built with `TG_FLAT` (the contract header of a platform with `install_flat`):
without `install.c` and `selinux.c`, and `index.c` reads `flat.index`. The N3 has no tinkerglass USB mode,
so hosts use the server they push over ADB (`tinkerglass_link --socket`, a build for this layout). It
serves with SELinux enforcing, as `su`: it may not execute the programs in `/vendor`, so it runs a copy of
`tgd` below `/data/tinkerglass/current`, and it can't read whether the `/cache` trigger is planted
(`boot_trigger` is absent from the status). A start and everything that writes `/cache` goes to
`/vendor/tg_tgd` through `dji_services` ([flatsession.ts](../host/core/src/flatsession.ts)).

There is one set of files on the N3, replaced in place ([flatinstall.ts](../host/core/src/flatinstall.ts)).
`flat.index` is removed first and written last: without it `tgd` leaves the stock menu alone and
nothing counts as installed, so an install cut short never runs a mix. The host reads the old version
before it replaces it and writes it back when the new one does not start. Files of earlier versions and
dropped mods go once the new version runs. An uninstall removes the `/cache` boot trigger first, then
our flat `/vendor` files and `/data/tinkerglass/current`; DJI's files are left untouched.

## Processes and SELinux domains

Nothing of ours runs inside DJI's daemons except the stock UI, `dji_glasses`, and only when `tgd`
started it. Which domain a part runs in depends on who started `tgd`:

| Part | Process | Started by | Domain at boot start | Domain in a host session |
|---|---|---|---|---|
| boot trigger (the fixed command line) | `sh -c` under DJI's `upgrade_test` | `start_dji_system.sh` → `product_config.sh` → `start_upgrade_test.sh -r` → `upgrade_test load_cmd` → `system()` | `start_dji_system` | — |
| `tgd boot` / `tgd start` (launcher, supervisor) | `tgd` | init (`tinkerglass_boot` in `boot.rc`, after the trigger's `ctl.loadrc`) / the ADB shell through `runcon` (`tg start`, install, temporary install, the app) | `dji_services` (exec label `dji_services_exec`) | `dji_services` too |
| `tgd status`, `commit`, `arm`, … | short-lived `tgd` | core.link, for a request (or the ADB shell by hand) | — | the server's domain: `dji_services` in a session, `su` for the host's own server |
| modded UI | `dji_glasses` (DJI's binary), child of `tgd` | `tgd` (fork, exec with `LD_PRELOAD`) | `dji_services` | `dji_services` |
| loader, `core.display`, `core.menu`, mod libraries (`background`, `sounds`) | inside that `dji_glasses` | `LD_PRELOAD` (loader first) | same as the UI | same as the UI |
| apps: `core.settings` (`tinkerglass_settings`), PC Display (`pcdisplay_bridge`) | their own processes, children of `dji_glasses` | `core.menu` (fork/exec, own session, no `LD_PRELOAD`) | `dji_services` | `dji_services` |
| hub (`tinkerglass_hub`, core.hub) | its own process, child of `tgd` | `tgd` (with the session, right after the UI; restarted with a backoff; stopped with the session) | `dji_services` | `dji_services` |
| the hub's IMU helper and stopper | the hub binary again (fork + exec); the helper in its own session | the hub (helper while the IMU has subscribers, stopper after a helper died); `tgd` (stopper at the end of a session that left the IMU marker) | same as the hub | same as the hub |
| `tinkerglass_hub -Z`, `pcdisplay_bridge -Z` by hand | short-lived | the ADB shell (eyepiece-pc's safety stop) | — | `su` |
| stock UI | `dji_glasses` | init (`dji.glasses_service=1`) | `dji_services`; `tgd` stops it for a session and starts it again after | same |

Consequences: everything of ours runs in `dji_services`, the stock UI's own domain, so the policy
DJI wrote for its UI is what our code gets (see the label choices above and the known limits in
[safety.md](safety.md)). SELinux is permissive for all of it (safety.md, I8): `tgd boot` clears
the kernel's enforce flag after its boot gates through `/dev/mem` (labelled `device`, which
`dji_domain` may map), and the host's own server switches goggles that booted stock when it
starts over ADB (and the host refuses goggles where that fails). No stock domain logs a denial on the goggles, so this changes nothing for DJI's services;
mods need it (e.g. `ptrace` of the camera service). `core.display` and the other libraries
never run as processes of their own: the menu patches EW objects and `core.display` changes the
GUI plane's blending, both of which only the UI process can do.
`dji_glasses`' own children (DJI's helpers) may inherit `LD_PRELOAD`; the loader and
`core.display` stay inactive in any process where they were not initialised.

The hub's socket: the policy lets `dji_domain` connect to its own Unix sockets and lets
`dji_services` create socket files in `system_data_file` directories and execute its own
binaries, so the hub can re-execute itself for its helper. The ADB shell's `su` may connect to
`dji_services` only while permissive, which a session always is.

## Decisions

### Menu framework and display overlay

Options considered for each piece of shared infrastructure:

| Option | Good | Bad |
|---|---|---|
| Bake into the loader | one file, always there | the loader (the safety-critical part) becomes firmware-specific: a changed EW symbol or HAL function breaks every session, and a broken hook can't be skipped on its own |
| Optional mods | flexible | users can deselect what other mods need ("requires overlay"), dependency handling in the UI |
| Services in a separate process | crash isolation | impossible for these two: the menu patches EW objects inside `dji_glasses`, and only the process that owns a display plane may change its blending |
| **Core modules + service registry** (chosen) | loader stays generic and tiny; each core module is a separate always-installed `.so` that can fail or be skipped on its own; mods use a versioned C API, not symbols | three small files instead of one |

Result:

- **`core.menu`** (`device/core/menu`). Entries come from mod manifests (`menu` blocks): the
  host writes them to the version's `menu` file, `core.menu` reads it at start; only core
  entries go into DJI's More menu (the Goggles N3 has none: its main menu), the mods' are in the tinkerglass console. App mods
  therefore need no `.so` at all. A tap starts the mod's binary with `posix_spawn` and `setsid`,
  no shell string. Mods that need dynamic entries call the `menu` service. `Postreload` is
  resolved by name (`MxBindableAbstractMenu_Postreload`), not by vtable slot, and there is no
  entry limit.
- **`core.display`** (`device/core/display`). The atomic `push_frame` detour (frame counter for
  the health check, finds the GUI plane), the GUI lease (an app holds `flock` on
  `run/display/gui_hide`, whose line gives the GUI's alpha and the app's keys: 0 hides the UI,
  above 0 shows it at that opacity over the app's picture; when the lock disappears, also when the
  app dies, the stock GUI comes back), the `EVIOCGRAB` block (so apps can grab the buttons where
  the policy allows it), the key filter (the UI's own `read`/`__read_chk` of the input devices
  lose the button presses an app takes: all of them while the UI is hidden, only the lease's keys
  while it shows and is not busy, for apps that don't `EVIOCGRAB` them (under enforcing `dji_services` may not); a release
  passes only after a press the UI got), the UI's busy state (`run/display/ui_busy`: its menu, a
  panel, the quick bar or a dialog shows; found by class through the exported `__vmt_` symbols),
  the suppression of the home picture while a shown GUI lies over an app's picture (the
  background layer's opacity, set to 0 and back: never its visibility, which the UI reads back as
  state; hiding the layer moved the UI's key focus to it and could leave the UI blank), and
  screenshots on request (`run/display/screencap.req`).
  The console key: LEFT on the home screen opens the console. The gate is DJI's own: the root's
  cursor-key handler acts only while the root's focus is its `DuOSDView` child (with the menu, a
  drawer, the quick bar or a dialog open the focus is elsewhere), and on the home screen it does
  nothing with Left. The UI thread publishes that state; the key filter keeps a LEFT press, its
  repeats and its release from the UI only while it holds, no popup shows and no app's lease takes
  LEFT (a hidden GUI takes every key; a lease that shows the GUI, like analog's, only the keys it
  claims), and the worker leaves core.menu a launch request for `core.settings` (writer `display`,
  started with `TG_LAUNCHED_BY=menu` like a tap). A second press while the console starts starts
  a second instance that cannot take the popup lock and exits. With core.display's `console_key`
  setting off (it is on by default), LEFT reaches the UI untouched. Every new popup slides in
  from the right edge (ease-out over `limits.popup_slide_ms`), moved on the UI thread; frames copied
  meanwhile are invalidated in the popup's own coordinates.
  It also draws the status pills (`badge.h`): a card left of DJI's bottom readouts, as tall as
  their icons (`contract/device.json` `status_badge`), with the pills the mods declare
  (`home.pills` in mod.json, [mods.md](mods.md#home)) in Home order. Each pill is a `pill=` line
  of the mod's status file while its writer lives, else the declared glyph in grey. A grey pill is
  a muted outline, a coloured one a solid fill with dark ink. core.display's own `status_icons`
  setting picks all of them (default), only the coloured ones, or none. The worker reads the
  status files once per `poll_ms`; only a change posts a new card to the UI thread, which replaces
  a disabled group (never focused, takes no keys) in the UI's root and restacks an open popup
  above it. It is hidden while an app holds the GUI lease or the UI is busy.
  The overlay card is one mod's always-on picture in the same way, analog's reception HUD: the
  mod holds `LOCK_EX` on `run/display/overlay.lock` and publishes `tg_popup.h` frames in
  `run/display/overlay` (`tg_popup_write_card` takes pixels already premultiplied). The worker
  posts each new frame to the UI thread, which keeps a disabled group in the root and copies only
  the changed part. It goes while the GUI is hidden (a lease at alpha 0), the UI is busy or a
  popup shows, and with the lock; a lease that shows the GUI, as analog's, keeps it. A new
  placement is a new file renamed over the old one.
  Its `double_tap` setting (`doubletap.h`) turns off DJI's double tap that opens Real View. The
  tap is no button event: the MCU sends it on the bus (UI command set `0x53`, id `0x02`, key code
  10), and `UserInputManager::handleUserInput` in `libapp_util.so` calls
  `VstManager::triggerNormalVstToggleRequest` or, in the virtual liveview,
  `VirtualLvManager::triggerVirtualToggleRequestByIMU`, both through that library's GOT. core.display
  points the two slots at a filter that drops a tap while the setting is off and Real View is
  closed; a tap that would close it passes. The same message from a `test:7` client
  (`dji_mb_ctrl -S test -R diag -g 28 -t 0 -s 0x53 -c 2 -a 40 000000000000000000000000000300010a0000`)
  is a tap for tests. DJI opens Real View only while the proximity sensor sees a head.

### Failure handling: fall back to stock, name the suspect

There is no per-mod quarantine. Any failure ends in the stock UI, and the logs say which mod is
most likely responsible:

- the loader writes a breadcrumb (`run/breadcrumb`) before each mod init; a death during init
  names that mod;
- a best-effort crash handler in the loader records the faulting address and the library that
  contains it (`run/crash`), then chains to the previous handler;
- `tgd` copies both into `state/last_crash` (removed again when a later start is healthy) and the log; the web app shows "Mods stopped after a
  crash. Suspected: <mod>" with "Reinstall without it" (a normal reinstall).

Per-mod quarantine would add state, retries and partial sessions for a case the user resolves in
one click anyway.

### Health check

A start counts as healthy when, 35 s after `dji_glasses` started, the process is still the one
`tgd` started and the loader reports that every expected module initialised (`run/health`,
written at 10, 20 and 30 s). The number of frames the UI pushed is logged but not required: with
the screens off (presence sensor) the UI may not render. A boot that never reaches healthy
(crash, hang, or the user power-cycling within 35 s) leaves the boot attempt counter raised; two
such boots remove the trigger and pause boot start until it is re-armed.

Hosts (`tg` and the app, `host/core/src/session.ts`) *show* the mods as running earlier: as soon
as a loader report belongs to the UI `tgd` started, says every module loaded and the UI drew
frames. The loader looks every second and writes a report as soon as that is so (also past the
schedule, for a UI that draws late), besides the contract's 10/20/30 s; nothing in between (`run/`
is on flash). That is display only: finalize, arming and the rollback decision wait for
`healthy=1`, and a start that dies after the early report is rolled back like any other.

### Updates while the mods run

`tgd` never stops a UI younger than `ui_settle_s` (15 s; see safety.md). An update that
stopped the session first brought the stock UI back, so the next start waited for that young
stock UI: about 13–15 s per update. Now a running session switches in place: the host uploads
and commits while the session runs (the commit writes the new version next to the running one
and swaps `current`; the running UI keeps its mapped files), then writes `run/switch.req`.
`tgd` loads the new version (index, preload, hub), stops the menu's apps, the hub and the
modded UI (which is past its settle time), drops what the old version left for its next UI
(`run/launch.after-*`, whose ids name the old version's entries, and `run/reload.req`), and
starts the new version's UI at once, with no stock UI in between; the new UI's core.menu drops
every launch request from before it. Health, finalize and rollback work as for a start. Not switched in place:
a move between RAM and `/vendor` (the commit stops the session then).

A new `tgd` hands over. Before the switch the supervisor compares the sha256 of its own binary
(`/proc/self/exe`) with the new version's `bin/tgd`. When they differ it stops the UI, the hub
and the apps as for a switch and execs the new `tgd start`: the same pid, so init's service,
the session lock and core.link's view of the session stay; its descriptors are close-on-exec,
so the new `tgd` takes the locks again. The new `tgd` starts the new UI at once (the old one is
past its settle time). `--handover` tells it that no UI runs: a stop asked for during the switch
is not stale for it, and when it does not start (that stop, the kill switch, a failure) it starts
the stock UI. This is what lets an update over a session's connection (the USB link) change `tgd` without ADB:
core.link restarts with the session, the USB functions stay (they belong to `tg-usbd`, not the
session), and the client reconnects on the same interface, with no re-enumeration.
`run/session` names the supervisor's build (`version=`): a supervisor without it predates the
switch request, so a host stops and starts it instead. A boot session
that is not yet healthy counts as a good boot when it switches. Restarting a running
session (`tg start`, the app's Restart) uses the reload request the same way.

### Starting apps: launch requests

`core.menu` starts an entry's app for a launch request, a file `run/menu/launch-<writer>-<pid>-<n>`
holding `<entry or mod id> [args]`: the same environment and SELinux domain as a tap
(`dji_services`), the args after the entry's own. The console, tgd (after a reload), core.link (the
PC Display panel, eyepiece-pc) and `tg dev open` write them; an app started from the ADB shell runs
as `su` instead, with the shell's environment. One protocol for every writer
(`device/sdk/tg_request.h`): a request has a name of its own, so none replaces another; it is
written as `.<name>` and renamed into place, so `core.menu` never reads half of one; `core.menu`
claims it by renaming exactly that file away before reading it (every 100 ms); a writer that waits
for its request to be taken and gives up removes its own file, never another's. The requests need
the mods running; a new UI drops the ones from before it unread.

### No panic combo

A frozen but "healthy" UI is handled by power-cycling and tapping BACK (boot bypass) or by
power-cycling twice within 30 s of boot (attempt counter). A key combo during a session would
need a process reading input next to the UI and conflicts with apps that grab the buttons, for no
extra safety.

### Previous version on `/vendor`

An install writes the new version next to the running one (as `.build-<dir>` until it is
complete) and swaps `current`. Each commit returns a fresh install ID, even if it reuses the
same directory, and first writes it atomically to the one receipt, `state/install_id` (target,
ID, directory, rollback target); a second slot, `state/install_id.next`, that test builds of
this design left goes with it. The rollback target is the last version known good: a commit
on top of a version still awaiting health, the same version included, keeps that version's
target; otherwise it is the version replaced. A RAM try cannot hide a real update while that
target is pending. Once the healthy finish has run, an identical reinstall has no previous
version. A current version without a matching receipt (the swap failed after the receipt was
written, a revert, a RAM try in between) is unknown: it needs a fresh install to settle or
revert, and commits delete no other version for it (its rollback target may be among them).
If the receipt rename succeeded but its directory sync failed, the failure reports the new ID
and rollback target; it is usable now but not confirmed durable. A changed fixed boot rc is
staged first and published (or removed for a no-rc version) only after `current` is selected. If a
power loss in between leaves an old rc on a no-rc version, `tgd boot` stays stock. The
supervisor records the directory it actually launched, including after an in-place switch.
The host waits for that directory's health before sending `tgd settle <new> <id> arm|disarm`.
With `/vendor` locked, `tgd` checks the directory, install ID, target (RAM or real) and a live
session's matching healthy report before it
deletes old versions and applies the requested boot setting. A cleanup warning does not fail
an install; failure to restore read-only or apply the boot setting does. The host reports that
the version started healthy and does not roll it back for a failed finish. If health fails,
`tgd revert <new> <id> <previous>` checks the same receipt and the previous version's directory
and matching index before stopping the session and
restoring the previous directory returned by commit. An older directory kept for a running
process is not the rollback target.

**Mixed versions:** bundles using this protocol have `bundle.json` schema 2. The old host
accepts only schema 1; the new host accepts only schema 2. Both reject the incompatible zip
when reading it locally, before staging, stopping a session or changing `/vendor`. Use the
CLI or web installer from the same release as the bundle. Updating an already installed old
version is supported: commit runs the **new staged binary**, not the one being replaced.
There is no fallback from a refused `settle` or `revert` to unguarded commands.

**Downgrades:** a downgrade below the first version with control protocol 2 (the release after
0.4.0) is not supported: an older `tg` or app cannot read such an install. Uninstall with the
newer one (settings and data stay), then install the older version with its own `tg` or app.
From that version on, installing an older version with a newer host must keep working, so every
later version keeps three things compatible:

- the upload stage layout (`tmp/stage-<16hex>/files/...` as the host fills it) and the bundle's
  own `tgd commit <stage> [--ram]` interface (its arguments, its exit code and the receipt
  `state/install_id` it writes): core.link stages, the older bundle's own `tgd` commits;
- the requests core.link answers by running `tgd`: the commands, their arguments and exit codes
  (below) stay;
- the bundle format: a newer host reads bundles of every version from that one on (`bundle.json`
  only gains fields, and the schema check accepts the older values);
- state files (`state/`, `config/`, `run/`, the index): they only gain fields or lines, and none
  changes its meaning, so an older version reads what a newer one left.

An in-place switch restarts the UI and mods, not the session's `tgd`. Its old executable, like
`tg-usbd` or a mod library still mapped by a child, must stay linked: ext4 refuses to remount
`/vendor` read-only with an open, unlinked inode. The supervisor opens the selected version's
index under the shared install lock and keeps it open while that version is in use, including
the wait before launching the new UI. A switch retries a busy lock on its next supervisor tick;
it never waits behind an uninstall that needs the supervisor to stop. Before deleting a version, `tgd` probes each
file for an exclusive Linux file lease. A busy file or failed check keeps the whole version at
its published name (a session not yet switched launches from it by absolute path); a later
prune deletes it once idle. An idle one is deleted at once, and so are idle leftovers of
earlier builds (`.build-*` from an aborted commit; `.tmp-*` and `.retired-*`, earlier names of
withdrawn versions).

The lease cannot see an open or exec that resolved a path just before the probe: the kernel
counts it as a reader only later (`do_dentry_open`), with no time bound. Every session launch
resolves its version under the shared install lock and holds the pin before releasing it, so
none is in that window while a pruning command holds the exclusive lock. What remains is a stray
exec from outside, such as `current/bin/tgd` run over ADB at that moment. If it ever hits, the
effect is the failure the probe prevents: the deleted inode stays open, the read-only remount
fails, `vendor_ro()` reports `/vendor` as NOT read-only, and a restart clears it.

A busy version takes `/vendor` space until its program ends (a restart at the latest) and the
next install, finalize, rollback or uninstall. A commit short of space deletes idle leftovers;
with a valid receipt it keeps `current` and its pending rollback target and deletes other idle
versions. If a current install has no trustworthy receipt it keeps all published versions; with
none current it can delete them. During a RAM try a real commit short of space is refused
instead; it can retry once the try has ended (a restart or `tg dev push --undo`).

An uninstall holds the exclusive `/vendor` lock from before stopping the session until `current` and the run tree are removed. A starting supervisor holds a shared
lock until it holds `session.lock`, has cleared stale stop requests and resolved the version.
Uninstall thus either sees a stoppable session or finishes before that start reads `current`. A version still in
use (the previous `tg-usbd`, an init service that keeps its version open and is not stopped,
since that would cut USB and ADB) stays on `/vendor`; it no longer runs and is never started
again, and the next install deletes it. With `current` gone, the host's next uninstall runs a
copy of a leftover version's own `tgd` from `/data/local/tmp/tinkerglass-tgd.<hex>` (an older `tgd` run from `/vendor`
deletes its own running binary, and the open inode keeps `/vendor` read-write until a reboot;
seen on hardware). Its prune deletes every idle version; dirs still there count as in use.
Boot never waits for this lock: on contention it leaves the stock UI running rather than
sampling BACK late. It does not replant the consumed trigger while an installer may be disarming
or uninstalling. The installer owns that decision; if it does not re-arm, a host can restore
boot start explicitly. Manual session admission can wait.
It deletes idle versions and reports how many busy ones remain, inert (no `current`, no boot
rc); with none left it removes `/vendor/tinkerglass` itself. Without `current` the host finds no
`tgd` to run, so only the next install removes such a version.
In a RAM try the same rules apply inside its tmpfs; a busy version there goes when the try
ends. Start and boot never remount `/vendor` for cleanup.

### USB mode

A boot start puts the goggles into the tinkerglass USB mode (`tg dev usb on|off`, on by default; `tg dev usb switch` enters it now),
about 3 s after the mods take over the UI. Without a boot start the host can ask for it:
`tgd usb switch` (run in the session's domain, like `start`; the web app's Install step, the
"DJI USB mode" chip on the overview and the PC Display panel use it; `tg install`, `tg start`
and `tg boot on` do it too; `tg dev usb off` turns the mode off for good). A real install does it as one of its own steps,
after the commit and before the session starts (`install()` in host/core, so `tg` and the web app
share it: `enterUsbMode`, which also restarts a session that was started from the shell). tgd has
init parse `boot.rc` first when no boot did (the functions and `tg-usbd` come from it; `boot.rc`
answers a ping to show it is loaded) and starts the init service `tinkerglass_usbswitch`
(`tgd usb enter`). It has to be init's: `sys.usb.config=none` stops adbd, and init kills
everything in adbd's cgroup, setsid children of an ADB shell and a session started from it
included (the first try, from a detached child, left USB unbound and the goggles dark). The
service switches about 3 s after tgd answered, which ends the host's ADB connection. The goggles come back as the same USB device (same VID/PID; only bcdDevice and the
interfaces differ), so the browser's access carries over and the page reconnects over the
control link by itself. The mode then lasts until the goggles restart. A temporary install has no
`boot.rc`, so it cannot switch. The interfaces:

| Interface | Function | Use |
|---|---|---|
| 0–1 | DJI's RNDIS | the goggles' USB network (192.168.60.2, set up by DJI's own services), as in stock |
| 2 | DJI's mass storage | SD card, as in stock |
| 3 | DJI's bulk channel, unchanged | unused on Goggles 3 |
| 4 | DJI's bulk channel, unchanged | DUML (`/bulk/pc`) |
| 5–7 | `ffs.tgp5`–`ffs.tgp7`, placeholders | none: no endpoints, they only hold the numbers |
| 8 | ADB | maintenance; up without a DUML enable |
| 9 | `ffs.tgc0`, link 0 | a connection of the control link (below) |
| 10 | `ffs.tgc1`, link 1 | the same |

Interfaces 0–4 are those of DJI's stock mode, endpoint addresses included (DUML stays OUT 0x04 /
IN 0x85). The two link interfaces are identical (`ff/54/01`, same string) and have no role per
number: a host claims the lowest free one, the web app only the first and `tg screencast` the
highest free one (so it leaves the first to the web app). Each USB interface is held by one program, so two
programs can be connected at once (the web app and eyepiece-pc). Values: `contract/device.json` `usb.*`.

- **The endpoint budget.** The controller has 11 IN and 11 OUT endpoints (a hardware limit), and
  DJI's stock mode already uses most of them. DJI's bulk functions on 3, 5, 6 and 7 are never
  opened on Goggles 3 (only 4, DUML, is; DJI Assistant uses only 4 too), but the numbers must
  stay: DUML must remain interface 4, and DJI Assistant's Windows driver claims 3–7 by number.
  So DJI's function stays on 3 and our placeholders, which cost no endpoints, take 5–7. They
  look like DJI's bulk interfaces (`ff/43/01`, "BULK Interface") and carry no MS OS descriptor,
  so Windows never binds WinUSB there. The layout uses 8 IN and 7 OUT endpoints.
- **RNDIS is part of the mode.** USB-host streamers (Cosmostreamer, Openstreamer) use the
  goggles' RNDIS network and receive the live view over UDP from port 9003, as in stock. DJI's
  own services configure `rndis0`; the host takes 192.168.60.1.
- **The SD card behaves as in stock.** The mode name (`sys.usb.config`) contains
  `mass_storage` because DJI's `vold` puts the card into the mass storage function only then
  (it searches the name for that word). When a host configures USB, `vold` unmounts the card
  from the goggles and exports it; when the host goes away, the goggles take it back. While a
  PC is connected the goggles therefore have no card (no recording, no album), exactly as in
  DJI's own mode.
- **Windows binds WinUSB without a driver step.** Each of our interfaces is its own one-interface
  FunctionFS function (Windows' composite driver fails with code 10 on a function with several)
  carrying an MS OS descriptor (`WINUSB` + `DeviceInterfaceGUID`); the mode has its own
  bcdDevice so Windows asks for it (a new one whenever the interface set changes: Windows caches
  descriptors per VID, PID and bcdDevice). Our interfaces with endpoints never sit on 3–7: DJI
  Assistant's driver claims those numbers. On this kernel the FunctionFS MS OS flag is bit 4
  (bit 3 is SuperSpeedPlus).
- **Who does what.** `tgd boot`, after every boot gate, sets `dji.tinkerglass.usb`; init
  (`boot.rc`) creates and mounts the functions and starts `tg-usbd`, which only holds their
  `ep0`. It writes the placeholders' descriptors first: they have no endpoint files, so `tgd`'s
  check that the link interfaces' endpoints exist covers them too. Once the endpoints exist
  `tgd` sets `sys.usb.config=tinkerglass,rndis,mass_storage` the way DJI switches its own modes,
  checks that it bound and otherwise restores the previous mode. `boot.rc`'s extra `none` action
  removes our links (DJI's removes f1–f8, ours f9–f10), so DJI's modes (the DUML enable) come
  back clean.
- **A new layout needs a restart.** init keeps the `boot.rc` it parsed until the next boot. Its
  setup action first sets `dji.tinkerglass.usb_layout` to its mode name; when the functions exist
  but that value is not this version's mode (an update without a restart), `tgd` refuses the
  switch. Its status reports `usb.restart` when the value differs from the one the installed
  `boot.rc` sets (none before 0.5.0), so a host's newer server judges an older install right;
  the web app shows it as "Restart the goggles once". After a revert across a layout change the
  older `tgd` cannot tell: power-cycle once.
- **`tg-usbd` outlives sessions.** `tgd stop` leaves it alone. If it dies the functions pause
  (`no_disconnect`); init restarts it, the kernel then unbinds the gadget, and the new `tg-usbd`
  binds the mode again (about 2 s without USB).

### Control link

`core.link` (`tinkerglass_link`, started by `tgd` with every session) serves the two link
interfaces with the protocol of [contract/tinkerglass-control.proto](../contract/tinkerglass-control.proto)
(protobuf in a small frame, one frame per bulk transfer; nanopb on the goggles, ts-proto's
generated code under [link.ts](../host/core/src/link.ts), prost in eyepiece-pc; `tg dev proto`
regenerates both, while `tg dev proto --ts-only` regenerates only TypeScript using Node).
CI checks the generated TypeScript against the committed files. It is what a client uses
for everything, the developer tools' root shell included; ADB only carries the host's own server
(below) and `tg adb`.

Connections of two kinds, the same frames and the same handler (events and streams included):

- **The session's**: the two link interfaces of the tinkerglass USB mode, while a session runs;
  each is a connection of its own.
- **The host's own server**, over ADB: the host pushes its own bundle's `tinkerglass_link` to the temp folder (above) and starts
  `tinkerglass_link --socket <name>` (a random name) in an ADB shell it keeps open
  ([adblink.ts](../host/core/src/adblink.ts)). The server removes other builds' `host-*` folders,
  listens on the abstract Unix socket `@<name>`, prints `listening <name>` and serves the one
  client that connects: `tg` through `adb forward tcp:0 localabstract:<name>` (removed again when
  it is done), the web app through WebADB's own socket to `localabstract:<name>`. It exits when
  that client leaves, when nobody connects within `limits.link_accept_ms`, or when its shell's
  stdin closes (the host or its adb went away), so it is never left behind; a second client is
  refused. Not stdin and stdout: Windows' `adb.exe` treats them as text (its stdin stops at 0x1a,
  stdout turns LF into CRLF), a forwarded socket does not. It logs one line per client (its name,
  `adb`, its protocol) plus refusals and errors. It needs no session and works with nothing
  installed, a broken install or an older one (0.1.1 to
  0.3.0 kept their data in `/data/vendor/tinkerglass`: it reads that tree when it is the only
  one, or when 0.3.0 or older is installed, as after a downgrade or a rollback). Requests that need a session (`reload`, `power`, a `set_config` that applies) answer
  `CODE_NO_UI` without one.

Versions match exactly. `Welcome.protocol` is the server's protocol, the highest value of the
`Protocol` enum (`PROTOCOL_V1` in 0.1.1 to 0.4.0, V2 after that). A server answers a `Hello` with
another protocol with its `Welcome`, then `Closing` with a reason, and serves nothing else. A
connection without a `Hello` (a client that kept it across a new server, as in a version
switch) gets one `Closing` that tells it to reconnect, and is not served until it says one. A
client that gets an older protocol does not use the link: the web app stays on ADB and offers
nothing but the update until a newer tinkerglass runs. A newer protocol is an error ("update the
app"). Over ADB the server is the host's own, so the versions always match. The protocol changes
without compatibility code: only goggles have to be updatable, not old clients served.

Freeze rule: once a version with a protocol is released (a `v*` tag), its schema is frozen. Any
change to the messages after that needs a new `Protocol` value. `Hello`, `Welcome` and `Closing`
never change, so every version can say "update" to every other. `tg dev proto --check-bump`
compares the schema (comments and whitespace stripped) with the latest `v*` tag; CI runs it with
the tags fetched and fails without them, locally it skips with a note.

| Request | What it does |
|---|---|
| `status` | the build, the apps, and tgd's own status (`TgdStatus`, with the session's mode and health in `session.info`): core.link links tgd's `state.c` and fills it with the same function `tgd status` prints as text. Typed throughout: `run/session` and the loader's `run/health` as `SessionInfo` and `LoaderHealth`, a mod's kind and the session's mode as enums; text where it is meant for people (the last boot and crash) or is another program's word (init's state of the stock UI) |
| `get_config` / `set_config` | a mod's settings, through the one writer (below); with `apply`, a change that is not live reloads the UI |
| `read_file` / `write_file` | any file the session may read; writes anywhere but `/system` and `/vendor`, whole files only (next to it, renamed at the end) — nothing is restricted beyond what prevents an accident: ADB is root anyway |
| `get_manifest` | one installed mod's `mod.json` as the install wrote it (`manifests/<id>.json`, compact, at most `limits.mod_manifest_max`): its settings, help, secrets, conditions and any later field, without the bundle (eyepiece-pc, phone apps); the goggles' own code reads the line-based `settings` instead |
| `disk_usage` | the mounted block devices and their space |
| `reload` | a fresh UI with the mods (`run/reload.req`) |
| `launch` | an app, as a tap in the menu starts it (below) |
| `power` | reboot, or switch off as the power button does: the session does it, as for `tgd power` (`run/power.req`; it stops the apps, the hub and the link first, so the answer comes before the link closes; `CODE_NO_UI` when no session runs) |
| `start`, `stop`, `boot`, `rollback`, `uninstall`, `leave_ram`, `usb`, `journal` | `tgd start`, `stop`, `arm`/`disarm`/`safe`, `rollback`, `uninstall [--purge]`, `leave-ram`, `usb on|off|switch`, `journal` (below) |
| `new_stage`, `commit`, `settle`, `revert`, `switch_version` | the install: a stage in the temp folder, the stage's own `tgd commit`, `tgd settle`/`revert` with the receipt's id, and `run/switch.req` for a running session |
| `shell_exec`, `shell_open`/`input`/`resize`/`close` | root shell for developer tools (one-shot commands and an interactive PTY, streaming output in `ShellData` events): used by the web root terminal, remote screen, file pull, `tg dev shell`/`snap`/`key`/`open`, `tg ui`, `tg logs --all` and `tg screencast --serve`/`--stop`. Each `shell_exec` runs in a process group and a thread of its own, so the interface keeps answering (the web app's status poll included) and its answer may overtake earlier ones; at most `limits.link_shell_execs_max` (4) at once (`CODE_BUSY` beyond), killed with its group at the deadline its client chose (`timeout_ms`, `CODE_TIMEOUT`, also while the client reads none of its output; 0: none, as `tg dev shell <cmd>` sends; the host's helpers use `limits.link_shell_exec_ms`, 60 s, and wait a little longer) or when its client leaves or says Hello again. The answer comes when the command's output ends: a command that leaves a child in the background redirects its output (`foo >/dev/null 2>&1 &`), or the answer waits for the deadline |

A client may `Subscribe` to events: `status` (the session's run files or tgd's state changed),
`config` (a mod's settings changed, from any client or the goggles' menu) and `log` (the
tinkerglass log's new lines from the moment of the subscription, whole lines in `LogLines`; `tg
logs -f` uses it). An event names what
changed; the client asks for the new state. Each connection has its own event thread, so a client
that stops reading holds up only its own events. The session's connections exist only while a
session runs: a client takes silence on a link interface as "the mods are not running".

**Frames and connections.** A frame's header carries a channel: 0 for the protobuf messages
(at most 16 KiB), 1–255 for the streams opened on that connection (raw bytes, at most
`limits.link_stream_chunk`, 64 KiB, per frame). Per connection core.link runs a reader (it reads
every frame and hands control messages to a bounded queue), a worker (it answers them in order,
so a long one, such as a commit's `tgd` run of up to minutes, holds up the client's next ones),
an event thread, one pump per stream, and a writer thread that alone writes the endpoint. Senders
queue a stack frame around their own buffer and wait for its write: no copy, no producer holding
a lock across transport I/O, and a pump keeps one stream frame in flight so host flow control
reaches the mod. The writer keeps frames whole in two FIFO queues, stream frames before control
frames and a waiting control frame after `limits.link_streams_max` stream frames in a row (conn.c);
each pump has at most one frame queued and sends a `StreamClosed` only once its stream's last
frame was written, so that event follows every frame of its stream, while a `StreamClose` answer
may pass the one frame its pump still had queued, which the client drops (it ended the stream
before asking, and the channel is not handed out again right away). Stopping the connection
interrupts the writer and discards the queue, so a transport that stops draining cannot hold up
cleanup. A new Hello or the client's end ends everything of the connection (its streams, shells
and commands). On USB the client's end is known only from an unplug: a host program that goes
away with the cable in (a closed tab, a killed `tg`) leaves its streams, and the mods' state
with them, until the next Hello on that interface. Nothing transport-specific is in this logic: the reader and writer take a
connection's two file descriptors, whatever carries them.

**Streams.** A host opens a byte stream to a mod with `StreamOpen{service}` (the mod's id); the
mod listens on `run/<mod>/stream.sock` ([tg_stream.h](../device/sdk/tg_stream.h)), core.link
connects there (at most `limits.link_stream_open_ms`, 2 s, so a full accept queue cannot hold the
worker) and answers `StreamOpened{channel}`. With a `pid` (the client's Launch answered it) it
checks the listener's credentials (`SO_PEERCRED`) and refuses another process (`CODE_NOT_FOUND`):
an older instance that still listens while the launched one starts never takes the stream. Bytes go both ways as they come, in frames of that
channel. A stream ends with `StreamClose`, when the mod closes its end, and with the
connection; core.link never waits for a mod: it writes to the mod's socket without blocking
(`limits.link_stream_buffer`, 1 MiB of socket buffer) and drops the stream when that is full
(`StreamClosed` "the mod stopped reading"), so one stream can never hold up the requests. At most
`limits.link_streams_max` (4) per connection; the client ends existing streams as soon as the
reader sees its connection end. The goggles send stream frames first (video never waits behind
answers or events; after `limits.link_streams_max` stream frames in a row a waiting control frame
goes). A host keeps one frame in flight and sends waiting stream frames before control frames, so
video (PC Display) never waits for a request; a request waits for at most 16 stream chunks (1 MiB).
A host closes only a stream whose unread queue outgrows `limits.link_stream_recv_max` (4 MiB). A client
holds one connection and opens all its streams on it; the second link interface is for a second
client (the web app and eyepiece-pc side by side), not for one client's stream. Sharing costs a
stream nothing measurable unless the same connection carries heavy control traffic (file
transfers back to back), and a client that held both interfaces would push the web app onto ADB.
Over ADB streams work the same, on the host's own server's connection. PC Display and Screen
Cast stream this way.

Events are not a heartbeat: they fire on a change, not repeatedly. The web app therefore reads the
status again every 5 s while it is connected, and WebUSB's `disconnect` event covers a pulled cable
at once. Two failed reads in a row (one is a hiccup) drop a control link that stopped answering and
read the status over ADB (its server also works when nothing runs): a session that was stopped or
disabled elsewhere then shows as stopped, not as the last sighting. An ADB transport is reconnected first. If
neither answers, the connection is lost: the overview says so and offers Reconnect. The goggles
coming back on USB, or that button, picks them up again — the link if the mods answer, else ADB.

The status also carries the goggles' own battery (`tgd status`, so `tg status`, the web app's chip
and every link client see it). Its only source is the pack's MCU: dji_sys logs its report about
every two seconds (`DUSS7F ... real_soc:97,bat_on_charge:0,...,temperature:250,...`), and `tgd`
parses the tail of that log — there is no `/sys/class/power_supply` and no battery service on this
build. Both the session's domain and the ADB shell may read the log (measured).

What stays ADB's shell: only pushing and starting the host's own server (and `tg adb`). Every
operation — reads, state changes and developer tools (the root terminal, `tg dev shell`, remote
screen, `tg dev snap`/`key`/`open`, `tg ui`, `tg logs --all`) — goes through the control
protocol on either transport. Both the web app and `tg` use the same transport rule: try a USB
link interface first (`tg` the lowest free one, the web app only the first), and fall back to ADB
with the host's own server otherwise.
Toggling developer mode in the web app stays on the USB link without switching to ADB. `tg` opens
its link interface per interface (`node-usb` on Linux/macOS; `koffi` + `winusb.dll` by
`DeviceInterfaceGUID` on Windows, lowest interface number first, avoiding libusb's whole-device
open); `--adb` or `--serial=S` forces ADB, and `--pr`/`--bundle` on read commands
uses that bundle's server over ADB. When `tg` falls back to ADB it uses this tree's server (built
with the NDK and kept while `device/` and `contract/` are unchanged, else the CI bundle's of this
commit) or `--bundle`/`--pr`.

**The fallback rule.** A transport that works is not switched. When the link drops and no
operation runs, the web app connects again in the default order — the link once, then ADB with
its own server — and keeps whichever answers; without ADB it keeps looking for the link (the mods
restarting). Reconnect does the same. One case skips the link: a session this page stopped took
its link server with it, so there is nothing to Hello at; the page goes straight to ADB, which
reads the stopped state (and the Logs and More tabs keep working). An operation that runs (install, start, stop) reconnects
itself in both the web app and `tg`: it tries the USB link three times, then falls back to ADB.
Goggles 3 that stay enforcing (the host's server could not switch SELinux, below) are refused at
once with the reason, and nothing retries.

**A held link.** The web app claims only the first link interface, so the claim itself shows a
holder in another tab, another browser or another program, and the second interface is left to
eyepiece-pc or a `tg` command. A refused claim keeps the page on ADB with the reason (who usually
holds it) and the link is not retried every two seconds, so the page never flips between the
transports; Reconnect, after the other lets go, is the way back. `tg` takes the lowest free one,
and says so with the likely holders when both are held. DJI Assistant claims neither interface.

A claim refused with Chrome's "an operation that changes interface state is in progress" is not
another program: it is a state change still in flight — the page's own release after a lost link,
or the close of its ADB transport a moment earlier. That one is retried for a second or two; only
a claim that stays refused is reported as a held interface. A link whose Hello fails closes its
device, so the interface is free for the next attempt instead of looking claimed.

Head tracking is not part of the control requests: PC Display's poses travel with its video, in
its stream, where they are produced and used.

### Changes: requests that run tgd

`tgd` stays the only writer of `/vendor` and of boot start. core.link does not write them: for a
change it runs `tgd <command>` and answers with the result. The same commands work from a bare
ADB shell (`tgd help`), for a person debugging the goggles.

**tgd's command line is plain text.** A command prints one line for people on stdout and exits
with 0 (done), 1 (failed), 2 (usage) or 3 (partly done: it did something, not all; the line says
what). `tgd status` prints `name: value` lines. There is no JSON: the hosts get typed data from
core.link instead (`status` is filled by the same code `tgd status` prints from).

**How results get back to the host.** The server runs `tgd` in a child (its own session, stdin
from `/dev/null`; for `start` and `usb switch` in the session's domain), and
reads its output:

- the last stdout line becomes `Response.message`; exit 0 is `CODE_OK`, any other `CODE_FAILED`
  (the line says what was done and what not);
- the long commands (`commit`, `settle`, `revert`, `rollback`, `uninstall`)
  write their log lines to stderr too, and the server sends each as an `Event.Progress` with the
  request's id, the step's text and `writing` (whether `/vendor` or the boot trigger is being
  written); the first one names the command (`tgd commit …`);
- what a host needs as data, the server reads after the command: the commit's result
  (`Committed`: id, directory, rollback target) from `tgd commit`'s own last line, which names
  what that commit published (the shared receipt `state/install_id` can already be a second
  commit's); `current` before and after a rollback or revert (`Rolled`), the versions left on
  `/vendor` after an uninstall (`Uninstalled`), the USB mode's files and `sys.usb.config`
  (`UsbState`).

**Requests that end the link.** A stop or `boot never` with a session running, and leaving a
running RAM try, end the session and so the connections it serves (the USB link interfaces). On
such a connection the server answers `CODE_ENDING` first and runs `tgd` after the answer is sent;
the host then waits for the connection to go, reconnects (ADB, or the link once a new session
runs) and checks that the session stopped. A revert or an uninstall on a session's connection
with a session running answers `CODE_NO_UI`: their result (and progress) must reach the host, so
it stops the session first and sends them over ADB. The host's own server (`--socket`, over ADB)
is not the session's: it answers once `tgd` is done.

**Every request has a timeout**, and the error names the request: read 8 s, write 10 s, start
30 s, stop 40 s, boot 20 s, settle 60 s, revert 90 s, uninstall 120 s, USB 20 s (`TIMEOUTS` in
[link.ts](../host/core/src/link.ts)). A commit waits 10 minutes, far beyond any measured one; when
that passes or the link goes first its result is unconfirmed (`CommitUnconfirmed`), not failed:
`tg` says to check the status, and the app keeps a "may still be writing, do not switch off"
warning until a status read shows `/vendor` read-only again.

**The install, step by step** (`install()` in host/core, the same for `tg` and the web app):

1. check: the status, the firmware;
2. prepare: the plan; a session that cannot switch in place is stopped;
3. upload: `new_stage`, then every file with `write_file` into `<stage>/files/`. The host keeps
   up to 8 chunks of 12 KiB in flight (a window of requests), so the link's round trip does not
   set the speed (a 3.9 MB install of 79 files took 3.0 s over USB, about 1.3 MB/s);
4. commit: the stage's own `tgd commit <stage> [--ram]` writes `/vendor`. This is the dangerous
   write: the progress lines say `writing`, and `tg` and the app say so until the step ends;
5. USB mode: over ADB, a real install puts the goggles into the tinkerglass USB mode
   (`enterUsbMode`); when the switch cannot be confirmed the install carries on over ADB with a
   warning;
6. start: a running session switches in place (`switch_version`; a new `tgd` hands over, above),
   else `start`;
7. health: the status until the new directory reports healthy;
8. finish: `settle` (old versions go, boot start as asked), or `revert` to the previous version
   when health failed.

**SELinux in the server.** The host's own server switches SELinux to permissive when it starts
with `--socket` and the goggles are enforcing (through `/dev/mem`, as `tgd boot` does; safety.md,
I8). If it stays enforcing it prints `enforcing` and exits 3 before it listens, and the host
refuses the goggles with the reason (`StaysEnforcing`). The Goggles N3's server neither switches nor
refuses ("Two layouts, two backends").

### Mods are all-or-nothing per install

Every installed mod is loaded. Choosing mods happens at install, update means reinstall with the
same selection, and settings live in `config/<id>.conf` (a feature that is off is a setting, not
an unloaded mod). The tested configuration is the installed configuration, and toggling never
writes to `/vendor`.

### Head tracking (IMU)

A provider in the hub (see "Shared hardware" below), not per mod. Implemented: PC Display's
bus code moved into `core.hub`, and the bridge is the hub's first client (it no longer touches
DJI's bus). Host-tested; not yet validated on hardware.

### Settings belong on the goggles

Everything that can be set on the goggles is set there, so there is one place for each setting
and no web form to keep in sync. The web app keeps what only a computer can do: install and
update, uploads (pictures), logs and reports, the developer tools. Until the goggles have the
tinkerglass settings app, the web app's form for a mod's `config` stays as the fallback.

### UI on the goggles: data for settings, code for apps

| What | How | Why |
|---|---|---|
| Settings (toggles, choices, numbers) | **data**: the `config` schema in `mod.json`, rendered by the tinkerglass settings app (one entry in More) | one look and one joystick model for every mod; nothing of the mod runs to show its settings, so a broken or crashing mod can still be configured or turned off; the CLI, the app and agents read the same schema |
| Anything richer (lists of content, live views, games, setup flows) | **code, in the app's own process**, with a small UI toolkit from the SDK (list, text, value, image, dialog; draws into a buffer on the app's plane; fonts from the PC Display text code) | complex UI needs real code; out of `dji_glasses` it can't freeze or crash the stock UI |
| Changes to DJI's own screens | only entries in DJI's menus (`core.menu`) and narrow hooks (`background`) | patching DJI's widget objects per mod breaks with every firmware and takes the stock UI down with it |

Implemented: `device/lib/ui` (`tg_ui.h`; a program opts in with `"use": ["ui"]`) and the
settings app `core.settings` (More → tinkerglass, on the N3 tinkerglass in the main menu, the only entry tinkerglass adds there, or LEFT
on the home screen: core.display's console key). It is a
console with a rail of four categories: Home (read-only status: cards, a row per mod that
declares one, devices and viewers, recent errors: [mods.md](mods.md#home)), Mods (one row per mod;
its page holds everything of it: first its menu entries by their `kind`, a switch or what starts its
app, then its status card if its `page` block asks for one, its settings, and read-only the strings only the web app sets),
Logs (tinkerglass.log and the logs mods
declare, in Atkinson Hyperlegible Mono with INF/WRN/ERR badges, warnings and errors by default;
three dropdowns pick the log, the level and the mod, Left/Right move between them and OK on a line
shows it in full) and System (reboot, stop until reboot, off permanently: buttons that ask first).
It opens on the rail at the last category. Up/Down stop at the ends. Right or OK enters a category
that has a row to select (Home without errors has none); Left or Back returns to the rail; Back
on the rail closes. The Mods list is in name order; a row only opens its page (Right or OK); on the page Left/Right
adjust a field or flip the switch, and Back returns to the list.
The rail's LIVE footer shows the mods that declare a `footer`. The host writes the
settings schema into the installed version (`settings`). A setting marked `"live"` in `mod.json`
is saved to `config/<id>.conf` as it changes and its mod notices the change itself, so a choice
(a sound, a background, an OSD font) is heard or seen at once. The others are staged until Back or
Apply; only pages with such settings have an Apply bar. On closing, the console requests a UI
reload (`run/reload.req`, a flag any writer may set) if a staged write required one. What a page
starts after such a change would die with that reload, so it goes to the next UI instead: the
console leaves tgd a request of its own (`run/launch.after-*`, one id per line) before the flag,
tgd takes those requests with the reload and, once the new UI's loader reports every module
initialised and frames drawn, turns each id into a launch request. Switching a toggle off is
requested at once even then: handed on, its program would switch it on again, and the reload
stops only the processes whose executable is in the install, not everything a toggle may own.
When the flag cannot be set at closing, the console withdraws its request. Without a pending reload, a
toggle or an action is requested at once and an app once the console's popup is released (the app
opens its own); the console writes the request before it closes, to say "Not started" when it
cannot, and only names it into place after. System acts on tinkerglass itself: reboot the goggles, stop
the mods until the next power-on (`run/stop.req`), and turn tinkerglass off for good (the kill
switch, `state/disabled`, then the same stop). Each ends the app once its request is written; the session
does the rest. A request that cannot be written keeps the console open with a red note: a Turn off
whose stop failed says so and can be retried, one whose marker failed stops the mods and says
they still start at power-on.

The console caches bounded log tails by inode, size and modification time. An unchanged poll
doesn't parse the logs or repaint the pane. Stock-UI pills use a separate worker: it samples
status files on the contract poll interval and checks that their writers still live. Only a
change to the visible pills needs a bitmap update on the UI thread; the frame-push hook does
no badge work.

### Settings: one schema, one writer

The installed schema is the only place that knows a setting: its type, choices, range and
default. `config/<id>.conf` holds only what someone set. Every reader and writer goes through the
same code ([tgc.c](../device/runtime/common/tgc.c), `tgc_cfg_*`):

- **Reading** (`cfg_get` for the mods, the settings app, the link, `tgd config get`): the stored
  value, checked against the schema, or the default. An unknown choice (a removed picture, say)
  or a bool or number that is not one reads as the default; numbers stay in their range. A mod
  needs no defaults or fallbacks of its own, and an install writes no config files.
- **Writing** (the settings app, the link's `set_config`, `tgd config set` for ADB clients): the
  given keys only, checked the same way, merged with the file's other lines under a lock and
  written atomically. Two clients changing different settings at the same time both win.
- **Noticing a change**: the loader watches each module's config file and data folder (twice a
  second, one thread for all) and calls the module's optional `tg_mod_changed(what)`. `background`
  redraws on it, `sounds` plays the new choice once; a mod that only uses a value when something
  happens just calls `cfg_get` then.
An app is in front while it holds the screen (below); BACK always gets it out, holding BACK
closes it from anywhere.

### Shared hardware: one owner in core (the hub)

Some hardware has room for one user at a time:

| Resource | Why it can't be shared directly | Model in the hub |
|---|---|---|
| Head IMU attitude | one on/off switch on the MCU; the stream goes to one bus address (`test:3`); a second user's "stop" breaks the first, a forgotten stop floods the system log | shared stream: the first subscriber starts it, the last one (or its death, when its socket closes) stops it; 100 Hz fan-out (**implemented**) |
| External USB-C host/OTG (`f9100000.usb`) | one dual-role controller shared with gadget mode (ADB, WebUSB, `pcdisplay`, `screencast`); a dropped switch or hung client would leave USB stuck out of peripheral/ADB; reading `debugfs` while clock-gated in `idle` panics the SoC | exclusive lease (`TG_HUB_TOPIC_USB_HOST`, **implemented**, `zv902` only): refuses second holder or active/connecting/unreadable PC gadget (`android0/state != DISCONNECTED`, rechecked before the host write); adopts hardware M7 DRP host or switches `0 → 2`, requires periodic `TG_HUB_KEEPALIVE`, restores `0 → 1` on release, crash, watchdog expiry, hub restart or session end (`run/hub/usb_host` + `--usb-restore`), and gates `tgd rollback` until recovery completes |
| Screen (video plane + GUI hidden or shown over it) | one plane, one GUI lease | exclusive "foreground" grant; ends when the app exits or dies (not yet: `core.display`'s lease) |
| Buttons | `EVIOCGRAB` is exclusive (and refused to `dji_services` under enforcing; sessions are permissive) | the foreground app reads them; core.display's key filter keeps them from the hidden UI; BACK ends the grant if the app doesn't (not yet) |

Decision: this is **core, not extensible**. One process, `hub`, started and restarted by `tgd`
with each session, outside `dji_glasses` (a crash never takes the UI down). Its providers are
compiled in and each has a versioned interface in the SDK; mods are clients over a Unix socket
in `run/`. Mod-supplied providers would bring back the conflicts between mods, and the cleanup
that matters for safety (stop the MCU stream, restore the USB mode) would live in code outside
this repository. New providers come through this repository; if a need appears that core can't
cover, the socket protocol can admit external providers later. First provider: the IMU
(PC Display's `headtrack.c` moves into the hub and becomes its first client).

Implemented (`device/core/hub`, client interface `device/sdk/tg_hub.h`; host-tested, not yet
validated on hardware):

- **Lifecycle.** `tgd` starts `core/bin/tinkerglass_hub` from the resolved version dir right after
  `dji_glasses`, notices a death in its session loop (`WNOHANG`) and restarts it after 1 s,
  doubling to 60 s while it keeps dying. A hub death is never a UI crash; the health check and
  the attempt ladder don't look at it, and a version without the hub runs
  without one. At the end of a session `tgd` sends SIGTERM before it stops the UI, waits up to
  5 s after the stock UI is back, then kills. The hub sets a parent-death signal, so it doesn't
  outlive `tgd`, and holds `run/hub/hub.lock` (one hub at a time).
- **Protocol.** A `SOCK_SEQPACKET` socket, `run/hub/hub.sock`, one message per packet: a fixed
  16-byte header (magic, version, type, topic, status, seq), then a payload whose size is fixed
  per type and version and checked by both sides. `HELLO` names the client and carries its
  version; another version gets `TG_HUB_E_VERSION` and the hub's version in the same fixed
  header, then the hub closes. `SUB`/`UNSUB` per topic; samples count in `seq`, so a gap is
  what a slow client missed; events tell subscribers when a provider can't start or failed. One
  thread and one `poll` loop; a client's full socket costs that client samples, never anyone
  else's, and a reply waits in a one-message slot. At most 16 clients.
- **Providers.** Compiled in (`hub.h`): a provider says what the first subscriber and the last
  one gone mean for its hardware (`start`, `stop`), gets polled (`fd`, `readable`, `tick`) and
  must leave the hardware stopped at `shutdown`; the core does clients, reference counts and
  fan-out. An exclusive resource (the screen grant) would refuse a second subscriber.
- **IMU.** The hub never loads DJI's bus framework. While the topic has subscribers it runs a
  helper, the hub binary again (`--imu-helper`, fork + exec), which joins the bus as `test:7`,
  takes `test:3` (or gives up: DJI's liveview uses it), sends the start and pipes each packet
  that is a unit quaternion to the hub. `test:3` is held only while someone subscribes. The stop
  goes out on every way the stream can end: last unsubscribe or client death (the hub closes the
  helper's control pipe; the helper stops and exits), the hub's exit (bounded wait, then SIGKILL
  and the stopper), the hub's death (control-pipe EOF and a parent-death signal; the helper has
  its own session), the helper's death or an unacknowledged stop (the hub runs the stopper,
  `tinkerglass_hub -Z -f`), and both dying (the helper writes `run/hub/imu_on` before its first
  start and removes it after an acknowledged stop; the next hub start and `tgd` at the end of
  the session run the stopper when they find it). Only the two fixed payloads ever reach
  `imu:2` (`mcu.h` has nothing else). `tinkerglass_hub -Z` by hand sends the stop unless a hub
  runs (that hub owns the stream; a stop from outside would break its clients); `-f` sends it
  anyway.
- **USB-C host/OTG (`TG_HUB_TOPIC_USB_HOST`).** Exclusive provider (`device/core/hub/usb.c`,
  `usb_sysfs.c`, `usb_fake.c`) for the external port `f9100000.usb` on Goggles 3 (`zv902`) only
  (disabled with `ENODEV` under `TG_FLAT` / Goggles N3; never touches internal `f9000000.usb`, which
  hosts the Sparrow2 O4 radio on buses 1–2). Before granting a lease (and again immediately before
  writing the `host` action — both on the direct `idle → host` path and after the delayed `idle`
  settle) it refuses a second holder, an incomplete restore retry, a concurrent `tgd`
  install/rollback/uninstall/leave-ram (`LOCK_SH | LOCK_NB` on `tgd`'s vendor lock held around
  creating `run/hub/usb_host`), or any active, connecting, or unreadable PC gadget state
  (`android0/state != DISCONNECTED`, fail-closed) with `TG_HUB_E_BUSY`. When a compliant USB-C device
  (5.1 kΩ `Rd`, e.g. a Betaflight FC) already triggered hardware DRP host mode via the M7 MCU
  (`e3tm7`) and `dji_sys`, the hub adopts it without bouncing `otg_state`. Otherwise it persists
  `run/hub/usb_host` first and transitions through `idle` (`0 → 2`), publishing `tg_hub_usb` samples
  (role, VBUS, external bus-3/4 VID:PID and `/dev/ttyACM*`). The lease requires periodic
  `TG_HUB_KEEPALIVE` (`limits.hub_usb_lease_ms`); client exit, client `SIGKILL`, watchdog expiry,
  active forced-lease revocation (`hw.pc_configured`), hub exit/crash or `tgd` session end
  (`cores_finish()` → bounded `cores_usb_restore()` running `tinkerglass_hub --usb-restore`) all
  restore peripheral mode (`0 → 1`, or confirm `peripheral` + bound `g1/UDC` before clearing the
  marker). After peripheral settles,
  the hub waits a short grace period (`500 ms` on device) for `init`/`tgd usb`/`tg-usbd` to bind
  `g1/UDC`, and only falls back to a direct `g1/UDC` bind (never `sys.usb.config=none`) when no
  gadget mode switch is active (`init.svc.tinkerglass_usbswitch != running` and
  `sys.usb.config` non-empty and not `"none"`). The marker stays held and restore retries with
  backoff until both `peripheral` and a bound `g1/UDC` are confirmed; `tgd rollback`, `leave-ram`,
  and `uninstall` share `usb_recovery_gate()` (`cores_usb_restore()` against the current hub) and
  refuse to swap, unmount, or remove the runtime/marker while `run/hub/usb_host` remains. Never
  reads `/sys/kernel/debug/f9100000.usb/` (see `docs/safety.md`, I13).

### Backgrounds

The stock UI loads its home screen picture (`background_disconnect.jpg` in
`/system/etc/extern_bitmap`) once when it starts, and decodes it with the hardware JPEG decoder.
Mod `background` interposes `open`/`openat` and serves another file for it. The screensaver's
pictures stay DJI's: the screensaver changes pictures while the goggles are worn but idle,
which a fixed picture would defeat.

Four calm, dark presets (tinkerglass, the branded default: the mark over the contour map;
Aurora, Stars, Contours), the user's uploaded picture and DJI's, chosen on the goggles or
from the pictures in the web app (setting `picture`). The presets are JPEG files shipped as
assets of the mod (60–170 KB each at 1920×1080, about 0.4 MB together, counted in the
bundle's size budget), served from the installed files. Options considered:

| Option | Good | Bad |
|---|---|---|
| drawn on the goggles on demand (the first version) | about 30 KB of code for any number of presets; a file in `data/` only for the chosen one | a JPEG encoder and a generator on the goggles; floating point that had to give the same bytes there and in tests; the first start after a choice waits for the drawing |
| **JPEG files shipped in the bundle** (chosen) | no generator or encoder to keep exact, a new preset is a file; nothing to wait for | about 0.5 MB of the bundle; every new preset grows every install |

Live: a new background shows at once, without a UI reload. The mod's watcher thread notices a
new choice or upload (every 0.5 s), then has
`core.display` run the home bitmap's `Reload` on the UI thread (`ui_post`, display API v2:
Embedded Wizard state may only be touched there; `core.display` runs queued functions after
`EwProcessSignals` in the UI's main loop). `stat` of the stock path is redirected too, so the
image loader's cache key changes with the picture. Without the symbols (another firmware) a
choice shows after the next UI start.

### Sounds

The buzzer is a piezo on a PWM output, owned by DJI's `BuzzerManager` in `libapp_util.so`. The
UI asks for a sound by WAV name (`buzzer_play`); the manager maps the name to a note list and
plays it note by note through `BuzzerManager::playBack(freq, duty %, ms)`.

The settings console runs in a separate process. Each button action sends a small datagram to
`core.display`, which calls `buzzer_play` in the UI process, even at list boundaries.
All keys request `2-ButtonAndSelectBox.wav`, like DJI's menu.
The home-screen shortcut sounds when the console opens. The sounds mod's selected set,
volume and mute therefore apply there too; without the mod, DJI plays the stock clicks.

Mod `sounds` interposes `buzzer_play` and plays its own note lists through that same
`playBack` from its own thread, so it writes nothing the stock UI doesn't write and DJI's mute
flag and buzzer mutex still apply. Options considered: changing pitches inside
`gs_buzzer_playback` (only pitch, every sound alike, warnings too), replacing `playEffect` (sees
only the pattern name, so a warning and a click can't be told apart), writing the PWM files
ourselves (gapless, but device access of our own under the UI's policy). A set replaces the
navigation clicks (move, select, back) and the connected chime; warnings, recording and every
other sound keep their stock pattern in every choice. Known limit: `playBack` switches the output off around every note
(~6 ms), so glides and decays are made of steps of 8 ms or more.

Volume: a piezo's loudness follows the PWM duty cycle (the fundamental's amplitude is
sin(π·duty), loudest at 50 %; the stock click uses 8 %, a quarter of the possible amplitude).
The `volume` setting (10–200 %) scales the duty of every note the mod plays by that amplitude.
Away from 100 %, "Original" plays DJI's own click patterns (`B_DI`, `B_DIDI`) through the mod,
scaled; at 100 % it is the untouched stock path.

Apply to all sounds (`all`, on by default): every note of DJI's player ends in `gs_buzzer_playback(buzzer,
freq, duty, ms)`, which `SoundWithBuzzerPolicy::playBack` reaches through libapp_util's PLT, so the
preload wraps it. With the setting on, the wrapper scales the duty of DJI's notes by the volume, or
for "Off" sleeps for the note's length instead of sounding (DJI's timing, repeats and stop stay as
they are). Notes from the mod's own thread are scaled already and pass untouched. Turned off,
everything but the clicks keeps the stock volume and sounds even with "Off", so a low battery is
never silent. Nothing in `dji_glasses` calls libapp_util's direct-PWM helpers
(`gs_buzzer_warning`, `gs_buzzer_BatWarning`, `gs_buzzer_pairing*`); every sound comes through
`buzzer_play`.

### Remote access (people and agents)

`tg dev snap` (screenshot of the GUI plane, scale 1/2/4) and `tg dev key` (evdev taps from the
contract's key map) use the same host-core calls as the app's Remote panel (Developer mode):
the screenshot with the joystick and BACK laid over it. An agent loop is
`tg dev push` → `tg ui go …`/`set`/`expect` (the state `tg_ui` writes, docs/dev.md "Driving the UI")
→ `--snap=ui.png` only to judge the look; `tg dev key … --snap` for DJI's own UI. The screenshot follows the
buffer the UI pushed last (its frame descriptor's memory object holds the mapped address);
the video plane is not captured.

### Web app: offline, one version at a time

The web app is a static site (SvelteKit, every page prerendered; `/app` runs in the browser
only) with the mod bundles of the same build in it, one for each goggles model
(`static/bundle/tinkerglass.zip` for the Goggles 3, `tinkerglass-zv300.zip` for the N3; copied in by
`tg web` and CI). The app loads the one for the connected goggles, and every plan refuses a bundle
built for another model. Rule: **the app and the bundle are one pair from one deploy**; a page never
installs a bundle of another deploy, and a new app never meets an old bundle.

| Part | Where | Does |
|---|---|---|
| service worker | [offline.ts](../host/web/src/lib/offline.ts) (entry `src/service-worker`) | precaches the whole build into one cache per version (`tinkerglass <base path> <version>`): every prerendered page, SvelteKit's hashed assets and version file, the static files and the bundle; serves those only from that cache |
| page side | [update.svelte.ts](../host/web/src/lib/update.svelte.ts), `UpdateNotice` | registers the worker (production builds only), shows "new version ready" and switches on the user's click |
| build | [vite.config.ts](../host/web/vite.config.ts), [site.ts](../host/web/src/lib/site.ts) | the bundle's sha256, compiled into the app and the worker |
| manifest, icons | [pwa.ts](../host/web/src/lib/pwa.ts), `routes/manifest.webmanifest`, `routes/icons/[file]` | generated at build time; previews get their own name and colour |

Why the pair can't come apart:

- Cache-first for everything of the build, network for nothing of it: a page, its code and the
  bundle it fetches all come from the cache of the version that is running. Network-first pages
  would mix a new page with an old cache.
- A new version installs into a cache of its own, fetching past the HTTP cache, and only if
  every file arrives and the bundle has the hash it was built with (a CDN still serving the old
  zip fails the install; the browser tries again later). Until then the old version stays.
- It takes over only when the page asks (the user's Reload, disabled while `app.busy`; other
  tabs are seen through a shared Web Lock that every operation holds) or when no tab uses the
  old version. Activation deletes the older caches of the same base path.
- The app checks the bundle's hash itself before using it, for what the worker can't rule out
  (a tab switched under it by another tab, an evicted cache, no service worker at all).

Previews run the same worker; each preview has an origin of its own, so its caches, installed
app, USB permission and stored ADB key are separate from production's. `tg web` (vite dev)
registers no worker, so a dev server always serves the working tree.

Considered: Workbox (a dependency and a build step for what is about 100 lines here), SVG-only
icons (Chrome on Android wants PNGs for installed apps; drawn at build time instead, without an
image library), a static manifest (can't name a preview as such).

### Web app: the flow

One primary action per screen ([routes/app](../host/web/src/routes/app/+page.svelte),
[app.svelte.ts](../host/web/src/lib/app.svelte.ts)):

1. **Connect.** One button. Goggles in the tinkerglass USB mode with the mods running: the
   control link on a link interface, no ADB (status, settings, uploads, logs, memory and storage, a
   restart all go over it; settings changed on the goggles or by another client show up through
   its events). Otherwise ADB: enabling it over DUML asks about an untested firmware first; the
   goggles re-enumerate and the app picks them up (polled twice a second). Only when the browser
   needs a fresh permission for the ADB device does it ask for a second click. Over ADB the app
   runs its own server there (above), so the same requests work. With the link in use, a step
   that needs ADB (install, stop, start, power-on start, the report, developer mode) closes the
   link and connects ADB; afterwards the app releases ADB and opens the link again when the mods
   run in the tinkerglass mode. Never both at once.
2. **Install.** The mods as cards, the bundle's defaults ticked; Install (on `/vendor`, starts the
   mods now; always the primary action) or "Just try it" (RAM until the goggles restart; over an
   installed version only on previews). Boot start
   is never switched on here: off on a first install, an armed one stays armed on an update.
   On an untested firmware without the connect-time question, Install asks once.
3. **Progress.** Steps, a ring and the time left ([progress.ts](../host/web/src/lib/progress.ts)):
   the upload from measured bytes per second (an earlier upload's speed until then), the stock
   UI's settle wait (`ui_settle_s`) after the running session was stopped or as `tgd` logs it,
   the health check from the modded UI's age on the goggles' clock, a few seconds for the
   round trips; "estimating" while a part is unknown. At the early report the app switches to
   the overview with a "final health check" box in the status card (time left, bar, that the
   buttons unlock afterwards, what happens if the mods crash; the status line above stays short); a failure after that is reported with the rollback. Live
   settings stay editable in that window (the mods run, and a config write
   touches no `/vendor` file); everything that would change `/vendor` or restart the mods is
   locked until the check, finalize and arming are done — and looks locked; pressing a locked
   control flashes that box (and the progress card of a restart).
4. **Overview.** Status and chips (connection, firmware, version, power-on start), Restart/Stop,
   then **Start automatically at power-on**: the switch arms or disarms boot start
   (`setBootStart`: the `/cache` trigger and state, no restart), with the rules when it steps
   aside by itself ([bootstart.ts](../host/core/src/bootstart.ts), the same text `tg boot on`
   prints), the last boot and the failed-start counter. Tabs: Mods (settings, uploads), Logs
   (the goggles' log, the PC Display bridge's, this computer's USB/ADB log, the report), More
   (pause, developer mode, uninstall, disconnect).

While the connected goggles run an untested or unknown firmware, every page shows a sticky
warning ([firmware.ts](../host/web/src/lib/firmware.ts)). Saving a setting that needs a reload
writes `run/reload.req` (what the goggles' settings app does: a new UI without the stock UI in
between) instead of a full restart. `tg web` serves `/app/?demo=<screen>` with made-up state
for design work ([demo.ts](../host/web/src/lib/demo.ts); not in builds).

## Boot start

Boot start is **opt-in** (`tg boot on`, or an install with `--boot-start`) and offered per firmware
(`contract/firmware.json`). On fw 01.00.1600 init reads no rc file from writable storage, so
the start goes through DJI's saved-command hook: `tgd` plants one fixed command line in
`/cache/upgrade_test`, `upgrade_test` runs it once on the next boot, it makes init parse
`/vendor/tinkerglass/boot.rc` (`ctl.loadrc`) and sets the property that starts `tgd boot` in the
stock UI's domain. Every failure ends in the stock UI. Details, gates and the recovery ladder:
[safety.md](safety.md). Without boot start, sessions start from the host (the ADB shell).

The N3 uses the same saved-command files with `/vendor/tg_boot.rc`: its `tinkerglass_boot` service
starts the stock `dji_glasses` binary with `/vendor/tg_bootstrap.so` preloaded in `dji_services`;
the starter replaces the process with `/vendor/tg_tgd boot`. From there on it is the same code as on
the Goggles 3, without the switch to permissive and the USB mode.
