# Writing a mod

A mod is a separate repository with a `mod.json` and its sources. The repository may have any
name (`tinkerglass-mod-<id>` is only a convention); the mod ID comes from `mod.json` alone, and an
install rejects two repositories with the same ID. Announce the repository to a proxy to add it
to that proxy's catalog.
The build compiles it with the Android NDK (bionic, API 28) into a standalone release;
the app and `tg` compose it with the platform bundle.

## What a mod can contain

Mods are not typed: what a mod does follows from what it contains, and one mod can contain
several of these.

| Part | In `mod.json` | Runs / ends up |
|---|---|---|
| Code inside the stock UI | `build.preload` | a library preloaded into `dji_glasses` (hooks, looks, services) |
| Programs | `build.bins` | `mods/<id>/bin/<name>`, own processes |
| Menu entries | `menu` | the first rows of the mod's page in the tinkerglass console: a switch, or what starts a program |
| Settings | `config` | shown on the goggles by the tinkerglass console; stored in `config/<id>.conf` |
| Home | `home` | a row, card, pills, footer line and logs on the console's Home ([Home](#home)) |
| User data | `data` | upload slots in the app; stored in `data/<id>/` |
| Files | `assets` | installed next to the code |
| Code for another processor | `build.images` | a raw image among the assets (the radio's Cortex-M7; see `mods/analog`) |
| A web panel | `web.panel` | sandboxed browser iframe from its installed release or local checkout |

A mod needs code inside the stock UI or a program (or both). Modules whose id starts with
`core.` are first-party and always installed (display, menu, settings, hub); their run and data
folders drop the prefix (`core.hub` → `run/hub/`), and their menu entries stay in the More menu.

## Version compatibility

Schema 3 manifests declare build and load compatibility:

```json
{
  "schema": 3,
  "id": "my_mod",
  "name": "My Mod",
  "version": "1.0.0",
  "summary": "Example mod",
  "sdk": "^1.0.0",
  "platforms": { "zv902": "1.0.1600" },
  "requires": { "core.menu": "^1.0.0", "other_mod": ">=1.0.0 <2.0.0" },
  "conflicts": { "incompatible_mod": "<2.0.0" },
  "build": { "preload": { "src": ["*.c"] } }
}
```

The compatibility contract is:

- `sdk`: SemVer range of SDK versions needed to **build** the mod. This is separate from the
  actual SDK version recorded in a built module.
- `requires` and `conflicts`: maps from mod IDs to SemVer ranges defining which other mods must,
  or must not, be selected for the mod to **load**.
- `platforms`: map from device platform IDs to firmware SemVer ranges on which the mod can load.

Before installation, the planner checks each selected schema 3 mod's `sdk` range against the
bundle's SDK version. It checks that every required mod is selected with a matching version, and
rejects a selected conflicting mod only when its version matches the conflict range. Requirements
are not selected automatically. The planner also checks `platforms` against the target platform
and known firmware; installation rejects an unknown firmware version. An offline preview warns
when firmware compatibility cannot be checked.

The loader checks the SDK major, minor and patch embedded in each preload module before calling
its initializer: the major must match the loader's, and the module's version must be no newer than
the loader's. For example, a loader built with SDK `1.2.3` accepts `1.1.9` and `1.2.3`, but rejects
`1.2.4` and `2.0.0`. This is independent of the manifest range and the planner checks.

The build currently validates the `sdk` range's syntax but does not check the build SDK against it.
A standalone release archive records the SDK it was built with; the reader accepts it under the
loader's rule: the same major as the app's SDK and no newer. A release built with SDK `1.0.0` installs
from an app with SDK `1.1.0`; one built with `1.2.0` or `2.0.0` does not.

What each SDK and core module version adds, so a mod can require it in `sdk` and `requires`, is in
[CHANGELOG.md](../CHANGELOG.md).

The build, bundle reader and mods page validate manifests against
[`mod.schema.json`](../contract/mod.schema.json). The standalone release reader validates
`release.json` against [`release.schema.json`](../contract/release.schema.json), including its
manifest. Schema validation applies to legacy schema 2 as well as schema 3; malformed fields
accepted by older readers may now be rejected. Unknown properties remain allowed. Runtime checks
also enforce SemVer ranges and relationships that the schemas cannot express, and the release
reader checks archive contents and integrity.

Prerelease versions require a range that explicitly includes them. Schema 2 remains supported for
existing bundles, with unversioned `requires` and `conflicts` arrays; its requirements are added
automatically.

A schema 3 mod is published as a release archive, `tinkerglass-mod.zip`: one archive carrying
the release metadata (`release.json`, described by [release.schema.json](../contract/release.schema.json)),
the device files, and any screenshots listed in `manifest.images`. Screenshot paths are relative
to the mod directory; the standalone archive stores their bytes under `images/<path>`. The array
order is the display order. The release metadata requires `"schema": 1`, independently of the embedded
manifest's schema version. A mod with `web.panel` also carries its
prebuilt panel, with `index.html` as entry point. The release tag is the mod's version,
optionally prefixed with `v`.

A repository release can provide multiple mod archives to the proxy as `tinkerglass-mod.zip` or
`tinkerglass-mod-*.zip` assets. Their manifest IDs identify mods; their SHA-256 digests distinguish
variants of the same mod. Every manifest version must match the repository tag. The marketplace
lists variants and selects one compatible with the target platform and firmware; the proxy does not
select variants.

For a schema 3 mod in a separate checkout, build a release archive with:

```sh
tg dev pack --dir=../tinkerglass-mod-my_mod
```

It builds one archive for each goggles model in the manifest's `platforms`, as a build has one model's addresses
and limits compiled in: `out/tinkerglass-mod.zip` for the Goggles 3, `out/tinkerglass-mod-zv300.zip` for the Goggles N3
(`--platform=<id>`: only that one). Each carries the release metadata (`release.json`, whose `platforms` names that
model only, so the app and `tg` offer and install it on no other) and every file. A mod with `web.panel` must also supply
`--panel=<directory>` containing its prebuilt panel, with `index.html` as entry point.
Publish them all as assets of one release and use the mod's version, optionally prefixed with
`v`, as the release tag. Add the `tinkerglass-mod` topic in the GitHub repository's About settings;
the proxy and direct CLI downloads reject repositories without it before fetching releases.
The topic is not publisher verification. Hashes detect corruption; they do not prove
who published a release. Mod repositories can use the reusable `mod-build.yaml` workflow for
branch and pull request builds, and `mod-release.yml` to build and publish a matching `v` tag.
The release workflow requires the `v` prefix, even though archive readers also accept unprefixed tags.
After publication, it announces the release to `https://api.tinkerglass.org` by default.
Override the `mod-proxy` input to use another proxy, or set it to `""` to disable announcements.
The reusable workflow signs build provenance before publication; failure blocks the release.
Its calling job must grant `contents: write`, `id-token: write` and `attestations: write`.
Pin the reusable workflow to a platform commit SHA: it checks out that same commit for the
toolchain and pins its actions. GitHub Enterprise Server does not provide the required reusable
workflow identity context. Define supported SDK/app versions before publishing: archive readers require
an exact SDK match, so an SDK bump can make existing mod releases incompatible with newer apps and
new mod releases incompatible with older apps.
For example, add `.github/workflows/ci.yml` to the mod repository:

```yaml
name: Build and release
on:
  push:
    branches: [main]
    tags: ["v*"]
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  build:
    if: github.ref_type != 'tag'
    uses: tinkerglass-org/tinkerglass/.github/workflows/mod-build.yaml@<platform-commit-sha>
  release:
    if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')
    permissions:
      contents: write
      id-token: write
      attestations: write
    uses: tinkerglass-org/tinkerglass/.github/workflows/mod-release.yml@<platform-commit-sha>
```

Public repositories support attestations; private/internal
repositories require GitHub Enterprise Cloud. Verify a downloaded archive against its mod
repository and the reusable builder:

```sh
gh attestation verify tinkerglass-mod.zip --repo <owner>/<mod-repo> \
  --signer-workflow tinkerglass-org/tinkerglass/.github/workflows/mod-release.yml \
  --source-digest <mod-commit-sha>
```

Verification checks the archive's digest, signing identity and source commit; the signed
provenance also identifies the Actions run. The proxy itself does not verify signatures. The web app and
the CLI do, from the SHA-256 of the downloaded bytes and the Sigstore bundles stored for it
(`host/core/src/mod/trust.ts`). A bundle counts only if GitHub Actions issued its certificate, and for what it vouches for:

| Trust | Meaning |
|---|---|
| Built by tinkerglass | a build provenance attestation signed by the workflow of the mod's own repository, in the `tinkerglass-org` organization, at the release tag (`refs/tags/<tag>`) |
| Trusted by maintainers | an attestation of the archive from a maintainer (`trusted_maintainers` in `contract/mod-proxy.json`): a personal Sigstore sign-in (GitHub, Google or Microsoft) of a maintainer's email address, or, for an entry that is a GitHub account name, a workflow in a repository of that account, or, for an `owner/repo` entry, a vouch statement (`https://tinkerglass.org/attestation/vouch/v1`) signed by a workflow run of that repository on `main`; a maintainer can vouch for a repository that is not theirs |
| Built by GitHub Actions | a build provenance attestation signed by the mod's own repository's workflow at the release tag, whoever owns it |

Only the first two are trusted. The catalog and installs accept only trusted mods by default; the web app's
Developer setting (this page session) and the CLI's `--allow-untrusted` also allow the rest, including mods without any
attestation, ZIPs and local checkouts. The CLI checks every release it reads, through a proxy or straight from GitHub
(for GitHub it asks the API for the repository's and the maintainers' attestations itself), including the installed
releases `mod plan` and `mod apply` read again. The catalog filters by trust; `tg mod list` lists trusted mods
and takes `--allow-untrusted` and `--trust=provenance|org|maintainer`.
Any workflow in a repository can satisfy a check for that repository, so trust proves who built or vouched for the
archive, not that the workflow or the mod is safe.
`tg mod attest <repository URL>` makes a personal attestation: it reads the release through the proxy (so the proxy has it
cached), signs in through Sigstore's public identity provider in the browser (GitHub, Google or Microsoft;
`--oidc-provider=` picks one), gets a short-lived Fulcio certificate for that account's email, signs a
`https://tinkerglass.org/attestation/vouch/v1` statement about the archive's digest and records it in Rekor. The bundle is
uploaded to the proxy (`--url`, default the public one) with no token: the proxy accepts bundles that verify. `--out` also
saves it, `--no-upload` only does that. Verification recognises it as a maintainer's when the signing certificate names an
email listed in `trusted_maintainers`. The signing and the sign-in against the live Sigstore services have not been exercised.
`tg mod attest` also signs in GitHub Actions: with `SIGSTORE_ID_TOKEN` (or `--identity-token`) set to the job's OIDC token for the audience `sigstore`
(`id-token: write`) it needs no browser. Fulcio then binds the certificate to the workflow (`job_workflow_ref`, with the repository and the ref in
its extensions) and the statement's subject is the archive's SHA-256. The mod review repository's `/attest` comment does this, and
`tinkerglass-org/tinkerglass-mods` in `trusted_maintainers` makes those bundles count: only vouch statements signed by that repository's
`.github/workflows/mod-attest.yml` on `main` (the certificate's Build Signer URI), so protect that file on `main`, since anyone who can change it there can attest. These bundles live in Rekor and in the proxy (uploaded), not in GitHub's attestation store, so a client
that reads straight from GitHub without a proxy does not see them.
The proxy caches GitHub provenance, SBOM and other attestation bundles by archive digest for later
verification, including the ones the maintainers' accounts published for it. It checks structure and subject digest
only; see [GitHub attestations](mod-proxy.md#attestations).
The web detail page loads a release's bundles and verifies each in the browser (`host/core/src/sigstore.ts`): the
DSSE signature, the Fulcio certificate chain and the Rekor signed entry timestamp, against the pinned
Sigstore public-good trust root. Build provenance is shown as readable rows. Bundles from other Sigstore
instances (such as GitHub's own for private repositories) show as not verified. Each bundle also shows what it vouches
for. The cards' badge counter is the cached bundle count; the "Trusted" or "Untrusted" chip is the verification result,
the same one installs use.

## Web panels

Schema 3 mods can declare `web: { "panel": "web/Panel.svelte" }`. `Panel.svelte` is a Svelte
component that takes a `client: PanelClient` prop (`import type { PanelClient } from
"#tg/panel"`). For the packaged panel, add `web/index.html` as the Vite entry point; its script
calls `connectPanel()` from `#tg/panel` in the iframe, mounts the component with the client, and
may import shared styles from `#tg/panel.css`.

The in-tree Network and Screen Cast panels are legacy site-bundled panels, not standalone
release panels. They use `web/LegacyPanel.svelte` and their manifests do not declare
`web.panel`; an app without those bundled panels shows generic settings instead.

Build and pack a standalone panel with:

```sh
tg dev panel --dir=../tinkerglass-mod-my_mod
tg dev pack --dir=../tinkerglass-mod-my_mod --panel="$PWD/out/panels/my_mod"
```

The client exposes `manifest`, `asset(path)`, `status()`, `getConfig()`,
`setConfig(values)`, `readData(slot)`, `writeData(slot, bytes)`, `removeData(slot)`, `readFile(path)`,
`restart()`, `requestRestart()`, `launch(menuIndex, args)` (answers the started app's `pid`) and
`stream.open({ pid })/send/recv/close` and `capture.start({ fps, width, height })`. All operations are
asynchronous. `asset` reads panel files and indexed `assets/` files from the installed mod.
Builds flatten source asset globs, so use `assets/<basename>` for installed assets;
`restart()` and `requestRestart()` ask the host to confirm before reloading the goggles' UI;
`requestRestart()` returns `false` if cancelled. Configuration keys,
data slots and menu entries are limited to the mod's manifest;
data and stream payloads have size limits; a panel has one stream at a time, to its own mod. Close
the client when finished. See [panel.ts](../device/sdk/panel.ts) for types.
Any panel can call `readFile(path)` to read an absolute device path, bounded by the platform RAM
limit. This exposes device files to panel code without confirmation; install panels you trust.
`panelPaths.stockBackground` names the stock JPEG path.
`getPreference(key)` and `setPreference(key, value)` store small browser-local preferences
separately for each mod; they are not stored on the goggles. Keys contain 1–64 ASCII letters,
digits, `_` or `-`; values are at most 1024 UTF-16 code units, with at most 4096 code units
in the serialized preferences for one mod.
The SDK also exports `panelLimits.screencastRecordBytes` and
`panelLimits.liveviewFirstFrameMs` from the platform contract for Screen Cast panels.

New installs store panel files on the goggles along with their indexed metadata.
The app reads panel files from the goggles for both local and remote mods.
Panels open automatically and replace generic settings and data uploads when available.
Mod metadata uses the same card as the catalogue, above a divider, with the panel
or generic settings below.
The host applies the app's styles and sizes the iframe to its content, including for previously
installed panels. Panel-specific styles can override the app's defaults with more specific selectors.
Panels have no separate open/close controls. Device access
closes when leaving the mod tab, reloading, navigating or disconnecting. Older installs without stored panels
need a reinstall; panels are never downloaded from the marketplace.
For local checkout development, put the checkout under `./mods-external` and run
`tg web`. Web edits rebuild the panel and reload its sandboxed iframe without
reinstalling the mod. Reloading resets panel state and closes its device session. The client
is scoped to the installed manifest. For a local checkout only the rebuilt `index.html` is
available through `asset()`; other panel assets require an installed panel. The install bundle
rebuilds separately before it can be previewed.
Installed panels run in an opaque-origin iframe without direct WebUSB access, but **can
access the network** and use every panel operation. Only open panels from publishers you trust.

An opaque origin may not ask the browser for screen capture, so `capture.start()` has the app do
it: the browser asks the user to pick a screen or window (call it from a click), and the panel
receives the frames as a `ReadableStream<VideoFrame>` (at most two wait for the reader, the
oldest is dropped first; close each frame). The panel never gets the `MediaStream`; one capture
runs at a time and ends with `stop()` (it answers once the app let go of the screen, and rejects if
it could not be told: call it again), when the user stops sharing, or when the panel closes. The
app sends only a few frames before it hears that the panel received one. Frame timestamps are on
the app page's clock: `timeOrigin` is its `performance.timeOrigin`, to convert them to the panel's.
An app without `capture` makes `start()` fail with a message to update it.

Mods with generated nanopb code can declare it in `build.protos`:

```json
{
  "proto": "schema.proto",
  "options": "bridge/nanopb.options",
  "out": "bridge/gen",
  "generated": ["schema.pb.h", "schema.pb.c"]
}
```

Paths are relative to the mod checkout. The build checks that each generated file's schema
and options hash is current. Regenerate with `tg dev proto-mod --dir=<mod checkout>`; it
requires the same nanopb generator as `tg dev proto`.

End any temporary install before previewing or applying a persistent installation with the
CLI, so the preview includes the underlying persistent mod set (`tg dev push --undo`, or a
restart). In the app a persistent install made while a temporary one runs plans from the
running set and lists "End the temporary install" as its first step in the review; the
install then ends the try and installs the reviewed plan. The overview's "End try" does the
first step alone.

`tg mod fetch <URL>` downloads and
validates a repository's latest stable release without installing it, adding it to the same
registry and content-addressed cache as `tg mod proxy` (default `$XDG_CACHE_HOME/tinkerglass/mods`,
or `~/.cache/tinkerglass/mods` if XDG is unset or relative;
`--proxy-dir` and `--proxy-config` select another cache/config). Credentials come from the
environment. If that cache is in use, pass `--mod-proxy=<url>` to fetch through its running
proxy instead. This registers the mod there.
Proxy credentials come from its environment, not the client. A running proxy must support
`POST /repos/<forge>/<path>/-/latest` for latest-release lookups.

The web app lists trusted mods known to its proxy and accepts GitHub repository URLs one at a time, including
repositories not yet listed. Repositories must have the `tinkerglass-mod` topic; otherwise the API, CLI and app
report how to add it. Adding an eligible repository fetches its latest release and selects its
sole compatible, verified variant per mod. When several variants qualify, select one in the catalog.
The untrusted-mod Developer setting also applies when adding a repository.
`tg mod list` refreshes and lists the local proxy's catalog, including variant digests; `--all` includes cached older releases.
Use `--mod-proxy=<url>` for a running
proxy, or `--proxy-dir` and `--proxy-config` for a different local cache and configuration. Sort
the list with `--sort=downloads` or `--sort=stars`.
The proxy fetches and caches each release; the app checks its identity and archive
again before use. The catalogue supports metadata search, source, maturity and trust filters, and
sorting by name, downloads, stars, attestations or author. Download counts cover only archives
served by that proxy, not GitHub or other proxies. Missing star counts are omitted. Remote cards link to
the repository and listed release; select a mod's title for its full metadata and highlighted manifest.
Entries removed while the catalog loads are omitted and logged; refresh to load the current catalog.
The catalog groups cached releases by repository and offers non-yanked versions compatible with the connected
firmware and selected platform SDK. Without connected goggles, the public catalog shows trusted non-yanked versions and cannot check compatibility.
Installed releases are selected at their installed version; unselect them to remove them in the next plan.
Installed mods without a visible trusted release remain installed but are hidden until the untrusted-mod setting is enabled.
Cards show newer compatible, non-yanked releases already known to the marketplace. Keep the installed version or
select an update per mod; the preview rejects incompatible dependencies instead of updating them automatically.
Same-tag variants are identified by their archive digests. The selected tag and digest are pinned for the install preview; mod dependencies and conflicts are checked
when preparing the plan. A proxy caches releases when they are requested or explicitly announced, not by enumerating
GitHub releases.
Remote detail URLs identify the release as `/mod/<host>/<owner>/<repo>/<tag>?mod=<id>&sha256=<digest>`; local checkout URLs
use `/mod/local/<directory>` (or `/mod/local` for a checkout at `mods/`). Installed
mod details require the goggles to remain connected in the app. The bundled proxy supports only github.com; the host-keyed
proxy API can add other adapters later.
On a local development server, checkout and remote mods share the catalogue. Enable untrusted
mods to select checkouts; a plan containing a checkout can only be tried until restart.
Other plans use only the platform from the local bundle.
The review
shows the final mod changes and warns about experimental mods and third-party releases or ZIPs.
`tg web` starts a local proxy. Static sites default to `https://api.tinkerglass.org`.
To use another proxy, pass `--mod-proxy=<url>` to `tg web --build` or set `VITE_TG_MOD_PROXY`
at build time. Relative URLs resolve under the site's base path; the site must route them to a proxy
configured with the matching `--prefix`.
Trust the proxy operator: the proxy supplies release identities and digests, so archive checks
detect corruption but do not independently authenticate the publisher.

Proxy credentials are configured on the proxy server, not in the browser. The proxy has no
client authentication: anyone who can reach it can announce arbitrary repository paths, trigger metadata lookups and
fetches for topic-tagged repositories using configured forge tokens, and list or download any cached private releases
those tokens can read. Keep a token-enabled proxy on a trusted network; do not expose it publicly if
private releases must remain private. See [proxy configuration](mod-proxy.md#configuration).

`tg mod installed` reads the current installed set and shows each mod's release source and
digest, or marks it as legacy when no release metadata was indexed. Metadata that is intact but
that this tinkerglass's schema rejects (a mod built for another version) marks the mod
*incompatible*: no plan keeps it, a plan that brings the same mod ID replaces it (`--updates` from the
repository it came from), and any other plan removes it and says so. Metadata that does not match the
index (hash, size, files) or is not JSON stays an error.

Preview a complete marketplace selection without changing the goggles:

```sh
pnpm tg dev build --core-only
tg mod plan --bundle=out/tinkerglass-0.1.1.zip https://github.com/owner/tinkerglass-mod-my_mod
tg mod plan --bundle=out/tinkerglass-0.1.1.zip --remove=old_mod
tg mod plan --bundle=out/tinkerglass-0.1.1.zip --updates
tg mod plan --bundle=out/tinkerglass-0.1.1.zip ./tinkerglass-mod.zip
tg mod plan --bundle=out/tinkerglass-0.1.1.zip --updates --temporary
```

Replace the example bundle name with the build output. URL arguments select the latest release;
without a URL an installed mod stays pinned to its exact release and is downloaded by tag.
`--updates` checks the latest release
for every installed repository-sourced mod; it cannot be combined with URL or ZIP arguments.
With a proxy, updates choose a non-yanked variant compatible with the target firmware and SDK.
With known firmware, an installed variant is retained when it remains eligible and verified at the same tag.
Otherwise, updates choose the only variant that passes archive SDK and attestation checks; if several pass,
or firmware is unknown and several are compatible, select one explicitly instead of using `--updates`.
For a cached release, pass one repository
URL with `--mod-proxy=<url> --id=<id> --tag=<tag> --sha256=<digest>` to `mod plan` and `mod apply`,
or the same selection flags to `mod fetch`. Use `mod list --all` to find cached variants.
An update fails if a repository's latest release changes its mod ID; select that repository explicitly instead.
The web app also accepts ZIP files alongside repository URLs. ZIP mods are validated, and their
unpacked device files, metadata and panel assets are installed on the goggles. Later plans and
panels read those files from the goggles; declared screenshots are also retained for later plans.
No automatic update source is inferred. ZIPs may contain
prereleases. Check the ZIP's origin: its contents are not publisher-authenticated.
If a release
is unavailable or incompatible, the preview fails rather than falling back to an older version.
Each legacy mod must be explicitly
removed or replaced by a repository URL or ZIP. The preview reports source changes, validates the whole
selection and never installs it. To install, run `mod apply` with the same arguments: it shows the
plan and asks `apply this plan? [y/N]`, then installs the releases it just downloaded. Without a
terminal (or with `--json`) it refuses unless given `--yes` (install without asking) or the full
`--confirm=<digest>` printed by `mod plan` (install only if the plan is still exactly that one). Add
`--temporary` to both commands to try the selection until restart; temporary installs do not arm boot
start. A changed installed set, platform, release, firmware, boot-start state or install target
invalidates a confirmation.
The web app downloads releases for its preview and
requires a separate confirmation click. The new download path has not yet been validated on
hardware or with a real private repository.
The preview shows mod authors' declared behavior, not a sandbox or verified permissions list;
device-native mod code runs with device privileges.

## Checking N3 compatibility

Goggles N3 (`zv300`, firmware `01.00.0900`) keeps SELinux enforcing and uses the flat `/vendor`
layout: preload libraries and executables live as flat `/vendor/tg_*` files, data lives under
`/data/tinkerglass/current`, `/vendor` cannot gain directories, and RAM tries and the tinkerglass
USB mode are unavailable. A schema 3 mod installs there only when `platforms` lists `zv300` with a
range covering the firmware, and its code must respect those constraints.

`tg dev check` is a static compatibility checker; it needs no goggles, adb or NDK:

| Command | Does |
|---|---|
| `tg dev check [mod ...]` | check optional mods in this tree (`mods/*`) against N3 |
| `tg dev check --dir=<mod checkout>` | check a standalone checkout: `mod.json` and its C/C++ sources (test directories are skipped) |
| `tg dev check --release=<tinkerglass-mod.zip>` | check a built release archive: manifest plus ELF architecture, dependencies, exports and embedded SDK |
| `tg dev check --target=g3 ...` | use the G3 profile instead of N3 (`--firmware=<version>` overrides its firmware version) |
| `tg dev check --strict ...` | make warnings fail too; add `--json` for CI |
| `tg dev check --list-rules` | print the rule catalogue |

It is also a library in [`host/core/src/mod/compat.ts`](../host/core/src/mod/compat.ts):
`checkModDir(dir, opts)`, `checkRelease(zip, opts)`, `checkManifest(manifest, opts)`,
`getCompatProfile("n3" | "g3")` and `COMPAT_RULES`. A rule is an entry in `COMPAT_RULES` with a
stable `id`, a `severity`, optional `targets` and `check(ctx)`, returning issues with a file/line
where available. `contract/device.json` and `contract/firmware.json` remain the source of the
paths, platform IDs and install layout the profile is built from.

Errors fail the check; warnings fail only with `--strict`:

| Rule | Severity | What it checks |
|---|---|---|
| `manifest.legacy` | warning | schema 2 manifest instead of schema 3 `platforms`; a legacy `firmware` list omitting the target firmware |
| `manifest.sdk` | error | the manifest's `sdk` range does not accept the bundle/app SDK |
| `manifest.platform-missing` | error | `platforms` has no entry for the target platform (`zv300` on N3) |
| `manifest.platform-range` | error | the target platform's firmware range does not include the target firmware |
| `source.hardcoded-path` | error on N3, warning on G3 | hard-coded `/vendor/tinkerglass`, `/data/tinkerglass` or N3 flat `/vendor/tg_*` paths instead of `h->path()`, `$TG_RUN_ROOT`/`$TG_DATA_DIR`/`$TG_CONFIG_FILE` or `tgc_file_path()`/`tgc_exec_path()` |
| `n3.selinux-bypass` | error | `setenforce`, `/sys/fs/selinux`, `/dev/mem`, `devmem`, `runcon`, `setcon` (N3 keeps SELinux enforcing) |
| `n3.boot-trigger` | error | references to `/cache/upgrade_test` or its saved command (the stock boot trigger; a mod must not touch it) |
| `n3.vendor-write` | error | writes, directory/symlink/link/rename/unlink, mount or relabel calls on `/vendor` or `/system` |
| `n3.data-exec` | warning | `exec*`/`system`/`popen`/`dlopen` together with a run/data/files path; `/data` is not executable by `dji_services` on N3 |
| `n3.usb-mode` | error | `/dev/usb-ffs`, `sys.usb.config` or `TG_USB_*` (tinkerglass USB mode is unavailable on N3) |
| `n3.g3-symbol` | warning | `ZV902`/`zv902` names that may not exist on N3 (`zv300`) |
| `artifact.missing` | error | a preload or binary declared in `build` is missing from a release |
| `artifact.elf` | error | not a valid 64-bit AArch64 shared object/PIE ELF |
| `artifact.elf-needed` | error | DT_NEEDED outside `libc.so`, `libdl.so`, `libm.so`, `liblog.so` |
| `artifact.elf-textrel` | error | text relocations (Android's loader rejects them) |
| `artifact.preload-symbols` | error | preload missing exported `tg_mod_id`, `tg_mod_init` or `tg_mod_sdk_*` |
| `artifact.preload-id` | error | `TG_MOD` id inside the preload differs from `mod.json` |
| `artifact.preload-sdk` | error | preload built with an SDK newer than or a different major than the app SDK |
| `check.source-scan-skipped` | info | release mode has no sources to scan; use `--dir` for the source rules |

`--release` checks a published archive; source rules are skipped there (and listed as that info
issue). `checkModDir` reports malformed manifests as `manifest.invalid`, `checkRelease` reports
malformed archives/`release.json` as `release.invalid`. Passing the static check is a checklist,
not a substitute for trying the mod on an N3: declare `zv300` only after verifying it there.

## mod.json

```json
{
  "schema": 3,
  "id": "my_mod",                       // 2–32 chars, [a-z0-9_]; non-official mods: <owner>_<name>
  "name": "My Mod",
  "version": "1.0.0",
  "sdk": "^1.0.0",
  "summary": "One sentence for the install list.",
  "description": "Longer text for the details and the mods page.",
  "authors": [{ "name": "you", "email": "you@example.org",
                "github": "https://github.com/example", "website": "https://example.org" }],
  "license": "AGPL-3.0-or-later",
  "links": { "source": "…", "homepage": "…", "issues": "…",
             "companions": [{ "label": "PC app", "url": "…" }] },
  "platforms": { "zv902": "1.0.1600" },
  "requires": { "core.menu": "^1.0.0" }, "conflicts": {},
  "default": false,                     // preselected at install
  "maturity": "stable",
  "capabilities": ["what it does, in plain words"],
  "images": ["screenshots/menu.png", "screenshots/flight.webp"], // ordered screenshots
  "build": {
    "preload": { "src": ["*.c"], "libs": [], "cflags": [] },
    "bins": { "my_tool": { "src": ["tool/*.c"], "libs": ["m"], "use": ["ui"] } }
  },
  "assets": ["assets/*"],               // installed to mods/<id>/assets/
  "menu": [{ "label": "My Tool", "subtitle": "…", "icon": "assets/icon.rgba",
             "run": "my_tool", "args": ["-x"], "priority": 300,
             "kind": "app", "page_label": "Open" }],   // app | toggle (+ "state") | action | hidden;
                                           // page_label: the row's label on the mod's page (default: label)
  "config": { "enabled": { "type": "bool", "label": "On", "default": true },
              "tone": { "type": "enum", "label": "Tone", "default": "Soft", "options": ["Soft", "Bright"], "live": true },
              "speed": { "type": "int", "label": "Speed", "default": 3, "min": 1, "max": 10, "step": 1 },
              "style": { "type": "enum", "label": "Style", "default": "Calm", "options": ["Calm", "Lively"] } },
  "data": { "image": { "label": "Picture", "accept": "image/*", "file": "pic.jpg", "max_kb": 2048 } },
  "home": { "glyph": "settings", "idle": "Off", "card": true, "footer": "Mine" },  // see Home below
  "web": { "panel": "web/Panel.svelte" }
}
```

- `images` is an optional ordered list of unique screenshot paths relative to the mod directory.
  Supported formats: AVIF, GIF, JPEG, PNG, SVG and WebP. The standalone release ZIP
  carries each file under `images/<path>`.
- Authors have a required `name` and optional `email`, `github`, `x`, `mastodon`, `website`
  and `discord`. Social fields are HTTP(S) URLs. Schema-3 readers also accept legacy author
  strings.
- Schema 3 requires a nonempty `platforms` object and rejects the old `firmware` field.
  Each key is a DJI internal platform ID (`zv902` for Goggles 3); its value is a SemVer range
  of the official firmware versions supported there, like `requires` and `conflicts`
  (`"1.0.1600"`, `">=1.0.1600 <2.0.0"`). Firmware versions are compared without leading
  zeros (`01.00.1600` is `1.0.1600`). Installation is blocked unless the platform is listed
  and its range matches; an unknown firmware version also blocks installation. Offline
  previews warn that compatibility is unchecked.
  Platform matching uses the connected device's platform, detected from the DUML handshake `id=` or the
  Android `ro.product.device`/`ro.product.name` properties; offline previews and hosts without a device fall
  back to the build target (`TG_PLATFORM`, default `contract/device.json`'s `platform`).
  Schema 2 retains its optional `firmware` array and warning-only behavior.
- `maturity` is `stable` (default), `alpha`, `beta` or `eol`. Beta mods are included and shown
  by default, with a warning label; the experimental opt-in controls alpha mods only. End-of-life
  mods are not selected by default and trigger a warning.
  Schema 3 rejects `experimental`; replace `true` with `maturity: "alpha"` and `false` with
  `maturity: "stable"`. Schema 2 retains `experimental`.
- `int` settings are sliders on the goggles and in the app (`min`, `max`, `step`, optional
  `unit` such as `"%"`).
- A mod has at most 32 settings, of which at most 6 `string` ones (`contract/device.json` `limits`
  `settings_fields` and `settings_strings`: what its page on the goggles holds); validation refuses more.
- The whole `mod.json` is at most 12 KiB as compact JSON (`limits.mod_manifest_max`): the install
  keeps it on the goggles and clients get it whole in one control-link answer (`get_manifest`).
- `string` settings are text fields in the app; the goggles have no keyboard, so the mod's page lists them
  read-only under "Set in the web app", at the foot of the page (a `secret` one only as set, not set or the default); with
  `"secret": true` (a password) the app's field is a password field and `tg config` hides the
  value unless `--show-secrets`. That only masks it: the config file holds it in plain text,
  mode 0644, readable by any process on the goggles (and over ADB).
- `"when": { "mode": "hotspot", "hotspot_5g": [true] }` shows a setting (on the goggles and in the
  app's form) only while each named setting of the same mod holds that value or one of the listed
  ones, as currently edited. It may name up to four other `bool`, `enum` or `int` settings; values
  are typed like them. A hidden setting keeps its value.
- `tg config <id> key=value` checks every value against the schema of the installed version before
  anything is written: a `bool` takes `1`, `true`, `on`, `0`, `false` or `off`; an `enum` one of its
  options exactly; an `int` a whole number inside `min`..`max` on its `step`; a `string` up to 95 bytes
  (the goggles turn line breaks into spaces), and a longer one fails the whole change before anything
  is written. An unknown key or one bad value
  refuses the whole change (`--json`: `refused` lists each with what is allowed; for `network`
  also what the mod's own check refuses first). These are
  `cfg_get`'s rules, except that a value it would replace by the default or bring into range is
  refused instead, and that `cfg_get` does not enforce `step`. When the installed settings file
  cannot be read, only the goggles' own checks apply: they refuse an unknown key and store the
  rest as `cfg_get` would.
- `config` keys land in `/data/tinkerglass/config/<id>.conf` as `key=value` (`bool` →
  `1`/`0`), only those someone set. Read them with `host->cfg_get()` (or `host->cfg_get_many()`
  to read several keys from one config revision atomically): it returns the stored value
  checked against your `config` (an unknown choice or a bad number gives the default, numbers stay
  in range) or the default, so a mod needs no defaults or fallbacks of its own. It reads the file
  each time: call it when you use the value. Settings belong on the goggles (see architecture.md):
  the console renders this schema there; the web app shows it as a form too. On the goggles,
  `"live": true` saves the field immediately; other fields wait for Back or Apply. Only a changed
  non-live setting needs a UI reload. Export `void tg_mod_changed(int what)` to hear of changes: the
  loader calls it (on its watcher thread, a few hundred ms after the change) with
  `TG_CHANGED_CONFIG` for new settings and `TG_CHANGED_DATA` when a file in your data folder was
  added, replaced or removed (the Sounds and Background mods do). Stamps are taken before
  `tg_mod_init` so changes made during startup are not missed; a mod that writes its own config or
  data folder during `tg_mod_init` therefore receives one `tg_mod_changed` call right after start.
- A program with `"use": ["ui"]` gets the UI toolkit (`device/lib/ui/tg_ui.h`): it owns the
  screen and the buttons while open, draws into a canvas, and gets keys by name. Preview its
  screens on the PC: build it with `-DTG_HOST` (see `device/core/settings/test`), run it with
  `TG_UI_KEYS=OK,DOWN,…` and `TG_UI_DUMP=/tmp/f-%02d.ppm`. `tg_ui_set_palette()` swaps the
  16-role `tg_palette` (`device/sdk/tg_palette.h`), and `tg_ui_load_palette()` syncs it live from
  `<run>/ui/palette` (`tg_palette_file`) so the console and other `tg_ui` apps follow a theme mod.
  `tg_ui_open_canvas()` gives only the fonts and the canvas, no screen and no buttons: for a
  picture the program publishes itself, such as the overlay card (`tg_popup.h` frames in
  `$TG_RUN_ROOT/display/overlay`, shown while it holds `display/overlay.lock`).
  A theme can change shapes too: `tg_ui_set_style()` takes a `tg_style` (corner radii, bevelled
  edges, a band behind headings, check boxes, trackbars, a color for dialogs over a translucent
  card), and a version 2 palette file (`tg_style_file`) carries one after the palette. Colors have
  opacity: a popup shows the goggles' UI through a translucent card, a full-screen app draws it solid.
- Other SDK library for `use`: `nanopb` (protobuf runtime). `use` is for programs
  (`build.bins`); a preload cannot have it.
- A byte stream to a host client: `device/sdk/tg_stream.h`. The mod listens with
  `tg_stream_listen("<id>")` (on `run/<id>/stream.sock`) and takes each stream with
  `tg_stream_accept()`; a client opens it with `StreamOpen` on its connection (a panel with
  `stream.open({ pid })`, the pid `launch()` answered, so only that instance answers). Read what arrives without delay: a mod that stops reading loses the stream.
- `data` slots appear as uploads in the app and land in `/data/tinkerglass/data/<id>/<file>`.
- The More menu (on the Goggles N3, which has none, the main menu) shows only the core entries (tinkerglass, and entries a preload adds with the
  menu service). The console's Mods list has one row per mod with a page, in name order; a row only opens the page (a mod's
  switch shows its state there, but is changed only on the page). The page starts with the mod's `menu` entries
  by `priority` (lower = higher up), then its status card if it has a `page` block (below), its settings and
  its strings. `kind` says what an entry's row does:
  `app` (default) is a row with `›` that starts the program and closes the console (the program
  shows its own screen); `toggle` is a switch that starts the program and stays, on while the pid
  in the run-root file `state` (e.g. `my_mod/tool.pid`, the pid alone or `pid=` and `start=` lines from `tg_status_self`) lives.
  Both directions run the same program with the same `args`: it reads `state` itself, stops the
  running one when it is on, starts otherwise, and writes or removes `state` to match (the switch
  follows `state`, not the press);
  `action` is a button that starts the program; `hidden` is not listed (for launch requests from
  `tg` or the app).
- Menu entries start `mods/<id>/bin/<run>` with fork/exec (no shell), in their own session,
  without `LD_PRELOAD`, with `TG_MOD_ID`, `TG_RUN_DIR`, `TG_DATA_DIR`, `TG_CURRENT_DIR`, `TG_CONFIG_FILE` and
  `TG_RUN_ROOT` set, and `TG_LAUNCHED_BY`: `menu` for a press on the goggles (a tap in the More
  menu, or a row on a mod's page in the console), `request` for any other launch request (`tg dev open`, the
  control link's launch, `tgd`), so an app can tell a press on the goggles from a host's start.

## A mod's own contract

The platform contract (`contract/device.json`, generated into `tg_contract.h`) names what tgd, the
loader and the core modules use. Values only your mod uses (its file names, timeouts, a stock path
only it touches) go in `contract.json` next to `mod.json`, as blocks of named values
([schema](../contract/mod-contract.schema.json)):

```json
{
  "my_mod": { "state": "my_mod.state", "poll_ms": 250 },
  "limit": { "my_mod_frames": [1, 2, 4] }
}
```

`tg dev build` generates `gen/tg_<id>_contract.h` in the mod's directory from it, one
`#define TG_<BLOCK>_<KEY>` per value (an array also gets `_COUNT`), and adds `gen/` to the include
path of the mod's preload and programs; `#include "tg_<id>_contract.h"`. A name the platform header
already defines is an error, so a mod cannot shadow a platform value. Commit the generated header
(CI checks it is current); a build includes beta mods by default and omits alpha mods unless
given `--experimental` or `--only=<id>`. The build's dependency closure can still include an alpha
mod required by an included mod ([`modsForBuild`](../host/cli/src/build.ts)). TypeScript imports
the JSON. Keys starting with `$` are comments, and a string is printable ASCII. Another mod's
values are not yours to include: a mod that talks
to another copies the few values of that interface into its own contract and pins the other mod's
version in `requires`.

## Home

The tinkerglass console (core.settings) opens from More → tinkerglass (Goggles N3: tinkerglass in the main menu) or with the joystick pushed
left on the home screen (with nothing of DJI's open; core.display's `console_key` setting turns
that off), on the category rail: Home on first use, the last category thereafter. Home is read-only: status cards, rows from mods that declare `home`, devices
and viewers when present, and recent errors. OK on an error opens its line in Logs. Switches
belong on the mods' pages. The rail has a LIVE footer and Logs has a source pill per log.
core.display draws pills by DJI's own readouts. None of it knows a mod by name: a mod
gets each part by declaring it in `home` and writing a status file. The limits (`cards`, `mods`,
`devices`, `errors`, `footer`, `logs`, `sources`, `pills`, `peers`) and the glyph names are in
`contract/device.json` `home`.

```json
"home": {
  "order": 10,                 // place on Home, the footer and among the pills; lower first (default 500)
  "glyph": "display",          // signal router wifi cast display picture person devices fault settings
  "status": "status",          // the file in run/<id>/ the mod writes (default "status")
  "idle": "Off",               // the reading while there is no live status
  "hint": "Switch it on",      // the line under it
  "card": true,                // a card at the top of Home
  "footer": "Mine",            // a line in the rail's LIVE footer, with this label
  "pills": ["display", "person"],            // pills by DJI's readouts; these glyphs in grey while idle
  "logs": [{ "label": "Mine", "file": "my_tool.log" }]   // files in run/<id>/ for the Logs screen
}
```

A mod without `home` has no Home row. The row's label is the first menu entry that is not hidden
(else the mod's name). A mod shows once: the first `cards` mods with `card` get a card on top and no
row; the others (a card that did not fit too) are STATUS rows, and rows past `mods` collapse into
"N more mods".

The mod's page in the console shows the same reading as a card only when the mod asks for it with a
`page` block beside `home` (a mod whose status says why its switch failed wants it there; one whose
page is only settings does not):

```json
"page": {
  "status": true,              // the status card on the page; needs `home`, whose status file feeds it
  "idle": "Off",               // the reading while there is no live status (default: home's idle)
  "hint": "Switch it on"       // the line under it (default: home's hint)
}
```

The status file is `key=value` lines, written whole ([device/sdk/tg_status.h](../device/sdk/tg_status.h):
`tg_status_store` renames a temporary file over it) and only when it changes, since `run/` is on
flash. core.settings and core.display only read it:

| Key | |
|---|---|
| `pid`, `start` | the writer; the file counts only while that process lives (`start`: field 22 of its `/proc/<pid>/stat`, against a reused pid). Without `pid` it counts until it is removed, also in later sessions (`run/` is on flash and nothing clears it). Begin the file with `tg_status_self`'s lines: with `pid` alone, a later process that gets the same pid after a crash or power cut revives it |
| `tone` | `grey`, `green`, `amber`, `red` or `blue`: the dot, the card, the footer |
| `value`, `detail` | the reading and the line under it (card; row as `value · detail`) |
| `short` | the footer's word |
| `tag`, `glyph`, `level` | the card's chip, a glyph instead of the declared one, the signal glyph's bars (0 to 4) |
| `pill` | `<glyph> <tone> <count or -> [<level>]`, one line per declared pill, in order |
| `device`, `viewer` | `<address>\t<name>`: a device on a network the mod runs, someone watching (`<name>` then says how, e.g. `50 fps`); rows of the same address merge |

The log files are plain lines (`<number> <text>` drops the number) or tinkerglass.log's format;
lines with "error", "fail", "cannot" or "refus" count as errors, "warn", "weak", "stale" or "retry"
as warnings. [mods/template](../mods/template) declares a row and writes its status from the stock
UI; mods/pcdisplay writes one while its bridge serves a PC. The host tests in
`device/core/settings/test` run the console with fake mods that are on Home only by declaring it.

## Code inside dji_glasses

```c
#include "tg.h"
TG_MOD("my_mod");

__attribute__((visibility("default"))) int tg_mod_init(const tg_host *h) {   /* called once, in preload order */
    char v[8] = "";
    h->cfg_get(NULL, "enabled", v, sizeof v);     /* the default when it is not set */
    int on = v[0] == '1';
    TG_LOG(h, TG_INFO, "ready, enabled=%d", on);
    const tg_menu_api *menu = h->service_get(TG_SERVICE_MENU, TG_MENU_VERSION);
    /* menu->add(&(tg_menu_item){ ... .on_select = fn }) */
    return 0;                                  /* < 0: counts as failed, start unhealthy */
}
```

Rules:

- Everything happens in `tg_mod_init`; no constructors (their order is undefined).
- Export `tg_mod_init` (and `tg_mod_changed` if you define it) with
  `__attribute__((visibility("default")))`: libraries compile with `-fvisibility=hidden`.
  `TG_MOD` exports its own symbols. `tg dev build` refuses a library without `tg_mod_init`
  or `TG_MOD`'s symbols in its dynamic symbol table.
- Hooks run on the UI's threads: no blocking I/O, no sleeping, no locks the UI might hold.
- Interposed functions (`open`, `ioctl`, …) must also work in processes where `tg_mod_init` was
  never called: `dji_glasses`' children inherit `LD_PRELOAD`. Resolve the real function lazily.
- Mods interposing libc functions build with `"cflags": ["-U_FORTIFY_SOURCE"]`.
- Paths come from `h->path()`; never hard-code device paths.
- Log with `TG_LOG`; the log is shared, rate-limited and shown in the app.

Services: `menu` (`tg_menu_api`: add/remove entries with a callback) and `display`
(`tg_display_api`: frame count, GUI plane, whether the GUI is hidden). An app that shows its own
picture on a video plane takes the GUI lease: create and `flock(LOCK_EX)` the file
`$TG_RUN_ROOT/display/gui_hide` and keep it locked while showing (see the PC Display bridge).
Its one line is `<pid> [alpha=N] [keys=C,C...]`, rewritten in place (same length) when it changes:

- `alpha=0` (the default): the UI is hidden and gets no buttons; the app reads them itself.
- `alpha` 1–254: the UI is shown at that opacity, as a whole layer, over the app's picture.
  `alpha=255` shows it as the stock UI draws it: opaque controls, the app's picture through its
  transparent parts. In both cases its home picture is suppressed, and it gets the buttons, except the `keys` (Linux key codes, e.g. 28 OK, 158 Back)
  while it is not busy. `display/ui_busy` exists while the UI shows something that needs its
  buttons (its menu, a panel, a quick bar, a dialog); the app ignores its keys then too.

`display/gui_hidden` acknowledges: it appears once the lease is applied and reads `alpha=N`.

## Shared hardware: the hub

Hardware that has room for one user belongs to the hub (`core.hub`, a core process `tgd` runs
with every session), not to a mod. A program uses it as a client through
[`device/sdk/tg_hub.h`](../device/sdk/tg_hub.h) (header only; include it, link `-lm` if you
use `tg_hub_imu_ypr`). Today there is one topic, the head IMU (`TG_HUB_TOPIC_IMU`): the MCU's
attitude at 100 Hz as a unit quaternion, no drone needed.

```c
#include "tg_hub.h"

tg_hub_welcome w;
int st, fd = tg_hub_open("my_mod", &w, &st);        /* $TG_RUN_ROOT/hub/hub.sock, HELLO */
if (fd < 0) { /* tg_hub_strerror(st): no session, other protocol version, too many clients */ }
tg_hub_subscribe(fd, TG_HUB_TOPIC_IMU);              /* the first subscriber starts the MCU */
tg_hub_msg m;
while (running && tg_hub_recv(fd, &m, 100) >= 0) {  /* 1 = message, 0 = timeout, -1 = hub gone */
    if (m.hdr.type == TG_HUB_SAMPLE && m.hdr.topic == TG_HUB_TOPIC_IMU) {
        float yaw, pitch, roll;                      /* degrees: + right, + up, + right ear down */
        tg_hub_imu_ypr(&m.u.imu, &yaw, &pitch, &roll);
    } else if (m.hdr.type == TG_HUB_EVENT) { /* unavailable now / provider failed: it retries */ }
}
tg_hub_close(fd);                                    /* unsubscribes; the last one stops the MCU */
```

Rules:

- Subscribe only while you need the data, and keep reading: the hub never waits for a client;
  what you don't read in time is dropped for you (the gap in `m.hdr.seq` says how much).
- Closing the socket, also by crashing, unsubscribes. Never switch the MCU stream yourself:
  the hub owns it and stops it on every exit path (docs/architecture.md).
- `-1` from `tg_hub_recv` means the hub went away (it is restarted by `tgd`): open again after
  a second. One connection per thread.
- Yaw drifts and has no fixed zero: use it relative to a moment you choose. Pitch and roll are
  gravity-referenced.
- Clients started from the ADB shell (`su`) reach the hub's socket: sessions run permissive.
- Recovery by hand: `tinkerglass_hub -Z` sends the MCU stop unless a hub runs (`-f` forces it).

New providers (screen grant, buttons) come through this repository as part of
`core.hub` (`device/core/hub/hub.h`); their topics will appear in `tg_hub.h`.

## Test

```sh
pnpm tg dev build --only=my_mod      # compile, ELF dependency check, size budget
pnpm tg dev check my_mod             # static N3 compatibility check (manifest, source, built ELF with --release)
pnpm tg dev push my_mod              # RAM install on G3 (ask before running on someone's goggles; N3 has no RAM try)
tg logs -f --mod=my_mod
```
