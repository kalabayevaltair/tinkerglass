# Development

## Setup

| Tool | Why |
|---|---|
| Node ≥ 24 and pnpm | host code, web app, `tg` (`pnpm install` once) |
| Android NDK r25+ | only to compile the code that runs on the goggles (`ANDROID_NDK_HOME`, or the newest `~/Android/Sdk/ndk/*`; Windows: `%LOCALAPPDATA%\Android\Sdk\ndk\<version>`, where the zip from developer.android.com can simply be unpacked). Without it, `tg web`, `tg dev push --pr=<n>` and the commands that read the goggles (`tg status`, `config`, `network`, `logs`, `doctor`) use the bundle CI built (for the reads and `tg web`: of this commit, so it must be pushed with CI done; downloaded once per commit into `out/cache/ci`), or `--bundle=<zip>` |
| adb (platform-tools) | talking to the goggles from the CLI |
| gh | `--pr=<n>`; `tg web` and the reads without an NDK |
| a C compiler on Linux, or Docker/Podman | the host tests of the C code (`tgd`, hub, link, core modules, bridge): `tg dev test` runs them natively on Linux with a C compiler, elsewhere in a container (`host/dev/Dockerfile`); without either they are reported as skipped |

`tg` is the CLI, in two forms. In a checkout, `pnpm tg <command>` runs this tree's copy (`bin/tg.js`, which runs the TypeScript with `tsx`).
Everywhere else `npm i -g tinkerglass` installs the published package (or `npx tinkerglass <command>` runs it once); it needs only
Node ≥ 24, and `adb` for the goggles. The docs write `tg` for both, and `pnpm tg` where an example only works in a checkout.
Update an installed copy with `npm i -g tinkerglass@latest`.
(Newer npm versions list `usb`'s install script as not allowed; that is harmless: `usb` ships prebuilt binaries for the common platforms.)

The package is the CLI compiled to one file (`dist/tg.js`) with the site of its version beside it (`site/`, which embeds the device
bundle of that version): `tg install` installs the bundle it carries, `tg web` serves the site on `localhost:5199` (`--port=<n>`),
so a `tg` never needs to download a matching bundle. It has no sources, devDependencies or git history, so `tg web --build|--bundle|--base|--local-proxy`,
`tg dev build|pack|panel|proto|proto-mod|schema|test` and `tg dev push` or `tg install` with named mods or repository URLs refuse
and ask for a checkout. A bare `tg dev push` tries the bundle it carries in RAM; `--bundle=<zip>`, `--pr=<n>` and `--undo` work too. `--pr=<n>` (install, push, web) downloads a CI build with `gh`, of
`tinkerglass-org/tinkerglass` unless `--repo=owner/name` says otherwise.

`tg doctor` says what is missing (and checks the goggles when connected). Without the NDK you can still work on the web app: `tg web`
downloads the bundle CI built for the current commit.

### Nix

`nix develop` provides Node, pnpm, adb, gh, Git, the protobuf generators, and (on
x86_64 Linux and macOS) Android NDK r27. The flake accepts Google's Android SDK license
and enables unfree packages for the NDK. Run `pnpm install` in the shell before using
`tg`. On aarch64 Linux the shell does not supply an NDK: install one separately if
available, or use the CI bundle. The complete native C tests still require Linux;
on macOS, `tg dev test` needs a separately installed Docker or Podman runtime.

On x86_64 Linux and macOS, `nix build` (or `nix build .#bundle`) builds the release
device ZIP; `nix build .#site` builds the static site with that ZIP embedded. The site
uses the default root base path, like `tg web --build`. The CLI runs from the
checkout in the dev shell, since its development commands write into the working tree.

Linux, USB access for the browser and adb (`/etc/udev/rules.d/51-dji-goggles.rules`, then
`sudo udevadm control --reload` and replug):

```
SUBSYSTEM=="usb", ATTR{idVendor}=="2ca3", MODE="0660", TAG+="uaccess"
```

Windows: `tg` (`npm i -g tinkerglass`, or `pnpm tg …` in a
checkout) works the same; build, the device commands and `tg web` work. `pnpm test` runs here too, but skips (and says so) every test that
compiles C for the host: those need a C compiler, most of them also Linux. `tg dev test` runs
them in the container (Docker Desktop or Podman); nothing else (no WSL setup, no local gcc) is needed.

The browser and `tg adb` (through the `usb` package, which is libusb) can only open the DUML
interface (interface 4) when Windows has bound it to **WinUSB**. DJI Assistant installs
libusb-win32 (`libusb0`) for interfaces 3–7 instead; libusb cannot open that, and the goggles then
look absent. `tg doctor` shows the driver (`usb driver`), `tg adb` names it. To switch: open
[Zadig](https://zadig.akeo.ie), Options → List All Devices, pick **BULK Interface (Interface 4)**
(USB ID `2CA3 0020 04`; all five DJI bulk interfaces have that name, only the number differs),
choose WinUSB, Replace Driver, replug. Only that interface changes; to undo, Device Manager → the
interface → Driver → Roll Back (or uninstall it and replug). DJI Assistant may want its own
driver back on that interface.

After the ADB enable the goggles come back as `acm,adb`, and Windows 10/11 binds the ADB
interface (`ff/42/01`) to its own `winusb.inf` by class: no second driver step. WinUSB lets one
program at a time open an interface: the browser cannot use ADB while an `adb` server holds it
(`adb kill-server`), and the other way round.

## Commands

`tg --help` shows the top-level commands and the `dev` and `mod` groups (`tg dev --help`,
`tg mod --help` list theirs). `tg <command> --help` shows a command's arguments and options, for example `tg dev proto --help`
or `tg mod proxy --help`.

Commands for developing tinkerglass itself (build this tree, try it in RAM, drive the goggles,
test) are grouped under `tg dev` (`tg dev build`, `tg dev push`, …).

### Invocation and output

- Use `tg <command> [arguments] [options]`: options go after the command, not before it
  (`tg status --serial=S`, not `tg --serial=S status`). Value options take `--name=value` or
  `--name value`; switches take no value, e.g. `--experimental`. `--json` is accepted before or after the command (for `tg dev shell`, before the remote command).
  An unknown option or a missing value is an error (exit `1`), an unknown command exit `2`.
  `--serial` defaults to `$ANDROID_SERIAL`.
- Use `--` before positional arguments that begin with `-`, such as
  `tg dev shell -- echo --help` (`tg dev shell ls -la` needs none: the shell's command starts at its first argument).
- Every command accepts `--json` for machine-readable results. Most commands write one JSON
  object; `logs -f` writes one object per new log line. `screencast --stdout` reserves stdout
  for the video stream and writes diagnostics to stderr.
- Exit code `0` means success; nonzero means command or runtime failure. Unknown commands return
  `2`.

| Command | Does |
|---|---|
| `tg dev build [--only=a,b] [--experimental] [--no-cache] [--platform=<id>]` | compile everything, write `out/tinkerglass-<version>.zip` (regenerates `device/sdk/tg_contract.h` from `contract/` and each mod's `gen/tg_<id>_contract.h` from its `contract.json` first). Sources compile in parallel; each object is kept in `out/cache/obj` and reused while the toolchain and every file the compiler read for it are unchanged (a new header that shadows one already used is not noticed). Tracked alpha mods require `--experimental` or `--only`; local checkouts are included regardless of maturity. `--no-cache` compiles everything without it (release and attested builds). `--platform=<id>` builds for another DJI platform (`TG_PLATFORM`): generated contracts carry `TG_PLATFORM` and that platform's SELinux addresses, and per-platform mod contract values take that platform's |
| `tg dev build --core-only` | build a platform-only bundle for marketplace composition, excluding local mods |
| `tg web [--bundle=zip[,zip]\|--platform=<id,...>] [--build] [--base=/x] [--experimental]` | start the app with the working tree's bundle (or build the static site); alpha mods require Developer mode in the app to see them; local checkouts are included when building with the NDK |
| `tg web --local-proxy [--proxy-port=8787] [--proxy-dir=<dir>] [--proxy-config=<file>]` | the dev server also runs a local [mod proxy](mod-proxy.md) and points the app at it; without it the app gets the public proxy from `contract/mod-proxy.json`, or `VITE_TG_MOD_PROXY` from the environment. Running vite directly: `TG_MOD_PROXY_LOCAL=1` with `TG_MOD_PROXY_PORT`, `TG_MOD_PROXY_DIR`, `TG_MOD_PROXY_CONFIG` |
| `tg dev check [mod ...] [--dir=<checkout>] [--release=<zip>] [--target=n3\|g3] [--strict] [--list-rules]` | static compatibility check for mods (default N3): manifest platform/SDK ranges, N3 source hazards and built ELF architecture/dependencies/exports/SDK; no goggles, adb or NDK needed; exit 1 on errors (`--strict` also on warnings), `--json` for CI |
| `tg dev proto-mod --dir=<checkout>` | regenerate nanopb code declared by a standalone mod's `build.protos` |
| `tg web --pr=<n>` | serve the site CI built for pull request n on `localhost:2xxxx` (its own origin); the PR site uses a core-only bundle |
| `tg adb [--scan]` | enable ADB over USB (only the firmware's known command; `--scan` also tries unknown ones), then connects (permissive, as every connection) |
| `tg status` / `tg doctor` | what is installed and running / read-only checks of this machine's tools and the goggles. `status`, `config`, `network`, `logs` (not `-f`) and `doctor`'s goggles part read through the control protocol over ADB: this tree's server, or `--bundle=<zip>` / `--pr=<n>`. With an NDK it is built and kept in `out/cache/server` with a hash of `device/`, `contract/`, the build version and the NDK, so an unchanged tree builds nothing; without one it is the CI bundle's of this commit |
| `tg mod installed` | read installed mod release identities; identify legacy mods |
| `tg mod list [--sort=downloads\|stars] [--mod-proxy=<url>] [--allow-untrusted] [--trust=provenance\|org\|maintainer]` | list trusted marketplace mods: built in `tinkerglass-org` or trusted by maintainers. `--allow-untrusted` lists all, `--trust` keeps those with that verified attestation |
| `tg mod plan --bundle=<core-only zip> [URL-or-ZIP... \| --updates] [--remove=<id,...>] [--temporary] [--mod-proxy=<url>] [--allow-untrusted]` | preview a complete marketplace selection without changing goggles; releases must be trusted unless `--allow-untrusted` (also for `mod apply`, `mod fetch`, `dev push`) |
| `tg mod apply` | `mod plan` arguments: shows the plan and asks `[y/N]` before installing; `--yes` skips the question, `--confirm=<digest>` (from `mod plan`) installs only that exact plan, for scripts |
| `tg mod attest <repository URL> [--id=<id> --tag=<tag> --sha256=<digest>] [--out=<bundle.json>] [--no-upload] [--url=<proxy>]` | sign a release with your own identity: opens the browser to sign in through Sigstore (GitHub, Google or Microsoft; `--oidc-provider=` picks one), then uploads the attestation bundle to the mod proxy (default the public one, no token needed) and/or writes it (`--out`; `--no-upload`: only that). `--identity-token=<jwt>` or `SIGSTORE_ID_TOKEN` skips the sign-in; `--no-browser` only prints the sign-in URL |
| `tg mod review <release URL \| repository URL --tag=<tag>> [--markdown=<file>] [--extract=<new or empty dir>]` | check a release against what the marketplace requires as GitHub shows it, with the proxy's own code and without running anything from it (the proxy itself, which pins a tag's archives, is not asked): the repository has the `tinkerglass-mod` topic; a stable release exists; it has `tinkerglass-mod.zip` or `tinkerglass-mod-<variant>.zip` archives (at most 32, uploaded); none exceeds 32 MiB; each is a valid mod release for the tag; each has a build provenance attestation from the repository's own workflow at that tag. A build by a workflow other than the shared `mod-release.yml` is a warning. Exit 1 if a check fails. `--extract` writes the verified archive contents (`release.json`, `files/`, `panel/`, `images/`) for reading, into a new or empty directory only; the result table lists each archive's own commit and run; `--markdown` writes the result table. Used by the mod review in `tinkerglass-mods` |
| `tg dev panel --dir=<mod checkout>` | build a standalone web panel into `out/panels/<id>` |
| `tg dev push [mod or repository URL ...] [--experimental] [--mod-proxy=<url>] [--preview\|--confirm=<hash>] [--pr=<n>] [--verbose]` | install the working tree (or a PR's CI bundle) to RAM (a reboot undoes it), wait for health. A running session switches to the new version in place (no stock UI, no settle wait) unless tgd itself changed. Progress lines carry the seconds since the command started; `--verbose` lists every built file |
| `tg dev push --undo` | end the temporary install now, as a restart would: stock UI back, the version on `/vendor` current again |
| `tg install [--mods=a,b] [--boot-start] [--pr=<n>]` | real install on `/vendor` |
| `tg start [--full]` / `tg stop` | session control (exactly as at boot); `start` reloads a running session's UI (`--full`: stop and start anew) |
| `tg dev open <entry\|mod> [--args="..."] [--snap=ui.png]` | start a mod's app as a tap in the goggles' menu does (core.menu's launch request: the UI's SELinux domain, so e.g. PC Display gets the hub) |
| `tg reboot` | reboot the goggles: the running session stops its hub, link and apps and sets `sys.powerctl reboot` (refused to the ADB shell). The mods come back as they were, without a RAM try. The web app asks the same session over the control link (`power`) |
| `tg shutdown` | switch the goggles off as the power button does: the running session stops its hub, link and apps and asks DJI's SysMode for level 6, which tells the power MCU. Never a kernel power-off (`sys.powerctl shutdown`): the MCU then ignores the button until a 30 s press |
| `tg boot on\|off\|never` | start at power-on: `on` plants the `/cache` trigger (also re-arms after boot start paused itself, see safety.md), `off` removes it (sessions only when started), `never` is the kill switch: no session at all, at power-on or by hand (a running one stops), until `on` or `off` |
| `tg dev usb [on\|off\|switch]` | the tinkerglass USB mode: `on`/`off` is the setting for boot start; `switch` enters the mode now without a boot start (until the goggles restart; ADB drops for a few seconds and comes back; a session started from the shell is started again). `tg install`, `tg start` and `tg boot on` do it too (`tg dev usb off` turns the mode off) |
| `tg rollback` | swap back to the previous version and remove the version rolled back from; running mods are not stopped; `tg start` runs the restored version |
| `tg logs [-f] [--mod=<id>] [--since=90s\|5m\|session\|<date>] [--grep=<regex>] [--all] [--bridge] [--report=file.json]` | the goggles' log; `--all`: one timeline in wall time with the PC Display bridge (`B`) and kernel (`K`, periodic chatter left out) logs; `--since=session`: from the running session's start; `--report`: every log, whole, as JSON (what the app's "Download report" saves) |
| `tg config <mod> [k=v...]` | show or change settings, checked against the installed version's schema |
| `tg dev snap [file.png] [--scale=2] [--ui]` / `tg dev shell [cmd]` | screenshot of what the panel shows (FPV video, front cameras, UI), the display controller's planes (video, both UI layers) read from `/dev/mem` and blended on the PC from its register state (`/proc/display/regcfg`: addresses, strides, crop, alpha, colour matrix). The output names display effects the blend cannot draw (dimming, peaking, zebra, …); read-only, no session needed, at the panel's mode (1920x1080 or 1280x720); a moving video may tear. `--ui`: the UI canvas alone through core.display (needs a session; refused when the UI has drawn nothing since it started, never a stale picture) / root shell, stdout and stderr together, the exit code shown |
| `tg dev key DOWN DOWN OK [--snap=ui.png] [--ui]` | press buttons (BACK, OK, UP, DOWN, LEFT, RIGHT), optionally screenshot afterwards (the panel; `--ui`: the UI canvas alone) |
| `tg ui <command>` | drive the console by meaning, each step checked against the state the goggles report: `state`, `open`, `go Mods/Background`, `set Volume 35`, `expect …`, `run script.txt` (below, "Driving the UI") |
| `tg uninstall [--purge]` | remove everything (settings kept unless `--purge`), also the temp folder `/data/tinkerglass/tmp` and `/data/local/tmp/tinkerglass-*`; an old version still in use stays on `/vendor`, never started again, until the next install; to delete it now, restart the goggles and run it again |

### Local mod checkouts

Place a checkout with a schema 3 `mod.json` under `mods-external/`, either as the `mods-external/`
directory itself or in an immediate child directory. A checkout's own `mod.json`
takes precedence; nested directories are ignored. `tg dev build` and `tg dev push`
include local mods automatically; `tg install` remains platform-only. Use
`--core-only` to build a platform-only bundle.
CI, release and Nix bundles are platform-only so marketplace plans can compose
them with selected mods.
Builds include external checkouts regardless of maturity; install previews still warn about
alpha and beta mods.

```sh
git clone https://github.com/example/tinkerglass-mod-sounds ./mods-external/sounds
pnpm tg dev build
pnpm tg dev push sounds
pnpm tg web
```

The web development server watches mod checkouts under `mods-external/`, rebuilds and
restarts after changes, and retains the last successful bundle on a build
failure. The Mods page lists these local checkouts alongside remote mods. The
browser reloads; deploying to the goggles is always manual. Building local mods
needs the Android NDK; without it `tg web` skips them and serves this commit's CI
bundle. Local mods carry indexed metadata so later temporary
plans can retain them, including mods without panels. Local web panels are built
into the bundle and installed with the mod; older installs without panel metadata
need a reinstall. The app
opens panels automatically instead of generic settings and data uploads, reading
both local and remote panels from the goggles. Web edits in a local checkout rebuild
its panel and reload it in a sandboxed iframe without restarting the app or reinstalling. Reloading resets panel state and closes its device session.
The installed manifest still scopes the panel's `PanelClient` API. The install bundle
rebuilds separately; local previews wait for a successful rebuild. Manifest and native
edits still require rebuilding and deploying. Live reload never replaces repository-sourced panels.
`tg web --build` builds a core-only static site; its mod catalog comes from the
proxy. A supplied `--bundle` must also be core-only for a static build. `--bundle`
and `--pr` use their supplied bundle/site instead of local sources, so they have no
local mods and no live panels.

Remote mod details use `/mod/<host>/<owner>/<repo>/<tag>`. Static hosts must rewrite those
paths to `fallback.html` without redirecting the browser. The build supplies Cloudflare
Workers `_redirects` rules; other hosts need equivalent rewrites, including the configured
`--base` path. Local checkout details use `/mod/local/<directory>`, or `/mod/local` when
`mods/` itself is a checkout; those paths also need the rewrite. `tg web --pr` handles these
paths itself.

With installed mods, `tg dev push --preview` previews a temporary install.
Repeat the command with `--confirm=<hash>` instead of `--preview`; changed
files or device state invalidate the confirmation. The local web server offers
the same preview and confirmation in the app. A local mod replaces only its
matching ID for the temporary install. The web app retrieves other repository releases by
exact tag through the configured proxy. `tg mod fetch` uses the mod proxy's local cache and
registry by default; `--proxy-dir` and `--proxy-config` match `tg mod proxy`. If the cache is
already in use, use `--mod-proxy=<url>` to fetch through its running proxy. Other CLI mod
operations use direct GitHub downloads by default. The bundled proxy supports github.com only.
Select additional repository releases in the web app, or add their URLs to
`tg dev push`. A repository selection always requires a preview, even on a
fresh device. The preview fetches the latest release; repeating the command
with its confirmation fetches and checks the current release again. Selecting
both a local directory and a repository with the same mod ID is an error.
For example:

```sh
pnpm tg dev push sounds https://github.com/example/tinkerglass-mod-other \
  --mod-proxy=http://localhost:8787 --preview
# Repeat with --confirm=<hash> instead of --preview.
```

Installed ZIP mods are read from the goggles. Missing releases and unselected
legacy mods block the try. Configuration and data stay on the goggles. Restart or
`tg dev push --undo` restores the persistent install.

Extracted mods run their own tests; `pnpm test` and `tg dev test` here test
the platform only. See each checkout's README for its test command and
platform requirements. PC Display's bridge and hub integration tests require Linux.

## Testing a branch or a PR

- Your own checkout: `tg web` (one command), then Connect and "Just try it" in the browser,
  or `tg dev push` from the CLI. Without goggles, `/app/?demo=<screen>` on the dev server shows
  each screen with made-up state (`install`, `upload`, `writing`, `settle`, `health`, `final`, `overview`,
  `boot-on`, `boot-paused`, `crash`, `update`, `error`, `fwdialog`, `connecting`,
  `needclick`, `disconnected`, `cast`, `network`, `network-join`). The last three show Screen Cast
  playing a recorded liveview and the Network panel (a default hotspot, or join for `network-join`).
  Run `tg web --experimental` and put a `tg screencast --out` recording at
  `host/web/static/demo-liveview.h264`. Append `-untested` for the firmware warning, `#logs`/`#more`
  for a tab.
- Someone's PR, no checkout: `tg web --pr=<n>` serves the site CI built for it (Connect, then
  "Try"), or `tg dev push --pr=<n>` installs its bundle from the CLI. Both install into RAM; restarting
  the goggles brings back the previous state. Each PR gets its own localhost port, so it never
  shares the browser's USB permission or stored ADB key with your own dev server.

## CI, releases

The two executable/mmap lease tests need an executable, non-overlay filesystem at `$TMPDIR`
(normally `/tmp`) or `/dev/shm`. Native tests skip just those two with a reason when neither
qualifies; `tg dev test --container` provides an executable tmpfs.

- [ci.yml](../.github/workflows/ci.yml): checks, tests, device build, static site; artifacts
  `bundle` and `site`. It runs once per push to a pull request and on main; a branch without a PR
  runs by hand (`gh workflow run ci.yml --ref <branch>`). PR builds are versioned
  `<version>-pr-<n>-<commit>` (`TG_VERSION_SUFFIX`), main and local builds (`tg dev build`,
  `tg web`) `<version>-dev-<commit>`, so they differ from releases and other builds: the app
  offers the release over them, never them over the release. Only release.yml and site.yml set
  `TG_VERSION_SUFFIX=none` for the plain version, and both fail unless the built bundle's version
  is the release's.
  Runs on the main ref attest the bundle ZIP before uploading it; other runs remain
  unattested. Verify an extracted ZIP with `gh attestation verify <zip> -R
  tinkerglass-org/tinkerglass --signer-workflow tinkerglass-org/tinkerglass/.github/workflows/ci.yml`.
- Release: bump `version` in `package.json`, tag `v<version>`, push the tag →
  [release.yml](../.github/workflows/release.yml). Every release file gets a build-provenance attestation: `gh attestation verify tinkerglass-<v>.zip -R
  tinkerglass-org/tinkerglass` shows the commit and workflow run that built it (no signing keys involved).
  The one zip is the device bundle (`tg install --bundle=<zip>`) plus the built web app, a dependency-free local
  server and a README (`node serve.mjs`, then open `http://localhost:5199/app/`): [host/release](../host/release).
- npm: the same workflow publishes the package `tinkerglass` ([host/release/pack-npm.mjs](../host/release/pack-npm.mjs)): the CLI compiled with
  esbuild to `dist/tg.js` (`usb` stays an optional dependency, and `TG_PACKAGED` makes it the package's CLI), the site of that
  release in `site/`, and the licence files. The package version is the version of the bundle embedded in the site, which must be
  `package.json`'s (a `-dev-`/`-pr-` suffix in CI, where ci.yml packs and installs it as a check but does not publish).
  `npm publish --provenance` runs by trusted publishing (OIDC, no token): the package's *Trusted publisher* on npmjs.com
  (Settings of `tinkerglass`) must name the repository `tinkerglass-org/tinkerglass` and the workflow file `release.yml`. Configuring a
  trusted publisher needs the package to exist on npmjs.com, so the first version is published by hand once (with your own login). A prerelease
  version goes out under the tag `next`. Verify an install with `npm audit signatures`.
- Provenance uses GitHub OIDC and Sigstore to bind the exact ZIP's SHA-256 to its source
  commit and Actions run. Attestations are stored in GitHub's attestation API; no signing
  secrets are needed. Attestation failure blocks release publication. Public repositories
  support attestations; private/internal repositories require GitHub Enterprise Cloud.
  Add `--source-digest <commit-sha>` to verification to require a specific source commit,
  or `--format json` to inspect the signed provenance, including the run URL.
- Production site: [site.yml](../.github/workflows/site.yml) deploys on every release tag to
  Cloudflare Workers (static assets only, [host/web/wrangler.jsonc](../host/web/wrangler.jsonc)): worker
  `tinkerglass` at `https://tinkerglass.org/`. It needs the secrets `CLOUDFLARE_API_TOKEN` and
  `CLOUDFLARE_ACCOUNT_ID` and skips with a notice without them.
- Development site: [dev-site.yml](../.github/workflows/dev-site.yml) deploys the latest successful
  main push's CI site to `https://dev.tinkerglass.org/`, with a warning and "Try" first.
  The separate worker `tinkerglass-dev` and custom domain are configured in Cloudflare;
  [wrangler.dev.jsonc](../host/web/wrangler.dev.jsonc) records the domain. The workflow reuses
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from production, skips stale builds when
  main has moved on, and leaves the previous deployment in place if CI fails.
- PR previews: `tg web --pr=<n>` always works (local, CI's `site` artifact). Hosted previews
  on Cloudflare Workers: [preview.yml](../.github/workflows/preview.yml) deploys every
  successful PR build with `wrangler preview` to the worker `tinkerglass-previews`, at
  `https://pr-<n>.pr-previews.tinkerglass.org/app/` (one origin per PR), and keeps one comment
  on the PR up to date. It needs the same two secrets (setup steps in the workflow header), and
  nothing else depends on it. It only uploads the static site CI built, also for forks, and
  never runs PR code with the secrets. CI
  artifacts are kept 14 days.

## The web app offline and as an installed app

Once the site was opened online, it works without internet: all pages, the app's code, the
icons and the mod bundle are in the browser, so connecting and installing to the goggles need no
connection for the platform bundle. Marketplace downloads require the mod proxy;
installed panels load directly from the goggles.
Chrome and Edge offer to install it as an app (desktop: the install icon in the
address bar; Android: menu → "Install app"); it opens on the app page. WebUSB, and so the app,
works only in Chromium-based browsers: Chrome, Edge, Opera, Brave on a computer, Chrome on
Android. No browser on iPhone or iPad can connect; the start screen says so.

How (details in [architecture.md](architecture.md#web-app-offline-one-version-at-a-time)): a
service worker ([offline.ts](../host/web/src/lib/offline.ts)) keeps one cache per build and
serves everything of that build from it, so the page and the bundle are always from the same
deploy. Every build is a new version (also a rebuild of the same commit: the bundle records
when it was built).

Updates: after a deploy, the next visit still runs the cached version and fetches the new one
in the background (open pages check every 30 minutes too). If it is complete within 10 seconds of
the page opening and nothing is connected or running, the page switches and reloads by itself.
Otherwise a notice says "A new version of tinkerglass is ready" with **Reload**. Then nothing
switches by itself: Reload is
disabled while an operation runs (install, start, upload, …) and waits while another tab of
the site is busy; "Later" hides the notice. Closing every tab of the site also switches, at the
next visit. Reloading drops the USB connection; Connect again afterwards (the permission is
kept). If a page ever meets a bundle of another deploy (e.g. while a deploy is still
propagating), it refuses to install it and asks for a reload.

Where the service worker runs:

| Site | Service worker |
|---|---|
| `tg web` (vite dev) | none; it also removes one left on `localhost:5173` from a static build |
| `tg web --build`, the production site, releases | yes |
| Development site (`dev.tinkerglass.org`) | yes, isolated from production and PR previews. Its installed app is named "tinkerglass development (unstable)" and uses the warning colour |
| PR previews (Cloudflare) and `tg web --pr=<n>` | yes, as in production. Each has an origin of its own (`pr-<n>.pr-previews.tinkerglass.org`, `localhost:2xxxx`), so its caches, its installed app, the USB permission and the ADB key never mix with production's. An installed preview is named "tinkerglass preview #n (unchecked code)", with an icon in the warning colour. Running `tg web --pr=<n>` again after a new push shows the update notice like production |

The manifest and the icons are generated at build time
([pwa.ts](../host/web/src/lib/pwa.ts), prerendered endpoints): its URLs are relative, so they
follow `--base`; the PNGs are drawn from the tinkerglass mark with the PNG encoder in host core
(no image files to keep in sync, no image tool).

Trying it locally (Chrome):

```sh
pnpm tg web --build
python3 -m http.server -d host/web/build 4173     # any static server on localhost
```

1. Open `http://localhost:4173/app/`. DevTools → Application: "Service workers" shows it
   activated, "Cache storage" one cache `tinkerglass / <version>`, "Manifest" no errors.
2. Offline: stop the server (or DevTools → Network → Offline), reload; `/`, `/mods/`, `/about/`
   and `/app/` still load.
3. Update: start the server again, run `tg web --build` again, reload the page: the notice
   appears; Reload switches, and Cache storage holds only the new cache.
4. Base path: `tg web --build --base=/tinkerglass`, then serve a folder that contains the build
   as `tinkerglass/` and open `/tinkerglass/app/`.
5. Start over: DevTools → Application → Storage → "Clear site data".

Tests: `pnpm test` runs the worker's logic against a fake scope
([offline.test.ts](../host/web/test/offline.test.ts)) and the manifest and icons; when
`host/web/build` exists it also checks the built site ([site.test.ts](../host/web/test/site.test.ts):
the worker precaches every file of the build, accepts only its own bundle, the manifest's
icons exist). CI runs the site test after building the site (`TG_SITE_TEST=1`). Still to do on
real devices: install on Android, offline install to the goggles, the update notice after a
real deploy.

## UI work with screenshots (people and agents)

### Sessions run as at boot

The CLI and the web app share this code (`host/core`, `startSession` and `install`). Every
session the host starts (`push`, `install`, `start`, `config`, the app) runs `tgd`, the modded UI, its
mods and the apps in the stock UI's SELinux domain (`dji_services`), the domain they get at boot:
core.link starts `tgd start` in that domain for the `start` request.

Every change is a control request that core.link answers by running `tgd <command>`
([architecture.md](architecture.md), "Changes: requests that run tgd"). The same commands work by
hand from `tg dev shell`, for debugging: `tgd help` lists them, each prints one line and exits
0 (done), 1 (failed), 2 (usage) or 3 (partly done); `tgd status` prints `name: value` lines.
`--verbose` on `tg install`, `uninstall` and the other changes shows tgd's log lines as they come.

On the Goggles 3 SELinux is permissive whenever tinkerglass runs ([safety.md](safety.md), I8; the
Goggles N3 stay enforcing, [architecture.md](architecture.md), "Two layouts, two backends"): a tinkerglass boot
is, and the host's own server (`tinkerglass_link --socket`) switches goggles that booted stock
(BACK bypass, boot start off) once, when it starts; only a reboot switches back. Everything after
that assumes permissive (the session's domain, which `su` may not enter under enforcing;
commits; `/cache` writes; the kernel log; the tree; the server's socket). Where no known
`selinux_state` address matches, the goggles stay enforcing, the server exits with `enforcing`
and the host refuses with why, once (`StaysEnforcing`: firmware without a known address; update
the goggles to the tested firmware, or wait for a tinkerglass that knows it). Only
the boot path itself (trigger, init, charger boots, timing) still needs a power-cycle.

### Driving the UI

Our console (and any app on `tg_ui`) says what it shows while a host asks: `tg ui` writes a token
to `run/ui.state.req` (contract `files.ui_state_req`) and touches it on every call, `tg_ui` then
rewrites `run/ui.state` (`files.ui_state`) whenever the screen changes, and `tg ui` reads that
instead of a screenshot. At the end of each command `tg ui` removes both. Without a request
younger than `limits.ui_state_req_s` (a host that crashed) nothing is written (safety.md I7).
With a session running (`tg dev push`):

```sh
tg ui open                              # the console, as a menu tap opens it
tg ui go "Mods/Button sounds"           # the Mods tab, then OK on that row
tg ui set Volume 30                     # toggles, choices, sliders, lists; checked afterwards
tg ui expect 'path="Mods/Button sounds" row:Volume=30'
tg ui back                              # leaves the page (applying staged edits, as Back does)
tg ui state [--json]                    # what is shown: path, rows and values, the selection
tg ui close
tg ui run steps.txt                     # one of these commands per line (# comments); stops at
                                          # the first failure and prints each step with its time
```

- **Every key is acknowledged.** The state carries `keys`, the number of keys the app took; it
  is written when the app next waits for a key or draws, so a key that changes nothing on screen
  is acknowledged too. `tg ui` presses a key, waits on the goggles (20 ms polls in the same
  shell, no host round trip) until that count moves, and only then sends the next. No sleeps,
  no screenshots; `--snap=file.png` on any command adds one. A key the app dropped (the 400 ms
  after it opened) is pressed again.
- **Rows by label**: exact (case does not matter), else a unique part of a label, or `#<index>`.
  `go` and `tab` return to the rail first; leaving a page with Back applies its staged edits.
- **Predicates** (`expect`, `wait [--timeout=ms]`): terms that must all hold: `open`, `closed`,
  `modal`, `nomodal`, `key=value`, `key~part`, `key!=value` with the keys `path`, `title`,
  `note`, `focus` (rail or content), `sel` (the selected row's label), `modal` (its kind),
  `option`, `rail`, `app`, `view` and `row:<label>` (that row's value; `40` matches `40%`, `on`
  matches `1`). Terms are separate arguments, or one argument with quoted values inside
  (`'path="Mods/Button sounds" row:Volume=30'`). A failure prints what is on screen.
- **Guard rails**: no key goes out unless one of our apps has the screen (else it would reach
  DJI's UI underneath), a batch stops at a key that closed the app, and no key goes out once the
  app took one `tg ui` did not press (someone on the buttons: the selection may have moved). OK
  and Right are refused on a row the app marks dangerous (`danger`: the System actions) and OK
  on a dangerous dialog's confirm button, unless `--allow=<label>`. `tg ui` drives only our
  apps; DJI's menus stay `tg dev key` work.
- **USB drops**: every call goes through `retrying()`; a press whose answer was lost reads the
  key count back after the reconnect and is never sent again: unless all its keys were counted, the
  command fails (the count may lag, or hold a key someone else pressed).

The state file, one tab-separated line per fact: a header (`tgui 1`, `seq`, `req` (the
request's token: a host trusts only its own), `pid`, `app`,
`open`, `keys`, `dropped`); for a pane `view pane`, `focus`, `page` (a page over the rail),
`tab`, `rail <i> <label> <value>`, `title`, `note <text> <failed>`, `status`, `hint`, `sel`
and `item <i> <kind> <flags> <label> <value> <detail> <tag>` (flags: `s` selectable, `d`
dangerous); for a message `view message`, `title`, `text`; an open dropdown, dialog or detail
adds `modal <kind>`, `mtitle`, `mtext`, `msel`, `mcurrent`, `mdanger`, `mlines` and
`option <i> <label>`. Tabs and line breaks in text become spaces; a field is cut at 240 bytes.
It is not synced to flash: it describes the screen, nothing survives a power cut. Writes happen
only on a change while requested, at most one per key or frame drawn.

Raw keys, for DJI's own UI or a screen `tg ui` cannot read:

```sh
tg dev key OK --snap=ui.png          # open the menu, screenshot (half size by default with --snap)
tg dev key DOWN DOWN --snap=ui.png   # move, look again
tg dev key BACK
```

The joystick reports both axes mirrored; the contract's key map already accounts for it. Avoid
pressing OK inside DJI's settings pages unless that is the point: it changes real settings.
The same calls drive the app's Remote panel (Developer mode).

## Tests

`tg dev test` runs the platform's host tests (`pnpm test`). On Linux with a C compiler it
runs them here; elsewhere in the container of `host/dev/Dockerfile` (Node, pnpm, gcc, git; Docker or
Podman), which gets the checkout read-only and tests a copy, so nothing in the tree changes and
this machine's `node_modules` never meet the container's (pnpm's store is a volume,
`tinkerglass-dev-pnpm-store`). `--native` runs here regardless, `--container` forces the
container. `tg doctor` says which way it will go.

`TG_ASAN=1 pnpm test` builds the drivers of mod C code (`ccSanitized` in `host/testing.ts`) with
ASan and UBSan, so an out-of-bounds access aborts the test. It is off by default: the ASan runtime
of gcc 12 (the container's) crashes at random at start-up on kernels with 32-bit mmap
randomisation, as on the CI runners.

If `docker` is installed but hangs (`docker info` never returns; Docker Desktop's backend log says
`connect tcp 192.168.65.7:2375: operation timed out`), its engine is stuck even though the Docker
Desktop window is open: restart Docker Desktop (Troubleshoot → Restart, or quit and start it).
`tg dev test` and `tg doctor` give up on an engine that does not answer within 10 s and say so.

`pnpm test` alone works on any OS: a test that compiles C for the host takes `test`, `before`
and `after` from [host/testing.ts](../host/testing.ts) (`hostC`: a C compiler; `linuxC`: Linux and
a C compiler, for device code using `SOCK_SEQPACKET`, `prctl`, `linux/input.h`, FIFOs), and is
reported as skipped, with the reason, where it can't run.

`pnpm test` runs:

- `device/runtime/tgd/test`: `tgd` built for the host (`-DTG_HOST`: paths under `$TG_ROOT`,
  simulated properties, mounts and keys) against a fake `dji_glasses` (and a fake hub): install
  transaction, rollback, boot gating, health, crash loop, suspects, RAM installs, the hub's
  start, restart and stop;
- `host/core/test`: DUML vectors, planner (including the TS → C index round trip), and the whole
  install flow against fake goggles.
- `device/core/hub/test`: the hub built for the host with a fake MCU (`mcu_fake.c`: its state
  is the file `$TG_ROOT/mcu`, so it outlives its process as on the goggles) and clients on the
  SDK helper: fan-out, reference counts, slow clients, every exit path of the MCU stop,
  protocol refusals, `-Z`, and the real hub under the real host `tgd`;
- Each extracted mod repository runs its own tests separately.
