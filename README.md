<div align="center">

<a href="https://tinkerglass.org">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="tinkerglass" src="docs/images/logo-light.svg" width="400">
  </picture>
</a>

### Mods for the DJI Goggles 3, installed from the browser

[![Latest release](https://img.shields.io/github/v/release/tinkerglass-org/tinkerglass?color=0a7266&label=release)](https://github.com/tinkerglass-org/tinkerglass/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/tinkerglass-org/tinkerglass/ci.yml?branch=main&label=CI)](https://github.com/tinkerglass-org/tinkerglass/actions/workflows/ci.yml)
[![Firmware](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Ftinkerglass-org%2Ftinkerglass%2Fmain%2Fcontract%2Ffirmware.json&query=%24.latest&color=0b64a0&label=Goggles%203%20firmware)](contract/firmware.json)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-informational)](LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join%20us-5865F2?logo=discord&logoColor=white)](https://discord.gg/VDQUHDF6An)

**[Website](https://tinkerglass.org)** &nbsp;·&nbsp;
**[Open the app](https://tinkerglass.org/app/)** &nbsp;·&nbsp;
**[Discord](https://discord.gg/VDQUHDF6An)** &nbsp;·&nbsp;
**[Write a mod](docs/mods.md)**

</div>

---

tinkerglass installs, configures and runs mods on the DJI Goggles 3 over USB, and experimentally on
the DJI Goggles N3 (firmware `01.00.0900` only). Open the web
app in Chrome or Edge (desktop or Android), click **Install**, and the mods show up in the
goggles' own menu. There is nothing to download and no account, the stock system partitions
are never modified, and one click puts the goggles back the way they were.

> [!WARNING]
> **Experimental software.** tinkerglass is in early development and is not affiliated with, authorized, or endorsed by DJI. Validated on firmware `01.00.1600`; use at your own risk. See [docs/safety.md](docs/safety.md) for hardware validation status.

<p align="center">
  <img src="docs/images/settings-on-goggles.png" alt="The tinkerglass settings on the goggles, over the stock home screen with the Aurora background" width="720">
  <br>
  <sub><i>More → tinkerglass: mod settings rendered over the stock menu (captured with <code>tg dev snap</code>).</i></sub>
</p>

## Highlights

- **Non-destructive on-device runtime:** A 50 KB launcher/supervisor (`tgd`), preload loader, and isolated mod directories. `/system` is never written and stock files remain untouched. On any startup or health-check failure, tinkerglass rolls back to the previous version or falls back cleanly to the stock menu.
- **Zero-install web app:** Connect via WebUSB, install in one click, and manage mods from an overview. Advanced tools (terminal, remote screen, raw status) live behind Developer mode. Works offline as an installable PWA.
- **Scriptable CLI (`tg`):** Build, push RAM-only tries, stream unified logs, inspect status, and test pull requests from the terminal. Every command supports `--json`.

## Mods

Mods are small add-ons that extend the goggles with new features, such as screen streaming, custom sounds or analog video, and appear in the goggles' own menu.

- **[`tinkerglass-mod` topic](https://github.com/topics/tinkerglass-mod):** mods on GitHub. Tag your repository with it to be found.
- **[`mods/`](mods/):** mods whose sources live in this repository. See [Writing a mod](docs/mods.md).

In every build, select the mods you want before installing: only the selected mods are
installed, and the preselection may not include everything you need (analog video, for
example, is not preselected on the legacy install screen).

The marketplace instructions below apply only to web-app builds that include the marketplace.
The production web app may not include it yet.

Install trusted mods from the catalog in the web app: connect the goggles, select a mod, then
**Preview** and **Install**.

In the web app, to install a mod from a repository URL, turn on Developer mode and then
**Show and install untrusted mods** (this page session only); that setting is also needed for
untrusted mods and ZIP files. On freshly connected goggles the app opens the install screen,
which has no Developer settings, and **Cancel** is missing until something is installed.
Install (or try) a first selection, which always includes the core; then open **More** in the
Overview, turn on **Developer mode**, tick **Show and install untrusted mods**, and return
with **Mods** → **Add or remove mods**.

The setting does not add a local checkout. A checkout must be placed in `mods-external/` and
built by the local development server (`pnpm tg web`) with the Android NDK; it can only be tried
until restart. See [Local mod checkouts](docs/dev.md#local-mod-checkouts).

A mod is trusted when a verified attestation shows it was built in the `tinkerglass-org`
organization or attested by a maintainer. Trust does not guarantee that a mod is safe.

Always installed: the core (*More* menu integration, console, UI-hide lease, health
monitoring).

## Quick start

1. Power on the goggles (firmware `01.00.1600`) and connect them over USB.
2. Open the [web app](https://tinkerglass.org/app/) (or run `tg web` locally, see below).
3. Click **Connect**, select the mods you want (see [Mods](#mods): the preselection does not install everything), then **Install** (or **Try** for a RAM-only session). In web-app builds that include the marketplace, **Preview** the selection first. The web app uses a configured mod proxy.

The `tg` CLI is on [npmjs.com](https://www.npmjs.com/package/tinkerglass). Each version carries its own device bundle and web app,
so it needs only [Node.js](https://nodejs.org) 24 or newer (it comes with npm) and `adb` to talk to the goggles:

```sh
npm i -g tinkerglass            # Puts `tg` on PATH (or without installing: npx tinkerglass <command>)

tg doctor                       # Checks this computer's tools and the goggles
tg adb                          # Turns on ADB over USB (the goggles on, plugged in)
tg install                      # Installs this version with its default mods
tg web                          # This version's web app at http://localhost:5199/app/

npm i -g tinkerglass@latest     # Update
```

On Windows, the goggles' *BULK Interface (Interface 4)* needs the WinUSB driver once ([Zadig](https://zadig.akeo.ie)).
iPhone and iPad can't connect: iOS has no WebUSB support.

## Community and support

- **[Discord](https://discord.gg/VDQUHDF6An):** questions, ideas for mods, and showing what you built.
- **[Issues](https://github.com/tinkerglass-org/tinkerglass/issues):** bugs and feature requests. `tg logs` output and your firmware version help a lot.
- **[Discussions](https://github.com/tinkerglass-org/tinkerglass/discussions):** longer-form questions and proposals.

The code is hosted on [github.com/tinkerglass-org](https://github.com/tinkerglass-org), with a mirror at [codeberg.org/tinkerglass](https://codeberg.org/tinkerglass).

## Development

```sh
pnpm install            # Requires Node.js >= 24
pnpm tg doctor          # Check local tools (adb, Android NDK, gh)
pnpm tg web             # Build platform and start the dev app at http://localhost:5173/app/
pnpm tg dev push        # Build and push the working tree to RAM on the goggles
pnpm tg logs -f         # Follow unified device, bridge, and kernel logs
pnpm tg dev test        # Run host test suite (tgd safety, install flow, planner, DUML)
```

Development stays on a checkout with [pnpm](https://pnpm.io): `pnpm tg <command>` runs this tree's copy of `tg`; the docs write `tg`.
The installed `tg` talks to the goggles (`tg status`, `install`, `config`, `logs`, …; `--pr=<n>` needs the [GitHub CLI](https://cli.github.com)).
What builds from source (`tg dev build|pack|panel|proto|schema|test`, `tg web --build|--bundle|--base|--local-proxy`,
`tg dev push` or `tg install` with named mods) needs a checkout; a bare `tg dev push` tries the bundle it carries in RAM.

Documentation: [Development & releases](docs/dev.md) · [Writing a mod](docs/mods.md) · [Architecture](docs/architecture.md) · [Safety & hardware status](docs/safety.md) · [Agent instructions](AGENTS.md)

Pull requests are welcome. Every PR is built by CI, and `tg dev push --pr=<n>` tries its
bundle on your goggles without installing anything.

<details>
<summary><b>Repository layout</b></summary>

```text
contract/        Single source of truth for device paths, labels, limits, and firmware matrix
device/sdk/      Mod SDK (tg.h) and shared hardware hub interface (tg_hub.h)
device/runtime/  tgd (launcher, supervisor, installer), preload loader, init .rc
device/core/     core.display, core.menu, core.settings, core.hub
host/core/       Shared TypeScript core used by both the web app and CLI
host/cli/        tg CLI
host/web/        SvelteKit static web app
```

</details>

## License

AGPL-3.0-or-later. Based on [toolya](https://toolya.dev) and [natartos](https://github.com/grom-labs/natartos) by grom-labs; see [NOTICE](NOTICE). Not affiliated with, authorized, or endorsed by DJI.
