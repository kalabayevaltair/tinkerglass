import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { isStableTag, readModRelease } from "../../core/src/mod/release.ts";
import { modImageType } from "../../core/src/mod/manifest.ts";
import type { ModSource } from "../../core/src/mod/source.ts";
import { parseAttestationBundle } from "../../core/src/mod/attestation.ts";
import { verifyAttestation } from "../../core/src/sigstore.ts";
import {
  assessBundle, githubMaintainers, isTrusted, NO_TRUST, TRUST_POLICY, trustSummary, type ModTrust, type TrustPolicy,
} from "../../core/src/mod/trust.ts";
import { bundleId, canonicalJson, logIndexes, MAX_BUNDLE_BYTES } from "./attest.ts";
import { defaultDir, parseConfig, readConfigFile, type ProxyConfig } from "./config.ts";
import { attestationsOf, GITHUB_HOST, makeForge, type Forge, type ForgeAsset, type ForgeRelease } from "./forge.ts";
import { ProxyError } from "./http.ts";
import { discordNotifier, type AnnouncementKind } from "./notify.ts";
import { RateLimitError, RateLimiter } from "./rate-limit.ts";
import {
  ATTESTATIONS_WRITE_SCOPE, CACHE_DELETE_SCOPE, YANKS_WRITE_SCOPE, readAdminPublicKey, verifyAdminToken,
  type AdminTokenScope,
} from "./admin-auth.ts";
import { sha256, Store, type ReleasePinRow, type ReleaseRow } from "./store.ts";

const MAX_ANONYMOUS_BUNDLES = 8;
const MAX_ANONYMOUS_ATTESTATIONS_PER_DIGEST = 32;

export interface ProxyOptions {
  dir?: string;
  config?: unknown;
  configFile?: string;
  prefix?: string;
  fetch?: typeof fetch;
  now?: () => number;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  /** run the background refresh (default); false for one-shot use */
  refresh?: boolean;
  /** per upstream request deadline */
  timeoutMs?: number;
  /** verifies a bundle uploaded without an admin token (default: Sigstore verification against the public-good root) */
  verifyUpload?: typeof verifyAttestation;
  /** GitHub users whose attestations are stored with every archive, and who make a mod trusted (default: the contract's maintainers) */
  maintainers?: readonly string[];
}

export interface Proxy {
  handle(request: Request, remoteAddress?: string): Promise<Response>;
  refresh(): Promise<void>;
  close(): Promise<void>;
  readonly dir: string;
}

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const MOD_ID = /^[a-z][a-z0-9_]{1,31}$/;
const MAX_YANK_BODY_BYTES = 4096;

interface Ref { host: string; path: string; key: string; url: string; forge: Forge; source: ModSource; }

function checkTag(tag: string): string {
  if (!isStableTag(tag)) throw new ProxyError(400, "invalid release tag");
  return tag;
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

const LOG_INDEX = /^(0|[1-9]\d{0,15})$/;

function deletedResponse(): Response {
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

const METADATA_CACHE_CONTROL = "public, max-age=0, s-maxage=60, must-revalidate";

function metadataResponse(body: unknown): Response {
  return jsonResponse(200, body, { "cache-control": METADATA_CACHE_CONTROL });
}

async function readLimited(request: Request, max: number): Promise<Uint8Array> {
  const length = request.headers.get("content-length");
  if (length && /^\d+$/.test(length) && Number(length) > max) throw new ProxyError(413, "request body too large");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { reader.releaseLock(); throw new ProxyError(413, "request body too large"); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function createProxy(options: ProxyOptions = {}): Proxy {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const config: ProxyConfig = parseConfig(
    options.config ?? (options.configFile ? readConfigFile(options.configFile) : undefined), env);
  const adminPublicKey = config.adminPublicKey === undefined ? undefined : readAdminPublicKey(config.adminPublicKey);
  const rateLimiter = new RateLimiter(config.requestsPerMinute, config.trustedProxies, now);
  const prefix = (options.prefix ?? "").replace(/\/+$/, "");
  if (prefix && !/^\/[^?#]*$/.test(prefix)) throw new Error("--prefix must be an absolute path");
  const dir = options.dir ?? defaultDir(env);
  const store = new Store(dir);
  const maintainers = options.maintainers ?? githubMaintainers(TRUST_POLICY);
  const verifyUpload = options.verifyUpload ?? verifyAttestation;
  const master = new AbortController();
  const forge = makeForge({ fetch: options.fetch ?? fetch, signal: master.signal, timeoutMs: options.timeoutMs ?? 60_000, env });
  if (env.TG_PROXY_TOKEN_GITHUB_COM || env.GITHUB_TOKEN)
    log("warning: forge tokens configured; releases they can read may be exposed to anyone who can reach this unauthenticated proxy");
  const policy: TrustPolicy = { org: TRUST_POLICY.org, maintainers: options.maintainers ?? TRUST_POLICY.maintainers };
  const notifier = config.discordWebhookUrl === undefined ? undefined
    : discordNotifier({ url: config.discordWebhookUrl, fetch: options.fetch ?? fetch, now, log });
  const flights = new Map<string, Promise<unknown>>();
  let closed = false;

  function flight<T>(key: string, run: () => Promise<T>): Promise<T> {
    const running = flights.get(key);
    if (running) return running as Promise<T>;
    const promise = run().finally(() => flights.delete(key));
    flights.set(key, promise);
    return promise;
  }

  function makeRef(host: string, segments: string[]): Ref {
    if (host !== GITHUB_HOST) throw new ProxyError(404, `unsupported host ${host}`);
    if (segments.length < 2) throw new ProxyError(400, "expected owner and repository");
    if (segments.length > 2) throw new ProxyError(400, `${host} has no nested owners`);
    if (!segments.every((s) => SEGMENT.test(s) && !s.includes(".."))) throw new ProxyError(400, "invalid repository path");
    const path = segments.join("/").toLowerCase();
    return {
      host, path, key: `${host}/${path}`, url: `https://${host}/${path}`, forge,
      source: { owner: path.slice(0, path.lastIndexOf("/")), repo: path.slice(path.lastIndexOf("/") + 1), url: `https://${host}/${path}` },
    };
  }

  /** Pair each pin with its upstream asset; ids may change when a release is recreated, content may not. */
  function pinned(rows: ReleasePinRow[], fr: ForgeRelease): { row: ReleasePinRow; asset: ForgeAsset }[] {
    if (rows.length !== fr.assets.length) throw new ProxyError(502, "release changed upstream");
    const used = new Set<ForgeAsset>();
    return rows.map((row) => {
      const asset = fr.assets.find((a) => !used.has(a) && (a.sha256 !== undefined
        ? a.sha256 === row.sha256
        : a.assetId === row.asset_id && fr.releaseId === row.release_id));
      if (!asset || (asset.size !== undefined && asset.size !== row.size)) throw new ProxyError(502, "release changed upstream");
      used.add(asset);
      return { row, asset };
    });
  }

  function repin(ref: Ref, fr: ForgeRelease, pairs: { row: ReleasePinRow; asset: ForgeAsset }[]) {
    if (pairs.every(({ row, asset }) => row.release_id === fr.releaseId && row.asset_id === asset.assetId)) return;
    try {
      store.repin(ref.key, fr.tag, fr.releaseId, pairs.map(({ row, asset }) => [row.asset_id, asset.assetId]));
      log(`release ${ref.key}@${fr.tag} was recreated upstream with identical archives; ids updated`);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "stale repin mapping") throw error;
      log(`release ${ref.key}@${fr.tag} pins changed concurrently; keeping newer ids`);
    }
  }

  async function download(ref: Ref, asset: ForgeAsset): Promise<Uint8Array> {
    const res = await ref.forge.get(asset.download, "application/octet-stream", config.maxArchiveBytes, 413);
    if (res.status !== 200) throw new ProxyError(502, "forge could not provide the archive", res.status >= 500);
    return res.body;
  }

  /** a variant of a cached release, with its repository's URL */
  type Owner = Pick<ReleaseRow, "mod" | "tag" | "mod_id" | "sha256" | "manifest"> & { url: string };
  const ownerKey = (o: Pick<ReleaseRow, "mod" | "tag" | "mod_id" | "sha256">) => `${o.mod}@${o.tag}/${o.mod_id}/${o.sha256}`;

  async function trustOf(o: Owner): Promise<ModTrust> {
    const trust = { ...NO_TRUST };
    const path = o.mod.slice(GITHUB_HOST.length + 1);
    const source: ModSource = { owner: path.slice(0, path.lastIndexOf("/")), repo: path.slice(path.lastIndexOf("/") + 1), url: o.url };
    for (const id of store.bundleIds(o.sha256)) {
      try {
        const { roles } = await assessBundle(store.readBundle(id), source, o.tag, o.sha256, policy, verifyUpload);
        for (const role of roles) trust[role] = true;
      } catch (error) { log(`trust ${ownerKey(o)}: ${error instanceof Error ? error.message : error}`); }
    }
    return trust;
  }

  const liveOwners = (digest: string) => store.releasesByDigest(digest, GITHUB_HOST).filter((o) => o.yanked === null);

  async function announce(kind: AnnouncementKind, o: Owner, trust: ModTrust) {
    if (!notifier) return;
    const repo = o.mod.slice(GITHUB_HOST.length + 1);
    // the channel may have a wider audience than whoever the proxy's token lets read a private repository
    if (!(await forge.isPublic(repo).catch(() => false))) {
      log(`discord: not announcing ${ownerKey(o)}; the repository is not known to be public`);
      return;
    }
    const manifest = JSON.parse(o.manifest) as { name?: string; summary?: string };
    notifier.send({
      kind, repo, url: `${o.url}/releases/tag/${encodeURIComponent(o.tag)}`, modId: o.mod_id, tag: o.tag,
      name: manifest.name ?? o.mod_id, ...(manifest.summary ? { summary: manifest.summary } : {}), trust: trustSummary(trust),
    });
  }

  const digestLocks = new Map<string, Promise<unknown>>();
  /** One at a time per digest: a trust change is only attributable to the write between its two assessments. */
  function locked<T>(digest: string, run: () => Promise<T>): Promise<T> {
    const result = (digestLocks.get(digest) ?? Promise.resolve()).then(run);
    const tail = result.catch(() => {}).finally(() => { if (digestLocks.get(digest) === tail) digestLocks.delete(digest); });
    digestLocks.set(digest, tail);
    return result;
  }

  /**
   * Runs a change to the attestations of a digest and announces the variants it made trusted.
   * `change` must be synchronous and recheck what it depends on, since the assessment before it awaits.
   * `skip`: variants announced some other way; `committed`: false when `change` stored nothing.
   */
  function watchTrust<T>(digest: string, change: () => T,
    options: { committed?: (result: T) => boolean; skip?: ReadonlySet<string> } = {}): Promise<T> {
    if (!notifier) return Promise.resolve().then(change);
    return locked(digest, async () => {
      const before = new Set<string>();
      try {
        for (const o of liveOwners(digest)) if (isTrusted(await trustOf(o))) before.add(ownerKey(o));
      } catch (error) { log(`trust ${digest}: ${error instanceof Error ? error.message : error}`); }
      const result = change();
      if (options.committed && !options.committed(result)) return result;
      try {
        for (const o of liveOwners(digest)) {
          if (before.has(ownerKey(o)) || options.skip?.has(ownerKey(o))) continue;
          const trust = await trustOf(o);
          if (isTrusted(trust)) await announce("trusted", o, trust);
        }
      } catch (error) { log(`trust ${digest}: ${error instanceof Error ? error.message : error}`); }
      return result;
    });
  }

  async function announceRelease(ref: Ref, rows: ReleaseRow[], kinds: Map<string, AnnouncementKind>) {
    if (!notifier) return;
    // concurrent callers share one result; whoever gets here first announces it
    const pending = [...kinds];
    kinds.clear();
    for (const [modId, kind] of pending) {
      try {
        const variants = rows.filter((row) => row.mod_id === modId).map((row) => ({ ...row, url: ref.url }));
        const trust = { ...NO_TRUST };
        for (const variant of variants) {
          const found = await trustOf(variant);
          for (const role of ["provenance", "org", "maintainer"] as const) trust[role] ||= found[role];
        }
        await announce(kind, variants[0], trust);
      } catch (error) { log(`announce ${ref.key}@${rows[0]?.tag} ${modId}: ${error instanceof Error ? error.message : error}`); }
    }
  }

  async function lookup(ref: Ref, tag: string, digest: string, skip?: ReadonlySet<string>): Promise<void> {
    // GitHub scopes attestations to a repository, so the same bytes elsewhere need a lookup of their own
    const version = store.releaseLookupGeneration(ref.key, tag, digest);
    if (version === undefined) return;
    await flight(`a:${ref.key}:${digest}:${version}`, async () => {
      try {
        const found = (await attestationsOf(ref.forge, ref.path, digest, maintainers)).map((b) => ({ bundle: parseAttestationBundle(b.bundle, digest), githubId: b.githubId }));
        const items = new Map<string, { text: string; githubId?: number }>();
        for (const { bundle, githubId } of found) {
          items.set(bundleId(bundle), { text: canonicalJson(bundle), ...(githubId !== undefined ? { githubId } : {}) });
        }
        await watchTrust(digest,
          () => store.finishLookup(digest, version, [...items].map(([id, item]) => ({ id, ...item })), iso(), null),
          { committed: Boolean, ...(skip ? { skip } : {}) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (store.finishLookup(digest, version, [], iso(), message))
          log(`attestations ${ref.key} ${digest}: ${message}`);
      }
    });
  }

  /** `announced`: the release is new and announced with its own trust, so only its other owners of a digest are checked */
  async function lookupRelease(ref: Ref, tag: string, rows: ReleaseRow[], announced = false) {
    for (const digest of new Set(rows.map((row) => row.sha256)))
      await lookup(ref, tag, digest, announced ? new Set(rows.filter((row) => row.sha256 === digest).map(ownerKey)) : undefined);
  }

  async function resolve(
    ref: Ref, tag: string, force: boolean, beforeUpstream: () => void, upstream?: ForgeRelease,
  ): Promise<ReleaseRow[]> {
    const cached = store.release(ref.key, tag);
    if (cached.length && !force) return cached;
    beforeUpstream();
    const { rows, fresh, kinds } = await flight(`r:${ref.key}:${tag}`, async () => {
      let fr: ForgeRelease;
      try { fr = upstream ?? await ref.forge.release(ref.path, tag); }
      catch (error) {
        if (cached.length && error instanceof ProxyError && error.transient) {
          log(`forge ${ref.host} unavailable, serving cached ${ref.key}@${cached[0].tag}: ${error.message}`);
          return { rows: cached, fresh: false, kinds: new Map<string, AnnouncementKind>() };
        }
        throw error;
      }
      if (fr.tag !== tag) throw new ProxyError(502, "forge returned a different tag");
      try { checkTag(fr.tag); } catch { throw new ProxyError(422, "release tag is not a stable SemVer version"); }
      if (fr.assets.some((asset) => asset.size !== undefined && asset.size > config.maxArchiveBytes))
        throw new ProxyError(413, "archive exceeds size limit");
      const existing = store.release(ref.key, fr.tag);
      let rows: ReleaseRow[];
      let fresh = false;
      const kinds = new Map<string, AnnouncementKind>();
      if (existing.length) {
        const pairs = pinned(store.releasePins(ref.key, fr.tag), fr);
        for (const { row, asset } of pairs) {
          if (asset.sha256 !== undefined) continue;
          let bytes: Uint8Array | undefined;
          try { bytes = await download(ref, asset); }
          catch (error) {
            // the pinned archive is cached; only this check failed for now
            if (!(error instanceof ProxyError && error.transient)) throw error;
            log(`cannot verify ${ref.key}@${fr.tag} against ${ref.host}, serving the cached archive: ${error.message}`);
          }
          if (bytes && (bytes.length !== row.size || sha256(bytes) !== row.sha256))
            throw new ProxyError(502, "release changed upstream");
        }
        repin(ref, fr, pairs);
        rows = store.release(ref.key, fr.tag);
      } else {
        rows = [];
        const staged: { digest: string; path: string }[] = [];
        const stagedDigests = new Set<string>();
        const releaseImages: {
          mod_id: string; variant_sha256: string; image_index: number; path: string;
          sha256: string; size: number; media_type: string;
        }[] = [];
        try {
          for (const asset of fr.assets) {
            const bytes = await download(ref, asset);
            if (asset.size !== undefined && bytes.length !== asset.size) throw new ProxyError(502, "archive size differs from the forge's");
            const digest = sha256(bytes);
            if (asset.sha256 !== undefined && digest !== asset.sha256) throw new ProxyError(502, "archive digest differs from the forge's");
            let release;
            try { release = await readModRelease(bytes, fr.tag); }
            catch (error) { throw new ProxyError(422, `not a valid mod release: ${error instanceof Error ? error.message : error}`); }
            const manifest = release.meta.manifest;
            if (rows.some((row) => row.mod_id === manifest.id && row.sha256 === digest))
              throw new ProxyError(422, "duplicate mod variant");
            if (!stagedDigests.has(digest)) {
              staged.push({ digest, path: store.stageBlob(digest, bytes) });
              stagedDigests.add(digest);
            }
            const imageEntries = (manifest.images ?? []).map((path, image_index) => {
              const image = release.images.get(path);
              if (!image) throw new ProxyError(422, `not a valid mod release: image ${path} missing`);
              const media_type = modImageType(path);
              if (!media_type) throw new ProxyError(422, `not a valid mod release: unsupported image type ${path}`);
              return {
                image_index, path, sha256: sha256(image), size: image.length,
                media_type, bytes: image,
              };
            });
            for (const image of imageEntries) {
              if (!stagedDigests.has(image.sha256)) {
                staged.push({ digest: image.sha256, path: store.stageBlob(image.sha256, image.bytes) });
                stagedDigests.add(image.sha256);
              }
              releaseImages.push({
                mod_id: manifest.id, variant_sha256: digest, image_index: image.image_index,
                path: image.path, sha256: image.sha256, size: image.size, media_type: image.media_type,
              });
            }
            rows.push({
              mod: ref.key, tag: fr.tag, mod_id: manifest.id, release_id: fr.releaseId, asset_id: asset.assetId,
              sha256: digest, size: bytes.length, manifest: JSON.stringify(manifest), downloads: 0, yanked: null,
            });
          }
          // read right before the insert, so a concurrent release of another tag cannot also count a mod as new
          const known = new Set(store.releases(ref.key).map((r) => r.mod_id));
          fresh = store.addModRelease({ key: ref.key, host: ref.host, url: ref.url }, rows, staged, releaseImages);
          if (fresh) {
            log(`cached ${ref.key}@${fr.tag} (${rows.length} archives)`);
            for (const row of rows) kinds.set(row.mod_id, known.has(row.mod_id) ? "new-version" : "new-mod");
          } else {
            const concurrent = store.release(ref.key, fr.tag);
            if (!concurrent.length) throw new Error("concurrent release disappeared");
            pinned(store.releasePins(ref.key, fr.tag), fr);
            if (rows.some((row) => !concurrent.some((c) => c.asset_id === row.asset_id && c.size === row.size && c.sha256 === row.sha256)))
              throw new ProxyError(502, "release changed upstream");
            rows = concurrent;
          }
        } finally {
          for (const blob of staged) store.discardStagedBlob(blob.path);
        }
      }
      store.touchMod({ key: ref.key, host: ref.host, url: ref.url });
      // a new mod would otherwise have no stars until the next refresh
      if (fr.stars !== undefined) store.setStars(ref.key, fr.stars);
      return { rows, fresh, kinds };
    });
    if (fresh || force) await lookupRelease(ref, tag, rows, fresh);
    if (fresh) await announceRelease(ref, rows, kinds);
    return rows;
  }

  async function ensureBlob(ref: Ref, row: ReleaseRow, beforeUpstream: () => void): Promise<FileHandle> {
    const file = await store.openBlob(row.sha256);
    if (file) return file;
    beforeUpstream();
    await flight(`b:${ref.key}:${row.tag}:${row.release_id}:${row.asset_id}`, async () => {
      log(`blob ${row.sha256} missing or corrupt; downloading ${ref.key}@${row.tag} again`);
      const fr = await ref.forge.release(ref.path, row.tag);
      if (fr.tag !== row.tag) throw new ProxyError(502, "forge returned a different tag");
      const pairs = pinned(store.releasePins(ref.key, row.tag), fr);
      const asset = pairs.find((pair) => pair.row.asset_id === row.asset_id)!.asset;
      const fresh = await download(ref, asset);
      if (sha256(fresh) !== row.sha256 || fresh.length !== row.size) throw new ProxyError(502, "release changed upstream");
      if (!store.repairBlob(row.sha256, fresh)) throw new ProxyError(404, "mod variant not found");
      repin(ref, fr, pairs);
    });
    const repaired = await store.openBlob(row.sha256);
    if (!repaired) throw new Error(`blob ${row.sha256} missing or corrupt after repair`);
    return repaired;
  }

  function view(key: string) {
    const mod = store.mod(key);
    if (!mod) return undefined;
    const releases = new Map<string, {
      tag: string; releaseId: number;
      mods: Record<string, { assetId: number; sha256: string; size: number; manifest: unknown; yanked?: string }[]>;
    }>();
    for (const r of store.releases(key)) {
      let release = releases.get(r.tag);
      if (!release) {
        release = { tag: r.tag, releaseId: r.release_id, mods: Object.create(null) };
        releases.set(r.tag, release);
      }
      (release.mods[r.mod_id] ??= []).push({
        assetId: r.asset_id, sha256: r.sha256, size: r.size, manifest: JSON.parse(r.manifest) as unknown,
        ...(r.yanked !== null ? { yanked: r.yanked } : {}),
      });
    }
    return { url: mod.url, releases: [...releases.values()] };
  }

  function attestationSet(digest: string, after?: string) {
    const check = store.check(digest);
    const ids = store.bundleIds(digest).filter((id) => after === undefined || id > after);
    const selected = after === undefined ? ids : ids.slice(0, 1);
    const entries = selected.flatMap((id) => {
      const bundle = store.readBundle(id);
      return bundle === undefined ? [] : [{ bundle, githubId: store.bundleGithubId(digest, id) }];
    });
    return {
      sha256: digest,
      bundles: entries.map(({ bundle }) => bundle),
      githubIds: entries.map(({ githubId }) => githubId),
      github: check ? { checkedAt: check.checked_at, ...(check.error ? { error: check.error } : {}) } : null,
      ...(after !== undefined ? { next: ids.length > 1 ? selected[0] : null } : {}),
    };
  }

  const bearer = (request: Request, scope: AdminTokenScope) =>
    verifyAdminToken(/^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1],
      adminPublicKey, now(), scope);

  function allow(request: Request, methods: string[]) {
    if (!methods.includes(request.method)) throw new ProxyError(405, "method not allowed");
  }

  async function archive(request: Request, ref: Ref, tag: string, modId: string, digest: string,
    beforeUpstream: () => void): Promise<Response> {
    allow(request, ["GET", "HEAD"]);
    checkTag(tag);
    if (!MOD_ID.test(modId) || !DIGEST.test(digest))
      throw new ProxyError(400, "invalid mod id or digest");
    const early = store.variant(ref.key, tag, modId, digest);
    if (early && early.yanked !== null) throw new ProxyError(410, `yanked: ${early.yanked}`);
    await resolve(ref, tag, false, beforeUpstream);
    const row = store.variant(ref.key, tag, modId, digest);
    if (!row) throw new ProxyError(404, "mod variant not found");
    if (row.yanked !== null) throw new ProxyError(410, `yanked: ${row.yanked}`);
    if (row.size > config.maxArchiveBytes) throw new ProxyError(413, "archive exceeds size limit");
    const file = await ensureBlob(ref, row, beforeUpstream);
    let streaming = false;
    try {
      const current = store.variant(ref.key, tag, modId, digest);
      if (!current) throw new ProxyError(404, "mod variant not found");
      if (current.yanked !== null) throw new ProxyError(410, `yanked: ${current.yanked}`);
      const etag = `"sha256-${row.sha256}"`;
      const headers: Record<string, string> = {
        "content-type": "application/zip", etag, "x-mod-tag": row.tag, "x-mod-sha256": row.sha256,
        "x-mod-release-id": String(row.release_id), "x-mod-asset-id": String(row.asset_id),
        "cache-control": "public, max-age=0, s-maxage=300, must-revalidate",
      };
      const match = request.headers.get("if-none-match");
      if (match && match.split(",").some((t) => { const v = t.trim().replace(/^W\//, ""); return v === "*" || v === etag; }))
        return new Response(null, { status: 304, headers });
      headers["content-length"] = String(row.size);
      if (request.method === "HEAD") return new Response(null, { status: 200, headers });
      store.countDownload(row);
      const stream = file.createReadStream({ start: 0 });
      const body = Readable.toWeb(stream, {
        strategy: { highWaterMark: stream.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
      }) as ReadableStream<Uint8Array<ArrayBuffer>>;
      const response = new Response(body, { status: 200, headers });
      streaming = true;
      return response;
    } finally { if (!streaming) await file.close(); }
  }

  async function image(
    request: Request, ref: Ref, tag: string, modId: string, variantSha256: string, indexText: string,
  ): Promise<Response> {
    allow(request, ["GET", "HEAD"]);
    checkTag(tag);
    if (!MOD_ID.test(modId) || !DIGEST.test(variantSha256) || !/^(0|[1-9][0-9]*)$/.test(indexText))
      throw new ProxyError(400, "invalid mod id, variant digest or image index");
    const index = Number(indexText);
    if (!Number.isSafeInteger(index)) throw new ProxyError(400, "invalid mod id or image index");
    const row = store.releaseImage(ref.key, tag, modId, variantSha256, index);
    if (!row) throw new ProxyError(404, "mod image not found");
    const file = await store.openBlob(row.sha256);
    if (!file) throw new Error(`image blob ${row.sha256} missing or corrupt`);
    let streaming = false;
    try {
      const etag = `"sha256-${row.sha256}"`;
      const headers = {
        "content-type": row.media_type, "content-length": String(row.size), etag,
        "cache-control": "public, max-age=0, s-maxage=300, must-revalidate",
      };
      const match = request.headers.get("if-none-match");
      if (match && match.split(",").some((t) => {
        const value = t.trim().replace(/^W\//, "");
        return value === "*" || value === etag;
      })) return new Response(null, { status: 304, headers });
      if (request.method === "HEAD") return new Response(null, { status: 200, headers });
      const stream = file.createReadStream({ start: 0 });
      const body = Readable.toWeb(stream, {
        strategy: { highWaterMark: stream.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
      }) as ReadableStream<Uint8Array<ArrayBuffer>>;
      streaming = true;
      return new Response(body, { status: 200, headers });
    } finally { if (!streaming) await file.close(); }
  }

  async function repoRoute(request: Request, segments: string[], beforeUpstream: () => void): Promise<Response> {
    const host = segments[0]?.toLowerCase();
    const rest = segments.slice(1);
    const dash = rest.indexOf("-");
    if (dash >= 0) {
      const tail = rest.slice(dash + 1);
      if (tail.length === 1 && tail[0] === "latest") {
        allow(request, ["POST"]);
        const ref = makeRef(host, rest.slice(0, dash));
        beforeUpstream();
        const upstream = await ref.forge.release(ref.path);
        try { checkTag(upstream.tag); } catch { throw new ProxyError(422, "release tag is not a stable SemVer version"); }
        const rows = await resolve(ref, upstream.tag, true, beforeUpstream, upstream);
        return jsonResponse(200, { tag: upstream.tag, repo: view(ref.key) });
      }
      if (tail.length === 2 && tail[0] === "releases") {
        if (request.method === "DELETE") {
          if (adminPublicKey === undefined) throw new ProxyError(404, "admin operations are disabled");
          if (!bearer(request, CACHE_DELETE_SCOPE)) throw new ProxyError(401, "invalid admin token");
          const tag = checkTag(tail[1]);
          const ref = makeRef(host, rest.slice(0, dash));
          if (!store.deleteRelease(ref.key, tag)) throw new ProxyError(404, "release not found");
          return deletedResponse();
        }
        allow(request, ["POST"]);
        const tag = checkTag(tail[1]);
        const ref = makeRef(host, rest.slice(0, dash));
        beforeUpstream();
        await resolve(ref, tag, true, beforeUpstream);
        return jsonResponse(200, view(ref.key));
      }
      if (tail.length === 4 && tail[0] === "releases" && tail[2] === "mods") {
        allow(request, ["DELETE"]);
        const tag = checkTag(tail[1]);
        if (!MOD_ID.test(tail[3])) throw new ProxyError(400, "invalid mod id");
        const ref = makeRef(host, rest.slice(0, dash));
        if (adminPublicKey === undefined) throw new ProxyError(404, "admin operations are disabled");
        if (!bearer(request, CACHE_DELETE_SCOPE)) throw new ProxyError(401, "invalid admin token");
        if (!store.deleteMod(ref.key, tag, tail[3])) throw new ProxyError(404, "mod not found");
        return deletedResponse();
      }
      if (tail.length === 6 && tail[0] === "releases" && tail[2] === "mods" && tail[4] === "variants") {
        allow(request, ["DELETE"]);
        const tag = checkTag(tail[1]);
        if (!MOD_ID.test(tail[3]) || !DIGEST.test(tail[5]))
          throw new ProxyError(400, "invalid mod id or digest");
        const ref = makeRef(host, rest.slice(0, dash));
        if (adminPublicKey === undefined) throw new ProxyError(404, "admin operations are disabled");
        if (!bearer(request, CACHE_DELETE_SCOPE)) throw new ProxyError(401, "invalid admin token");
        if (!store.deleteVariant(ref.key, tag, tail[3], tail[5])) throw new ProxyError(404, "mod variant not found");
        return deletedResponse();
      }
      if (tail.length === 8 && tail[0] === "releases" && tail[2] === "mods" &&
        tail[4] === "variants" && tail[6] === "images") {
        const ref = makeRef(host, rest.slice(0, dash));
        return image(request, ref, tail[1], tail[3], tail[5], tail[7]);
      }
      if (tail.length === 1 && tail[0] === "stars") {
        allow(request, ["GET"]);
        const ref = makeRef(host, rest.slice(0, dash));
        const repo = store.mod(ref.key);
        if (!repo) throw new ProxyError(404, "repository not found");
        return metadataResponse({ stars: repo.stars });
      }
      if (tail.length === 3 && tail[0] === "mods" && tail[2] === "downloads") {
        allow(request, ["GET"]);
        if (!MOD_ID.test(tail[1])) throw new ProxyError(400, "invalid mod id");
        const ref = makeRef(host, rest.slice(0, dash));
        if (!store.mod(ref.key)) throw new ProxyError(404, "repository not found");
        const variants = store.releases(ref.key).filter((row) => row.mod_id === tail[1]);
        if (!variants.length) throw new ProxyError(404, "mod not found");
        return metadataResponse({ downloads: variants.reduce((total, variant) => total + variant.downloads, 0) });
      }
      if (tail.length === 7 && tail[0] === "releases" && tail[2] === "mods" && tail[4] === "variants" &&
        (tail[6] === "archive" || tail[6] === "attestations" || tail[6] === "yank")) {
        const ref = makeRef(host, rest.slice(0, dash));
        if (tail[6] === "archive")
          return archive(request, ref, tail[1], tail[3], tail[5], beforeUpstream);
        if (tail[6] === "attestations")
          return attestationRoute(request, ref, tail[1], tail[3], tail[5]);
        if (tail[6] === "yank")
          return yankRoute(request, ref, tail[1], tail[3], tail[5]);
      }
      if (tail[0] !== "releases" || !(tail.length === 1 ||
          (tail.length === 3 && tail[2] === "mods") ||
          (tail.length === 5 && tail[2] === "mods" && (tail[4] === "variants" || tail[4] === "downloads"))))
        throw new ProxyError(404, "not found");
      allow(request, tail[4] === "downloads" ? ["GET"] : ["GET", "HEAD"]);
      if (tail.length > 1) checkTag(tail[1]);
      if (tail.length === 5 && !MOD_ID.test(tail[3])) throw new ProxyError(400, "invalid mod id");
      const ref = makeRef(host, rest.slice(0, dash));
      const mod = view(ref.key);
      if (!mod) throw new ProxyError(404, "mod not found");
      if (tail.length === 1) return metadataResponse({ releases: mod.releases });
      const release = mod.releases.find((r) => r.tag === tail[1]);
      if (!release) throw new ProxyError(404, "release not found");
      if (tail.length === 3) return metadataResponse({ mods: release.mods });
      const variants = release.mods[tail[3]];
      if (!variants) throw new ProxyError(404, "mod not found in release");
      if (tail[4] === "downloads")
        return metadataResponse({ downloads: store.release(ref.key, tail[1])
          .filter((row) => row.mod_id === tail[3]).reduce((total, row) => total + row.downloads, 0) });
      return metadataResponse({ variants });
    }
    const ref = makeRef(host, rest);
    if (request.method === "DELETE") {
      if (adminPublicKey === undefined) throw new ProxyError(404, "admin operations are disabled");
      if (!bearer(request, CACHE_DELETE_SCOPE)) throw new ProxyError(401, "invalid admin token");
      if (!store.deleteRepo(ref.key)) throw new ProxyError(404, "repository not found");
      return deletedResponse();
    }
    allow(request, ["GET"]);
    const v = view(ref.key);
    if (!v) throw new ProxyError(404, "mod not found");
    return metadataResponse(v);
  }

  async function attestationRoute(request: Request, ref: Ref, tag: string, modId: string, digest: string): Promise<Response> {
    allow(request, ["GET", "POST", "DELETE"]);
    checkTag(tag);
    if (!MOD_ID.test(modId) || !DIGEST.test(digest)) throw new ProxyError(400, "invalid mod id or digest");
    // Anyone may upload bundles that verify against the Sigstore public-good root for this digest;
    // an admin token also allows bundles this proxy cannot verify (other Sigstore instances).
    let anonymousUpload = false;
    if (request.method === "DELETE") {
      if (config.adminPublicKey === undefined) throw new ProxyError(404, "admin operations are disabled");
      if (!bearer(request, CACHE_DELETE_SCOPE)) throw new ProxyError(401, "invalid admin token");
    } else if (request.method === "POST") {
      if (request.headers.has("authorization")) {
        if (config.adminPublicKey === undefined) throw new ProxyError(404, "admin operations are disabled");
        if (!bearer(request, ATTESTATIONS_WRITE_SCOPE)) throw new ProxyError(401, "invalid admin token");
      } else anonymousUpload = true;
    }
    if (!store.release(ref.key, tag).some((row) => row.mod_id === modId && row.sha256 === digest))
      throw new ProxyError(404, "mod variant not found");
    if (request.method === "DELETE") {
      const index = new URL(request.url).searchParams.get("log-index");
      if (index === null) store.deleteAttestations(digest);
      else {
        if (!LOG_INDEX.test(index)) throw new ProxyError(400, "invalid log index");
        const ids = store.bundleIds(digest).filter((id) => logIndexes(store.readBundle(id)).includes(index));
        if (!ids.length) throw new ProxyError(404, "attestation not found");
        store.deleteBundles(digest, ids);
      }
      return deletedResponse();
    }
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const after = params.has("after") ? params.get("after")! : undefined;
      if (after !== undefined && after !== "" && !DIGEST.test(after)) throw new ProxyError(400, "invalid attestation cursor");
      return metadataResponse(attestationSet(digest, after));
    }
    const owners = store.releasesByDigest(digest, GITHUB_HOST);
    if (owners.every((owner) => owner.yanked !== null)) throw new ProxyError(410, "release yanked");
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(await readLimited(request, MAX_BUNDLE_BYTES))); }
    catch (error) { if (error instanceof ProxyError) throw error; throw new ProxyError(400, "body is not JSON"); }
    const list = Array.isArray(body) ? body : [body];
    if (!list.length) throw new ProxyError(400, "no bundles");
    const items = new Map<string, string>();
    try { for (const b of list) { parseAttestationBundle(b, digest); items.set(bundleId(b), canonicalJson(b)); } }
    catch (error) { throw new ProxyError(422, error instanceof Error ? error.message : "invalid bundle"); }
    if (anonymousUpload) {
      if (list.length > MAX_ANONYMOUS_BUNDLES) throw new ProxyError(413, `at most ${MAX_ANONYMOUS_BUNDLES} bundles per upload without an admin token`);
      for (const bundle of list) {
        const verdict = await verifyUpload(bundle, digest);
        if (!verdict.verified) throw new ProxyError(422, `bundle does not verify: ${verdict.error ?? "not verified"}`);
      }
    }
    await watchTrust(digest, () => {
      // nothing may await between these checks and the write
      const known = new Set(store.bundleIds(digest));
      const fresh = [...items].filter(([id]) => !known.has(id)).map(([id, text]) => ({ id, text }));
      if (!store.variant(ref.key, tag, modId, digest)) throw new ProxyError(404, "mod variant not found");
      if (store.releasesByDigest(digest, GITHUB_HOST).every((owner) => owner.yanked !== null))
        throw new ProxyError(410, "release yanked");
      if (anonymousUpload && known.size + fresh.length > MAX_ANONYMOUS_ATTESTATIONS_PER_DIGEST)
        throw new ProxyError(413, `at most ${MAX_ANONYMOUS_ATTESTATIONS_PER_DIGEST} attestations per archive without an admin token`);
      if (fresh.length) store.addBundles(digest, fresh);
    });
    return jsonResponse(200, attestationSet(digest));
  }

  /** Removes the bundles with a Rekor log index from every digest; needs no variant. */
  async function logIndexRoute(request: Request, index: string): Promise<Response> {
    allow(request, ["DELETE"]);
    if (!LOG_INDEX.test(index)) throw new ProxyError(400, "invalid log index");
    if (config.adminPublicKey === undefined) throw new ProxyError(404, "admin operations are disabled");
    if (!bearer(request, CACHE_DELETE_SCOPE)) throw new ProxyError(401, "invalid admin token");
    const byDigest = new Map<string, string[]>();
    for (const { digest, id } of store.allBundles()) {
      let found: string[];
      try { found = logIndexes(store.readBundle(id)); } catch { continue; }
      if (found.includes(index)) byDigest.set(digest, [...(byDigest.get(digest) ?? []), id]);
    }
    if (!byDigest.size) throw new ProxyError(404, "attestation not found");
    for (const [digest, ids] of byDigest) store.deleteBundles(digest, ids);
    return deletedResponse();
  }

  async function yankRoute(request: Request, ref: Ref, tag: string, modId: string, digest: string): Promise<Response> {
    allow(request, ["POST", "DELETE"]);
    checkTag(tag);
    if (!MOD_ID.test(modId) || !DIGEST.test(digest)) throw new ProxyError(400, "invalid mod id or digest");
    if (adminPublicKey === undefined) throw new ProxyError(404, "admin operations are disabled");
    if (!bearer(request, YANKS_WRITE_SCOPE)) throw new ProxyError(401, "invalid admin token");
    if (!store.variant(ref.key, tag, modId, digest)) throw new ProxyError(404, "mod variant not found");
    if (request.method === "DELETE") {
      if (!store.deleteYank(ref.key, tag, modId, digest)) throw new ProxyError(404, "yank not found");
      return deletedResponse();
    }

    let reason = "yanked";
    if (request.body) {
      let bytes: Uint8Array;
      try { bytes = await readLimited(request, MAX_YANK_BODY_BYTES); }
      catch (error) {
        if (error instanceof ProxyError) throw error;
        throw new ProxyError(400, "yank body is not JSON");
      }
      if (bytes.length) {
        let body: unknown;
        try { body = JSON.parse(new TextDecoder().decode(bytes)); }
        catch { throw new ProxyError(400, "yank body is not JSON"); }
        if (!body || typeof body !== "object" || Array.isArray(body))
          throw new ProxyError(400, "yank body must be an object");
        const fields = body as Record<string, unknown>;
        if (Object.keys(fields).some((key) => key !== "reason") ||
            (fields.reason !== undefined && typeof fields.reason !== "string"))
          throw new ProxyError(400, "yank body accepts only a string reason");
        if (typeof fields.reason === "string" && fields.reason) reason = fields.reason;
      }
    }
    if (!store.setYank(ref.key, tag, modId, digest, reason)) throw new ProxyError(404, "mod variant not found");
    return jsonResponse(200, { sha256: digest, yanked: reason });
  }

  async function route(request: Request, beforeUpstream: () => void): Promise<Response> {
    const url = new URL(request.url);
    let pathname = url.pathname;
    if (prefix) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) throw new ProxyError(404, "not found");
      pathname = pathname.slice(prefix.length) || "/";
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    const raw = pathname.replace(/^\//, "").replace(/\/$/, "");
    const segments = raw === "" ? [] : raw.split("/").map((s) => {
      let decoded: string;
      try { decoded = decodeURIComponent(s); } catch { throw new ProxyError(400, "bad percent-encoding"); }
      if (decoded.includes("/") || decoded === "") throw new ProxyError(400, "invalid path segment");
      return decoded;
    });
    switch (segments[0]) {
      case "health":
        if (segments.length !== 1) break;
        allow(request, ["GET", "HEAD"]);
        return jsonResponse(200, { status: "ok" });
      case "attestations":
        if (segments.length !== 3 || segments[1] !== "log") break;
        return logIndexRoute(request, segments[2]);
      case "repos":
        if (segments.length === 1) {
          allow(request, ["GET"]);
          const repos = store.mods().filter((m) => m.host === GITHUB_HOST);
          repos.sort((a, b) => a.url < b.url ? -1 : a.url > b.url ? 1 : 0);
          return metadataResponse({ repos: repos.map((repo) => view(repo.key)!) });
        }
        return repoRoute(request, segments.slice(1), beforeUpstream);
    }
    throw new ProxyError(404, "not found");
  }

  const CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "accept, content-type, authorization, if-none-match",
    "access-control-expose-headers": "content-length, etag, x-mod-tag, x-mod-sha256, x-mod-release-id, x-mod-asset-id, retry-after",
  };

  const active = new Set<Promise<Response>>();
  let closing: Promise<void> | undefined;
  function handle(request: Request, remoteAddress?: string): Promise<Response> {
    if (closed) {
      const response = jsonResponse(503, { error: "proxy is shutting down" });
      return Promise.resolve(request.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers }) : response);
    }
    const running = respond(request, remoteAddress);
    active.add(running);
    return running.finally(() => active.delete(running));
  }

  async function respond(request: Request, remoteAddress?: string): Promise<Response> {
    let response: Response;
    try {
      const beforeUpstream = remoteAddress === undefined ? () => {} : rateLimiter.forRequest(request, remoteAddress);
      response = await route(request, beforeUpstream);
    }
    catch (error) {
      if (error instanceof ProxyError)
        response = jsonResponse(error.status, { error: error.message },
          error instanceof RateLimitError ? { "retry-after": String(error.retryAfter) } : {});
      else {
        log(`internal error: ${error instanceof Error ? error.message : String(error)}`);
        response = jsonResponse(500, { error: "internal error" });
      }
    }
    if (request.method === "HEAD" && response.body)
      response = new Response(null, { status: response.status, headers: response.headers });
    for (const [k, v] of Object.entries(CORS)) response.headers.set(k, v);
    log(`${request.method} ${new URL(request.url).pathname} ${response.status}`);
    return response;
  }

  async function pool<T>(items: T[], run: (item: T) => Promise<void>, size = 4) {
    const queue = [...items];
    await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined && !closed; item = queue.shift()) await run(item);
    }));
  }

  async function refreshOnce(): Promise<void> {
    await pool(store.mods().filter((m) => m.host === GITHUB_HOST), async (m) => {
      try {
        const ref = makeRef(m.host, m.key.slice(m.host.length + 1).split("/"));
        store.setStars(m.key, await ref.forge.stars(ref.path));
      } catch (error) { log(`stars ${m.key}: ${error instanceof Error ? error.message : error}`); }
    });
  }

  let refreshing: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const refresh = (): Promise<void> => {
    if (closed) return Promise.resolve();
    refreshing ??= refreshOnce().catch((error) => log(`refresh failed: ${error instanceof Error ? error.message : error}`))
      .finally(() => { refreshing = undefined; });
    return refreshing;
  };
  const schedule = () => {
    if (closed || config.refreshSeconds <= 0) return;
    timer = setTimeout(() => void refresh().then(schedule), config.refreshSeconds * 1000);
    timer.unref();
  };
  if (options.refresh !== false) schedule();

  return {
    dir, handle, refresh,
    close() {
      if (closing) return closing;
      closed = true;
      clearTimeout(timer);
      master.abort();
      closing = (async () => {
        await refreshing;
        // handlers still use the store after their upstream work was cancelled
        await Promise.allSettled([...active, ...flights.values()]);
        if (notifier) await Promise.race([notifier.idle(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
        store.close();
      })();
      return closing;
    },
  };
}
