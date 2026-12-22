# Mod proxy

Machine-readable API: [OpenAPI 3.1 JSON](../contract/mod-proxy.openapi.json). Set the server URL to include any deployment prefix.

A pull-through cache and CORS proxy for GitHub mod releases. The web app and CLI share its catalog,
including repository releases, mod manifests, variant digests, download counts, stars and attestations.

The proxy does not authenticate catalog or archive readers and does not verify publisher signatures.
Install clients validate archive contents and verify GitHub Actions attestations locally, trusting only builds in
the `tinkerglass-org` organization and attestations by the maintainers (see [mods](mods.md)); the proxy checks
attestation structure and subject digest only.

It fetches releases only from GitHub repositories with the `tinkerglass-mod` topic and serves only complete, valid mod
releases. Before each upstream release lookup (including blob recovery), it checks the repository's topics; missing topics
give HTTP 422 with instructions to add the topic in GitHub's About settings, without fetching or caching release assets.
Already cached archives remain available offline. The topic is an opt-in label, not authentication or publisher verification.

## Running

```sh
tg mod proxy [--proxy-port=8787] [--host=127.0.0.1] [--proxy-dir=<dir>] [--proxy-config=<file>]
node host/proxy/src/main.ts [--port=8787] [--host=127.0.0.1] [--dir=<dir>] [--config=<file>] [--prefix=<path>]
```

- `tg web --local-proxy` runs one with the dev server (same `--proxy-*` options); plain `tg web` starts none and
  passes the public proxy's URL, `public_url` in [`contract/mod-proxy.json`](../contract/mod-proxy.json), as
  `VITE_TG_MOD_PROXY`.
- Prints `mod proxy at <url>/repos`. SIGINT/SIGTERM cancel outstanding upstream requests, close open
  connections (a stalled download does not delay exit), drain the refresh and exit 0.
- `tg mod fetch` and `tg mod list` use a short-lived proxy by default. `--mod-proxy=<url>` points
  them at a running proxy instead.
- Default dir: `$XDG_CACHE_HOME/tinkerglass/mods` (unset or relative: `~/.cache/tinkerglass/mods`).
- Binds loopback by default. The proxy has no client authentication. Anyone who can reach it can announce arbitrary
  repository paths, trigger metadata lookups and fetches for topic-tagged repositories using configured GitHub tokens,
  and list or download cached private releases those tokens can read. Startup logs a warning when GitHub tokens are
  configured. Keep a token-enabled proxy on a trusted network; do not expose it publicly if private releases must remain private.
- `--prefix` serves under a path; everything else is a 404 JSON.
- In code: `serveProxy()` (`host/proxy/src/server.ts`) over HTTP, or `createProxy()` and `handle(Request)` for tests. `fetch`,
  clock, env and log are injectable.

## HTTP API

Proxy responses have CORS headers (origin `*`; methods `GET, HEAD, POST, DELETE, OPTIONS`; allowed request headers `accept`,
`content-type`, `authorization`, `if-none-match`; exposed `content-length, etag, x-mod-tag, x-mod-sha256,
x-mod-release-id, x-mod-asset-id, retry-after`); `OPTIONS` answers 204. Successful metadata GET/HEAD responses use
`cache-control: public, max-age=0, s-maxage=60, must-revalidate`: browsers revalidate; shared caches may reuse for 60
seconds. Health, errors, announcements, uploads and preflight responses use `cache-control: no-store`; errors are
`{ "error": msg }`.

`<forge>` is the host. `<path>` is owner plus repository. The literal segment `-` ends it, so any repository name is
unambiguous. Routes remain host-keyed so other adapters can be added later; only `github.com` is supported now.
`<tag>` is a stable SemVer tag (optional `v`, at most 64 characters). `latest` is not accepted as a tag.
Tagged announcements require a tag in the release path; latest announcements use the separate `/-/latest` route.
The former `POST /repos/<forge>/<path>[?tag=<tag>]` is removed.

| Route | Result |
|---|---|
| `GET /repos` | `RepoList`: `{ repos: Repo[] }`, sorted by URL |
| `GET /repos/<forge>/<path>` | one `Repo`; 404 if never seen (no forge contact) |
| `DELETE /repos/<forge>/<path>` | delete repository and its releases (needs `cache:delete`) |
| `POST /repos/<forge>/<path>/-/releases/<tag>` | announce: fetch, verify and cache the entire release; returns the `Repo` |
| `POST /repos/<forge>/<path>/-/latest` | resolve and announce the forge's latest stable release using proxy credentials; returns `{ tag, repo }` |
| `DELETE /repos/<forge>/<path>/-/releases/<tag>` | delete release and descendants (needs `cache:delete`) |
| `GET /repos/<forge>/<path>/-/stars` | `{ stars: number \| null }`; cached GitHub stars |
| `GET /repos/<forge>/<path>/-/mods/<mod-id>/downloads` | `{ downloads: number }`; sum across releases and variants |
| `GET\|HEAD /repos/<forge>/<path>/-/releases` | `{ releases: Release[] }` |
| `GET\|HEAD /repos/<forge>/<path>/-/releases/<tag>/mods` | `{ mods: { [mod-id]: Variant[] } }` |
| `GET /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/downloads` | `{ downloads: number }`; sum across variants |
| `DELETE /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>` | delete mod and variants from release (needs `cache:delete`) |
| `GET\|HEAD /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants` | `{ variants: Variant[] }` |
| `GET\|HEAD /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants/<sha256>/images/<index>` | screenshot at zero-based `manifest.images` index for that variant |
| `DELETE /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants/<sha256>` | delete variant (needs `cache:delete`) |
| `POST /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants/<sha256>/yank` | set or update variant yank (needs `yanks:write`) |
| `DELETE /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants/<sha256>/yank` | clear variant yank (needs `yanks:write`) |
| `GET\|HEAD /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants/<sha256>/archive` | the selected zip |
| `GET /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants/<sha256>/attestations` | stored bundles for a cached variant |
| `POST /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants/<sha256>/attestations` | add bundles (needs admin JWT) |
| `DELETE /repos/<forge>/<path>/-/releases/<tag>/mods/<mod-id>/variants/<sha256>/attestations[?log-index=<n>]` | delete all bundles and lookup status for the digest, or only the bundles with Rekor log index `n` (needs `cache:delete`; 404 if none match) |
| `GET /health` | `{ "status": "ok" }` |

The three listing routes read the cache only, including yanked variants. An unknown repository, tag or mod ID returns 404; HEAD has the same status and
headers as GET, without a body.

Stars and download counts are also cache-only. Stars are null until a valid GitHub count is recorded.
Mod downloads sum all variants for that repository and mod ID, including yanked variants, across all cached releases or
for one tag. Unknown repositories, tags and mods return 404.

Archive responses carry `application/zip`, `etag: "sha256-<digest>"` (`If-None-Match` gives 304), `x-mod-tag` (the
tag), `x-mod-sha256`, `x-mod-release-id`, `x-mod-asset-id`,
`cache-control: public, max-age=0, s-maxage=300, must-revalidate` and, except on 304, `content-length`.
Every origin GET 200 counts as a download. Counts exclude CDN cache hits, GitHub downloads and downloads through other
proxies; they are not total client downloads. Screenshot image GET/HEAD requests are cache-only and use
`.../releases/<tag>/mods/<mod-id>/variants/<sha256>/images/<index>`, where index is zero-based in that variant's
`manifest.images`. Responses include
the image content type, size, SHA-256 ETag and the same cache policy; matching `If-None-Match` returns 304.

| Status | Cause |
|---|---|
| 400 | bad path, tag or body; nested owner; `/` inside a decoded segment |
| 401 | upload, deletion or yank change without a valid token or required scope |
| 404 | unsupported host; unknown repository, release, mod or digest; admin operations disabled |
| 405 | method not allowed |
| 410 | yanked |
| 413 | archive, upload or attestation bundle over the limit |
| 422 | repository missing the `tinkerglass-mod` topic; not a valid mod release; invalid bundle |
| 429 | per-IP upstream request limit reached and nothing cached to serve instead; `Retry-After` gives seconds until retry |
| 502 | release changed upstream; GitHub returned a different tag; GitHub unreachable and nothing cached |

### Data

- **Repo:** repository `url`, `releases[]` (newest first).
- **Release:** `tag`, `releaseId`, `mods` (an object mapping manifest mod IDs to arrays of variants).
- **Variant:** `assetId`, `sha256`, `size`, `manifest` (the archive's `mod.json`), `yanked?`.
  Variants are sorted by digest. Downloads and attestations are available from their separate routes.
- **Images:** stored per variant and release, addressed by that variant's zero-based `manifest.images` index.
- **Attestation set:** `{ sha256, bundles: [...], githubIds: [...], github: { checkedAt, error? } | null }`; `github` is null until a GitHub
  lookup ran. `githubIds[i]` is GitHub's attestation id for `bundles[i]` (taken from the bundle URL, so null for uploads and
  bundles stored before it was recorded; a later announce fills it in), the page is `https://github.com/<owner>/<repo>/attestations/<id>`.

For example, one entry in `releases` can contain:

```json
{
  "tag": "v1.0.0",
  "releaseId": 123,
  "mods": {
    "background": [
      {
        "assetId": 456,
        "sha256": "<64 lowercase hex characters>",
        "size": 1024,
        "manifest": { "id": "background", "version": "1.0.0", "platforms": { "zv902": "1.0.1600" } }
      }
    ]
  }
}
```

The actual manifest is complete. A client chooses a compatible entry and requests its exact mod ID and digest;
the proxy does not select variants or verify that the requesting device is compatible.

## Releases

- A release has 1–32 matching assets: `tinkerglass-mod.zip` or `tinkerglass-mod-*.zip`. Other assets are ignored.
  Filenames identify candidates only; the manifest supplies the mod ID, and the archive SHA-256 distinguishes variants.
  Duplicate mod ID and digest pairs are rejected. Mod versions must all match the tag, optionally without `v`.
- All matching archives are validated like an install before the release appears in the catalog.
  One invalid archive rejects the whole release. Processing is sequential; an interrupted or failed admission can leave
  unreferenced content-addressed blobs, which are not catalog entries.
- Size: rejected if the GitHub-reported size exceeds `maxArchiveBytes`, enforced while streaming, and checked against the
  reported size and digest when present. Cache hits obey the current limit. Upstream JSON is limited to 2 MiB.
- Identity pin: per tag, the complete set of archive digests and sizes does not change. A mismatch is a 502. If GitHub
  recreated the release (new release and asset IDs, same digests), the pin and the cached IDs are updated; the IDs are
  hints. Without a GitHub-reported digest the IDs must match and the archive is downloaded again to compare; if that
  download fails transiently, the cached archive is served.
- Repository moves are rejected; select the new repository explicitly.
- Prereleases and drafts are rejected.
- Yanked variants answer 410 and stay listed, marked. Announcement still indexes the release.

## Storage and caching

- `<dir>/db.sqlite` (WAL): metadata. `<dir>/sha256/<digest>`: archives and screenshot images. `<dir>/bundles/<id>`: bundles (id is the SHA-256 of
  the canonical JSON). Blobs are immutable, written as temp file plus rename.
- Image metadata is keyed by repository, release tag, mod ID, variant digest and image index. Removing a variant removes
  its image references; content-addressed blobs remain while any cached archive or release image references them.
- Cached archives stream from disk with HTTP backpressure. Digest checks stream asynchronously and are reused while
  device, inode, size, mtime and ctime stay unchanged. A missing or corrupt blob is logged and downloaded again, and must
  match the recorded digest. New upstream archives are still buffered for release validation.
- Each explicitly requested or announced tag is cached independently and remains in `releases[]`; the proxy does not
  enumerate a repository's historical releases. If its mod ID or digest is absent, archive requests return 404.
- Concurrent identical resolves (an archive request and an announcement of the same tag included), downloads and
  lookups share one operation.
- If the forge fails and the release is cached, the cache is served.

### CDN

Successful metadata GET/HEAD responses are eligible for shared caching for 60 seconds. Repository, release, mod and
variant listings can change when releases are added or yanks change through the admin API; stars, downloads and attestations
also change. A CDN can therefore serve these values up to 60 seconds stale. Health, errors, announcements, uploads and
preflights remain `no-store`. Metadata responses have no ETags; expiration triggers a full origin response.

Configure the CDN to cache GET/HEAD archive, image and metadata URLs and respect origin cache headers, including `s-maxage`
and `no-store`; do not override error TTLs or cache POSTs. Configure Cloudflare cache eligibility for these routes if
needed: its default extension-based rules do not identify extensionless archive or JSON URLs as cacheable. Keep the
full URL, including the query string, in the cache key. Verify actual cache hits and revalidation on the deployed CDN.
Browsers must revalidate metadata immediately; shared caches may reuse metadata for 60 seconds. Archives may be reused
for 300 seconds, then must revalidate.
The same cache headers and ETag apply to 200, HEAD and 304 responses.

Yanking a variant at the origin does not invalidate fresh CDN copies. Purge all cached URL variants for the archive
when yanking or replacing the cache database; without a purge, a compliant shared cache can serve it until its 300-second
freshness expires. Check CDN rules for longer TTLs or stale serving, which can extend that window. The proxy has no
CDN purge integration. A public CDN exposes every cached archive it can reach, including private releases fetched with
configured GitHub tokens.

## GitHub

The API is `https://api.github.com`. Authentication uses `Authorization: Bearer`.

- HTTPS only, no URL credentials, at most 5 manual redirects, 60 s deadline per request including the body.
- Fetches and redirects are limited to GitHub/API origins and GitHub release-asset origins.
- Tokens go only to GitHub site and API origins; redirect targets are fetched without auth.
- Tokens come from `TG_PROXY_TOKEN_GITHUB_COM` or `GITHUB_TOKEN`, in that order. They are never logged or returned.

## Configuration

A JSON object read once at startup. Unknown keys are rejected; all keys are optional. Yank state is stored in the cache
database per variant and changed through the admin API; `yanked` is not a configuration key.

| Key | Default |
|---|---|
| `refreshSeconds` | 3600; integer from 0 to 2147483 seconds between star refreshes, 0 turns the refresh off |
| `maxArchiveBytes` | `device.limits.ram_bytes` (also the maximum) |
| `adminPublicKey` | unset disables cache deletes, yank changes and token uploads (404), not uploads of verifying bundles; Ed25519 public key PEM; `TG_PROXY_ADMIN_PUBLIC_KEY` or `TG_PROXY_ADMIN_PUBLIC_KEY_FILE` (path to the PEM) also work, not both |
| `requestsPerMinute` | 5; positive integer, per client IP |
| `trustedProxies` | `[]`; exact IP addresses allowed to supply `CF-Connecting-IP` |
| `discordWebhookUrl` | unset posts nothing; a `https://discord.com/api/webhooks/<id>/<token>` URL (`discordapp.com`, `ptb.` and `canary.` hosts too); `TG_PROXY_DISCORD_WEBHOOK_URL` also works, the config key wins |

### Discord announcements

With `discordWebhookUrl` set, the proxy posts one embed per mod to the channel:

- a mod ID seen for the first time in a repository (`owner/repo`, mod ID);
- a new version (release tag) of a mod the repository already had;
- a mod that was untrusted and became trusted because an attestation was added (uploaded or found upstream). The
  trust rules are the client's (`isTrusted`: built by the tinkerglass organization, or attested by a maintainer).

Each announcement is posted after the release is cached, so a repeated announcement of the same release is silent. A
trust change is announced once per variant, by the attestation upload or lookup that caused it. A new release carries
its own trust and is not announced a second time, but other cached releases of the same archive that this attestation
made trusted are.

Only repositories that anonymous GitHub requests can read are announced, so a token that reaches a private repository
does not leak it to the channel. Posts are sequential, retried once after a Discord rate limit (`retry-after` up to
10 s) and never fail the request; failures are logged without the URL, which is a secret. At most 50 announcements wait
for delivery and those older than 10 minutes are dropped, so announcements made while the webhook is down or slow are
not posted later.

### Admin tokens

Attestation uploads, cache deletions and yank changes require admin authorization. Generate an Ed25519 key pair; keep
the private key on the operator's machine and configure only the public key on the proxy:

```sh
umask 077
openssl genpkey -algorithm Ed25519 -out admin-private.pem
openssl pkey -in admin-private.pem -pubout -out admin-public.pem
```

Set `adminPublicKey` to the public PEM in the proxy config, or set `TG_PROXY_ADMIN_PUBLIC_KEY` to its PEM contents, or `TG_PROXY_ADMIN_PUBLIC_KEY_FILE` to the PEM file's path.
Create a JWT with `tg mod proxy token --key=admin-private.pem`; tokens expire after one hour by default.
`--expires-in=<seconds>` can shorten the lifetime (1–3600 seconds). Tokens use issuer and audience
`tinkerglass-mod-proxy`; default scope is `attestations:write`. Use `--scope=cache:delete` for deletion-only tokens,
or `--scope=yanks:write` for yank changes. Comma-separate multiple scopes, for example
`--scope=attestations:write,cache:delete,yanks:write`. Cache and attestation DELETE routes use the shared
`cache:delete` scope. Yank routes use `yanks:write` for both POST and DELETE; POST sets or updates a reason
(optional JSON body `{ "reason": "..." }`, defaults to
`yanked`) and DELETE clears it. Missing variants or yanks return 404; successful updates return 200 or 204.
Parent cache deletions cascade; digest blobs, bundles and lookup status remain while any cached variant references
the digest. Deleting attestations clears every bundle and lookup status for that digest, shared across variants;
with `--log-index` (the Rekor log index shown on the attestation card) only the matching bundles go and the lookup
status stays, so a bundle that GitHub also serves can come back with the next lookup.
Treat the printed token as a secret. Never copy the private key to the proxy. Remove legacy `uploadToken` and
`TG_PROXY_UPLOAD_TOKEN` settings; the old config key is rejected and the old environment variable now fails proxy startup.

The CLI can run every admin operation directly using either a private key or an existing JWT:
Set `SHA256` to the lowercase 64-character artifact digest before running commands that need it.

```sh
# Set SHA256 to the lowercase 64-character artifact digest.
tg mod proxy yank add --key=admin-private.pem --url=https://proxy.example \
  --repo=owner/repo --tag=v1.2.3 --mod=example --sha256="$SHA256" --reason="superseded"
tg mod proxy yank remove --token="$TG_PROXY_ADMIN_TOKEN" --url=https://proxy.example \
  --repo=owner/repo --tag=v1.2.3 --mod=example --sha256="$SHA256"
tg mod proxy attestation add --key=admin-private.pem --url=https://proxy.example \
  --repo=owner/repo --tag=v1.2.3 --mod=example --sha256="$SHA256" --bundle=bundle.json
tg mod proxy attestation remove --token="$TG_PROXY_ADMIN_TOKEN" --url=https://proxy.example \
  --repo=owner/repo --tag=v1.2.3 --mod=example --sha256="$SHA256" [--log-index=123456]
tg mod proxy drop repo --token="$TG_PROXY_ADMIN_TOKEN" --url=https://proxy.example --repo=owner/repo
tg mod proxy drop release --token="$TG_PROXY_ADMIN_TOKEN" --url=https://proxy.example \
  --repo=owner/repo --tag=v1.2.3
tg mod proxy drop mod --token="$TG_PROXY_ADMIN_TOKEN" --url=https://proxy.example \
  --repo=owner/repo --tag=v1.2.3 --mod=example
tg mod proxy drop variant --token="$TG_PROXY_ADMIN_TOKEN" --url=https://proxy.example \
  --repo=owner/repo --tag=v1.2.3 --mod=example --sha256="$SHA256"
```

`--url` is the proxy base URL, including any deployment prefix; it defaults to the public proxy (`public_url` in `contract/mod-proxy.json`). Key-based commands create an in-memory JWT with only
the operation's required scope and a 60-second lifetime. Attestation removal clears all bundles and lookup status for
the digest; cache drops cascade to descendants.

### Migrating old yanks

The archive API and catalog are breaking changes. Existing cache databases migrate automatically, preserving
download counts and blobs. Back up the cache before upgrading; old proxy versions cannot use the migrated database.
The `yanked` config key is rejected at startup and existing rules are not imported. Recreate each desired yank
manually after its variant is cached. Use the repository catalog (`releases[].tag` and
`releases[].mods[modId][].sha256`) to identify variants. Create a token with `yanks:write`, then POST to the variant's
`/yank` route with the reason. Old broad rules must be resolved to their intended variants manually. Database v3
adds a nullable yank reason to each cached variant; database v4 preserves the full upstream asset pin when cached
variants are deleted; database v5 makes failed archive cleanup retryable; database v6 invalidates in-flight attestation
lookups across proxy processes; database v7 tracks release-scoped images; database v8 tracks variant-scoped images.
Migration copies each v7 release image set to every cached variant of that mod and release.

### Rate limiting and Cloudflare Tunnel

The HTTP server permits five upstream-triggering requests per client IP per 60-second window.
Announcements always count; archive requests count when they need an upstream release lookup or blob recovery.
A request counts once even if it needs both. Failed upstream requests also count. Cache-only reads, catalog and attestation
reads, health checks and CORS preflights do not count. Background star refresh is independent of visitor requests.
Excess requests receive HTTP 429 with an actionable error and `Retry-After`; they make no upstream request. An archive
request for a cached tag remains available unless blob recovery needs an upstream request.
Counters are per process, reset on restart, expire automatically, and track at most 10,000 IPs. At capacity, new IPs
receive 429 rather than evicting active counters.

By default the socket peer identifies the client; forwarded headers are ignored. For a `cloudflared` tunnel connecting
to the proxy on the same host, use:

```json
{
  "requestsPerMinute": 5,
  "trustedProxies": ["127.0.0.1", "::1"]
}
```

Only peers listed in `trustedProxies` may supply `CF-Connecting-IP`; malformed values are rejected.
`X-Forwarded-For` is never trusted. Keep the proxy bound to loopback and have the tunnel forward to it.
If the tunnel runs on another host or container, list its actual socket peer IP instead; do not trust arbitrary clients.
In-process `handle(Request, remoteAddress)` callers must supply the actual peer IP to enable this limit.
This is not authentication, a disk quota, or a global GitHub API quota.

## Refresh

Every `refreshSeconds`, the proxy updates stars for cached repositories in the background. Failures are logged and
retried next cycle, retaining the last value. Each release lookup also saves the star count from the repository object
it fetches for the topic check, so a new mod has stars right away. The proxy does not search for repositories; announce them explicitly.

## Attestations

- Bundles belong to an artifact digest and are shared by every variant with it. Duplicates (canonical hash) are stored once.
- Every bundle, fetched or uploaded, must have a basic Sigstore bundle shape and a subject digest equal to the artifact
  digest. There is no signature, certificate or identity check: acceptance means "attests this digest".
- A GitHub lookup asks for the repository's attestations and for those of each maintainer account listed in
  `contract/mod-proxy.json` (`GET /users/<user>/attestations/sha256:<digest>`), since a maintainer can vouch for an archive
  from a repository of their own. A 404 means none; any other failure fails the whole lookup, which is then recorded and retried.
- Automatic GitHub lookups only add bundles; empty results, errors and 404 never remove existing bundles. Admin
  `DELETE` explicitly clears all bundles and lookup status for a digest.
- The attestation route requires the exact cached repository, tag, mod ID and digest;
  reads and uploads do not contact the forge. Reads include yanked variants.
- `GET .../attestations?after=` returns one bundle and a `next` cursor; repeat with that cursor until `next` is null.
  Without `after`, the endpoint returns the whole set.
- **GitHub fetch** runs on first cache of a digest and on announce. The first uncached archive request can trigger this
  lookup and waits for it; cache-hit archive requests and listings do not. It reads inline bundles and expiring
  `bundle_url`s (downloaded immediately, without a token), with at most 1 MiB of bundles per lookup.
  URL-only bundles must be HTTPS `.json.sn` files on
  `tmaproduction.blob.core.windows.net`; they use raw Snappy block encoding. Compressed and expanded data are each limited
  to 1 MiB. Exceeding a limit, or a pagination loop, fails the whole lookup with nothing stored.
  `github.checkedAt` (and `error`) is recorded, and a failure never blocks serving the archive.
- **Upload:** `POST .../attestations`. Without an `Authorization` header it needs no token: every bundle must verify against
  the Sigstore public-good root for the digest (422 otherwise), at most 8 bundles per request (413). With
  `Authorization: Bearer <JWT>` (scope `attestations:write`) bundles are stored on structure and subject digest alone, which
  also admits bundles of other Sigstore instances; a token that is sent must be valid (401). The addressed variant must be
  cached (404), and at least one cached variant sharing its digest must not be yanked (410). The body is one bundle or an
  array, at most 1 MiB (413). All-or-nothing. Idempotent. Returns the attestation set. Whether a mod is trusted is decided by
  its readers, not by who uploaded a bundle. Deleting still needs `cache:delete`.

## Security

- Non-mod content is rejected before caching; storage is content-addressed with a digest recheck on read.
- Blob names are hex digests only; path segments are validated.
- Logs go to stderr, one line per event, without secrets.

## Tests

`host/proxy/test/` (proxy, GitHub adapter, Snappy) and `host/cli/test/mod-proxy.test.ts` (`tg mod proxy`, `tg web`'s
proxy options, the dev server plugin); run with `pnpm test`.
