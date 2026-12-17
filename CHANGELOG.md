# Changelog

What each tinkerglass release changes, and what it adds to the mod SDK and the core modules, so a
mod can require them in its manifest's `sdk` and `requires` ([docs/mods.md](docs/mods.md)).
Newest first.

## Unreleased

### SDK 1.5.0

- `TG_HUB_TOPIC_USB_HOST`, `TG_HUB_KEEPALIVE`, `TG_HUB_E_BUSY`, `tg_hub_usb` and client lease
  helpers (`tg_hub_usb_acquire`, `tg_hub_usb_keepalive`, `tg_hub_usb_release`) in
  [tg_hub.h](device/sdk/tg_hub.h) for coordinated, fail-safe external USB-C host/OTG access.

### core.hub 1.1.0

- Exclusive external USB-C host/OTG provider (`TG_HUB_TOPIC_USB_HOST`) supporting both hardware
  M7 DRP host mode and software-forced `idle → host` switching, with conflict checks
  (`video.lock`, active PC `android0=CONFIGURED`, second subscriber), keepalive watchdog,
  `run/hub/usb_host` crash-recovery marker, and `--usb-restore [-f]` recovery (also invoked by
  `tgd` at session end).

### SDK 1.4.0

- `tg_style` in [tg_palette.h](device/sdk/tg_palette.h) and `tg_ui_set_style`: a theme can change the
  shapes that `tg_ui` draws, not only its colors: squarer corners, bevelled edges, a band behind
  headings, check boxes for switches, trackbars for sliders, and a separate color for dialogs and
  lists (for a translucent card). A palette file of version 2 carries the style after the palette;
  `tg_ui_load_palette` reads both versions. A style of zeros is the toolkit's own look. A file without a
  style, or its removal, takes back only a style that came from a file, not one from `tg_ui_set_style`.

### SDK 1.3.0

- `tg_ui_open_canvas` in [tg_ui.h](device/lib/ui/tg_ui.h): the fonts and a canvas without the
  screen or the buttons, e.g. for an overlay card.

### SDK 1.2.0

- `cfg_get_many` on `tg_host` reads multiple config keys from one config-file revision atomically.
- Added [tg_palette.h](device/sdk/tg_palette.h), `tg_ui_set_palette`, and `tg_ui_load_palette` with
  16 shared UI palette roles backed by `<run>/ui/palette` (managed by `tgd` and cleared on session
  start).
- Restyled warning/error log rows, Home alerts, and diagnostic detail modals onto a protected dark
  surface (`#0c1416`) with a colored left stripe and high-contrast text so diagnostics stay
  legible under any theme.

### core.settings 1.6.0

- The Home header shows the build version first (`v0.5.0-dev-f4b441e  ·  Up 17m  ·  Data 10% used`).
- `tg_ui`'s header status may use the space a short title leaves free, not only half the pane width,
  so the storage text is no longer cut off.

### core.settings 1.5.0

- Follows the style of a version 2 palette file, as it follows the palette.
- An `enum` setting can have 16 options (12 before); the list scrolls after 8. The control
  protocol's schema answer and the runtime's option storage hold the longest permitted list
  (16 options of 60 characters).
- A danger question (reboot, power-off, permanent disable) gets no title band: its title keeps
  the palette's text color.

### core.settings 1.4.0

- Syncs `<run>/ui/palette` via `tg_ui_load_palette`, coloring the console live and restoring the
  original palette when removed.

## 0.4.0 - 2026-12-14

### Added

- Mods: Analog (analog FPV video on the goggles' own radio, with reception HUD, recording and a
  channel quick bar; beta), Network (join a Wi-Fi network or open a hotspot; beta), ScreenCast
  (the goggles' view on a PC over USB or the network; beta), Aircraft List (hide rows of Select
  Aircraft).
- Analog mod:
  - 16:9 and Native 2x (1280x960) picture shapes.
  - The radio follows the signal level itself (fast gain).
  - 4-antenna combining runs on the radio's CP core.
  - Weak-signal filters on by default and a steadier picture at the edge of range.
  - The 2.4 GHz remote module is silenced while it runs.
  - Recordings last as long as the flight.
  - The HUD shows the goggles' battery, with a choice of layout and placement.
- `tg screencast` starts and stops a network cast; `tg ui` drives the goggles' console by state
  (`go`, `set`, `expect`, `run`).
- Mod manifest schema 3 (maturity, authors, SemVer `sdk` range), standalone mod release archives and
  schemas for mod and release metadata; a mod brings its own constants (`contract.json`), protobuf
  schemas and code for another processor.
- Mod proxy: a caching proxy for GitHub mod releases with provenance attestations, JWT-protected
  admin endpoints and CLI, and an OpenAPI specification ([docs/mod-proxy.md](docs/mod-proxy.md)).
  `tg web` uses the public proxy unless given `--local-proxy`.
- Web app: install an older version in developer mode; the build's version in the footer; the
  final check in the overview.
- Alpha, beta and stable maturity; beta mods are shown by default.

- Console: a power-off action for the goggles, UP/DOWN wrap at the ends of a list, navigation
  hints as keycaps, button sounds, ON/OFF words and a Saved pill.
- `tg dev snap` shows what the panel shows, video included; `pnpm test` fails a file that leaves a
  process behind.

### Changed

- The settings app is a five-key console with a Home page and one Mods list with a page per mod.
- Boot: a boot counts as good at its first healthy UI; where SELinux stays enforcing, tg and the
  web app connect and refuse only what needs permissive; firmware 01.00.0900 and 01.00.1500 listed
  as untested.
- Install: idle versions are deleted at once, one install receipt, the data tree lives in
  `/data/tinkerglass`; a RAM try is refused when space is short; uninstall finishes a version left
  in use and removes `/data/local/tmp/tinkerglass*`.
- Sounds mod renamed from "Button sounds" and applies volume and Off to every buzzer sound.
- Mod release archives built with an older SDK of the same major are accepted.
- Core modules moved to `device/core`.
- Capitalization of mod names, the tinkerglass name and the footer harmonized; the Discord links
  point to the new invite; the development banner links the main site and notes the marketplace.
- `tg dev build` compiles in parallel and caches objects; local builds are versioned
  `<version>-dev-<commit>`.

### Fixed

- Mod releases: bounded archive inflation; imported protobuf schemas are hashed.
- Web: ADB handshake bounded and retried once; one reconnect at a time.
- `tgd`: index lines of only spaces are skipped; a boot with a failed SELinux switch stays stock;
  the data tree stays out of `/data/vendor`.
- core.display: per-pixel GUI alpha under a lease stays at 255; a badge or popup that goes or
  changes repaints its parent area.
- OSD fonts: a replaced upload is loaded again.
- Analog: "No video signal" goes when the picture's lines arrive.
- UI toolkit: rectangles are filled by rows.
- Small defects found by static analysis.

### SDK and core modules

#### SDK 1.1.0

- [tg_request.h](device/sdk/tg_request.h): launch requests, one file each.
- [tg_status.h](device/sdk/tg_status.h): a mod's status file.
- Manifest: the `home` and `page` blocks, and `kind` and `state` on a `menu` entry.
- Manifest: at most 32 settings, at most 6 of them `string` (limits `settings_fields`, `settings_strings`).
- Manifest: `page_label` on any `menu` entry that is not hidden (its row's label on the mod's page). It
  replaces `in_settings`, which was only for an app's row on the Settings page and is now ignored.
- [tg_popup.h](device/sdk/tg_popup.h): `tg_popup_write_card` publishes a card-sized image, straight
  or premultiplied (for core.display's overlay card).
- UI toolkit: console panes, icons and the mono font; a pane's `pinned` rows stay at its foot.
- Removed from the UI toolkit: `tg_ui_list`, `tg_ui_note` and `TG_ITEM_LINK` (now `TG_ITEM_SUBMENU`). A
  mod that used them builds again only after porting; mods already built keep working.

#### core.settings 1.3.0

- The console: Home with rows, cards and pills from `home`; Mods, in name order, one page per mod that starts with
  its `app`, `toggle` and `action` entries (`hidden` ones are not listed), then its status card (with
  `page`), its settings and, read-only, its `string` settings; Logs. The Apps and Settings categories are gone:
  nothing starts from the list itself.
- UP and DOWN wrap at the ends of a list; navigation hints are keycaps; the console plays button
  sounds; a goggles power-off action.

#### core.menu 1.1.0

- Launch requests through tg_request.h: several at once, none replacing another.
- The More menu lists only core entries.
- Requests from core.display's console key start the console as a tap does (`TG_LAUNCHED_BY=menu`).
- The More menu entries stay available during liveview (they no longer copy Wireless Streaming's
  enable rule).

#### core.display 1.1.0

- Status pills next to DJI's readouts, from `home.pills`, and the `status_icons` setting.
- The overlay card: a mod holds `run/display/overlay.lock` and publishes [tg_popup.h](device/sdk/tg_popup.h)
  frames in `run/display/overlay`; they show as an always-on picture that never takes a key (analog's
  reception HUD).
- The console key: LEFT on the home screen opens the console; LEFT anywhere else stays DJI's. The
  `console_key` setting turns it off.
- Popups slide in from the right edge.
- The `double_tap` setting: off, DJI's double tap no longer opens Real View (it still closes it).

#### core.link 1.1.1

- `Launch` writes its request through tg_request.h.

## 0.3.0 - 2026-12-06

- Version bump only; same content as 0.2.1. (The OSD fonts re-upload fix, the footer version and
  the development-site deploy merged after the tag and are in 0.4.0.)

## 0.2.1 - 2026-12-06

- Added the OSDFonts mod: replaces the flight OSD overlay's font atlases (typeface and symbols as
  separate settings, Betaflight and INAV character sets, applied live). Font licences ship with it.
- The goggles' own OSD text can be served from an `.ofa` atlas.
- Web app: community section on the landing page, the two-lens mark in the header and favicon.
- The plan never offers a downgrade as an update.
- Bundle budget raised to 3 MiB.
- SDK and core modules: unchanged (SDK 1.0.0).

## 0.2.0 - 2026-12-05

- Power: reboot or switch off the goggles from a host, over the control link (`tgd power`, web app
  developer card); refused when no session runs.
- `tgd`: the battery in the status; a host's stop, reboot or update is not a failed boot start.
- Control link: ts-proto generated code, requests fail promptly when the link is lost, paths with
  empty parts are refused (`//system`, `//vendor` are not writable).
- Web app: settings right after an install, this computer's log, loss of the connection noticed,
  automatic reload on update, steadier layout. `tg adb` prefers the goggles when several DJI
  devices are on the bus.
- Nix flake for the development environment; `tg dev test` detects a running podman engine.
- The site deploys to Cloudflare Workers on tinkerglass.org; the BACK bypass at boot is validated
  on hardware.
- SDK and core modules: unchanged (SDK 1.0.0). core.link serves the power request.

## 0.1.1 - 2026-11-28

- USB mode switch from an init service, part of install and start (`tg dev usb`); `tg-usbd` outlives
  sessions.
- Web app: redesigned mods overview, clearer connect errors.
- Menu icons with premultiplied alpha, transparent background; new PC Display icon; the tinkerglass
  background is the Contours picture with the logo; button sounds default to Wood at 50 %.
- The final check keeps running; only turning on start at power-on waits for it.
- Control link: the hello is bounded as a whole and its timeout says which step stalled.
- core.settings 1.2.0: the More menu entry is "tinkerglass settings"; our entries come first, DJI's
  Wireless Streaming last.

## 0.1.0 - 2026-11-28

First release: a mod platform for the DJI Goggles 3.

- Runtime: `tgd` launcher, supervisor and installer; the always-preloaded loader; `tg-usbd`.
- Tools: `./tg` CLI and the web app (WebUSB, DUML and ADB), with a control link for normal use.
- Mods: PC Display (stream a PC to the goggles over USB; GUI opacity and head tracking recentre),
  Background, Sounds, CrashTest, template.
- Boot: start at power-on (`tg boot on|off|never`), BACK bypass, final check.
- Popup frames and the GUI lease's opacity and keys in core.display.
- SDK 1.0.0 and core modules core.display 1.0.0, core.menu 1.0.0, core.hub 1.0.0.
- core.settings 1.1.0: one settings schema with one writer on the goggles, change notices from the
  loader.
- core.link 1.1.0: serves the control interfaces; settings, files, disk usage, reload and events
  over the control link.
