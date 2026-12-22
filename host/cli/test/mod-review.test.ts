import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { sha256Hex } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { writeModRelease, type ModReleaseMeta } from "../../core/src/mod/release.ts";
import { githubModSource } from "../../core/src/mod/source.ts";
import type { assessBundle } from "../../core/src/mod/trust.ts";
import { extractReleases, parseReleaseRef, requireFreshDirectory, reviewMarkdown, reviewModRelease, type ReviewDeps } from "../src/mod-review.ts";

const source = githubModSource("https://github.com/owner/tinkerglass-mod-alpha");
const file = strToU8("library");
const path = "mods/alpha/alpha.so";
const meta: ModReleaseMeta = {
  schema: 1, sdk: "1.0.0",
  manifest: validateManifest({
    schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" }, sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
  }),
  files: [{ path, size: file.length, sha256: await sha256Hex(file), mode: "0644", label: "lib" }],
};
const archive = writeModRelease(meta, new Map([[path, file]]));
const digest = createHash("sha256").update(archive).digest("hex");
const SHARED = "https://github.com/tinkerglass-org/tinkerglass/.github/workflows/mod-release.yml@refs/heads/main";

interface World {
  topics: string[] | null;
  release: Record<string, unknown> | null;
  bytes: Uint8Array;
  attested: boolean;
  signer: string;
  roles: ("provenance")[];
}

const release = (asset: Record<string, unknown> = {}) => ({
  id: 21, url: "https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/21", tag_name: "v1.0.0",
  draft: false, prerelease: false,
  assets: [{ id: 42, name: "tinkerglass-mod.zip", state: "uploaded", size: archive.length, digest: `sha256:${digest}`, ...asset }],
});

function world(patch: Partial<World> = {}, asset: Record<string, unknown> = {}) {
  const w: World = {
    topics: ["tinkerglass-mod"], release: release(asset), bytes: archive, attested: true, signer: SHARED, roles: ["provenance"], ...patch,
  };
  const downloads: string[] = [];
  const reply = (status: number, body: unknown) =>
    ({ status, headers: new Headers(), url: "", body: body instanceof Uint8Array ? body : strToU8(JSON.stringify(body)) });
  const assess: typeof assessBundle = async () => ({
    verdict: { verified: true, identity: { signer: w.signer, repository: source.url, repositoryDigest: "c0ffee", runUrl: "https://github.com/run/1" } },
    roles: w.roles,
  });
  const deps: ReviewDeps = {
    assess,
    get: async (url) => {
      if (url.endsWith("/repos/owner/tinkerglass-mod-alpha")) return w.topics ? reply(200, { topics: w.topics }) : reply(404, {});
      if (url.includes("/releases/tags/")) return w.release ? reply(200, w.release) : reply(404, {});
      if (url.endsWith("/releases/assets/42")) { downloads.push(url); return reply(200, w.bytes); }
      throw new Error(`unexpected ${url}`);
    },
    attestations: async () => w.attested ? [{ bundle: {} }] : [],
  };
  return { deps, downloads };
}

const run = async (patch: Partial<World> = {}, asset: Record<string, unknown> = {}) =>
  (await reviewModRelease(source, "v1.0.0", world(patch, asset).deps)).review;
const status = (review: Awaited<ReturnType<typeof run>>) => Object.fromEntries(review.checks.map((c) => [c.id, c.status]));
const detail = (review: Awaited<ReturnType<typeof run>>, id: string) => review.checks.find((c) => c.id === id)!.detail;

test("a release that meets every rule passes", async () => {
  const review = await run();
  assert.equal(review.ok, true);
  assert.deepEqual(Object.values(status(review)), ["pass", "pass", "pass", "pass", "pass", "pass", "pass"]);
  assert.deepEqual(review.archives, [{
    name: "tinkerglass-mod.zip", size: archive.length, sha256: digest, mod: "alpha", version: "1.0.0",
    commit: "c0ffee", signer: SHARED, runUrl: "https://github.com/run/1",
  }]);
  assert.match(reviewMarkdown(review), /All checks passed/);
});

test("the repository needs the tinkerglass-mod topic", async () => {
  const review = await run({ topics: ["other"] });
  assert.equal(review.ok, false);
  assert.equal(status(review).topic, "fail");
  assert.match(detail(review, "topic"), /tinkerglass-mod/);
  assert.equal(status(review).release, "pass", "the other checks still run");
  assert.equal((await run({ topics: null })).checks[0].detail, "repository not found");
});

test("the release must exist and be stable", async () => {
  const missing = await run({ release: null });
  assert.deepEqual(Object.values(status(missing)).slice(1), ["fail", "skip", "skip", "skip", "skip", "skip"]);
  assert.match(detail(missing, "release"), /no published release for tag v1.0.0/);
  for (const [patch, pattern] of [
    [{ draft: true }, /draft/], [{ prerelease: true }, /prerelease/], [{ tag_name: "v1.0.1" }, /not a stable/],
  ] as const) {
    const review = await run({ release: { ...release(), ...patch } });
    assert.equal(status(review).release, "fail");
    assert.match(detail(review, "release"), pattern);
  }
});

test("the release needs tinkerglass-mod.zip or tinkerglass-mod-<variant>.zip", async () => {
  const none = await run({}, { name: "tinkerglass-1.0.0.zip" });
  assert.equal(status(none).assets, "fail");
  assert.match(detail(none, "assets"), /no tinkerglass-mod\.zip or tinkerglass-mod-<variant>\.zip among tinkerglass-1\.0\.0\.zip/);
  assert.equal(status(none).valid, "skip");
  assert.equal(status(await run({}, { name: "tinkerglass-mod-zv902.zip" })).assets, "pass");
  assert.match(detail(await run({}, { state: "starter" }), "assets"), /not uploaded/);
});

test("the release must name itself on the GitHub API", async () => {
  const at = (url: string) => run({ release: { ...release(), url } });
  for (const url of [
    "https://evil.example/repos/owner/tinkerglass-mod-alpha/releases/21",
    "http://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/21",
    "https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/21?x=1",
    "https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/21#x",
    "https://api.github.com/repos/owner/tinkerglass-mod-alpha/releases/22",
  ]) assert.equal(detail(await at(url), "release"), "invalid release identity", url);
});

test("an asset listed twice under another name fails", async () => {
  const twice = release();
  twice.assets.push({ ...twice.assets[0], name: "tinkerglass-mod-zv902.zip" });
  const review = await run({ release: twice });
  assert.equal(status(review).assets, "fail");
  assert.match(detail(review, "assets"), /tinkerglass-mod-zv902\.zip is listed twice/);
});

test("an archive over the size limit fails before it is downloaded", async () => {
  const w = world({}, { size: device.limits.ram_bytes + 1 });
  const { review } = await reviewModRelease(source, "v1.0.0", w.deps);
  assert.equal(status(review).size, "fail");
  assert.match(detail(review, "size"), /limit is 32\.00 MiB/);
  assert.deepEqual(w.downloads, []);
  assert.equal(status(review).valid, "skip");
});

test("the archive must be what GitHub lists and a valid mod release", async () => {
  assert.match(detail(await run({}, { size: archive.length + 1 }), "valid"), /bytes downloaded, GitHub lists/);
  assert.match(detail(await run({}, { digest: `sha256:${"0".repeat(64)}` }), "valid"), /digest differs/);
  const broken = zipSync({ "release.json": strToU8("{}") });
  const review = await run({ bytes: broken }, { size: broken.length, digest: `sha256:${createHash("sha256").update(broken).digest("hex")}` });
  assert.equal(status(review).valid, "fail");
  assert.match(detail(review, "valid"), /not a valid mod release/);
  const wrongTag = await reviewModRelease(source, "v2.0.0", world({ release: { ...release(), tag_name: "v2.0.0" } }).deps);
  assert.match(wrongTag.review.checks.find((c) => c.id === "valid")!.detail, /does not match mod version/);
});

test("the archive needs a build provenance attestation for this repository and tag", async () => {
  const none = await run({ attested: false });
  assert.equal(none.ok, false);
  assert.match(detail(none, "provenance"), /no attestation found for sha256:/);
  assert.equal(status(none)["build-workflow"], "skip");
  assert.match(detail(await run({ roles: [] }), "provenance"), /not by https:\/\/github.com\/owner\/tinkerglass-mod-alpha at v1.0.0/);
});

test("a build workflow of the mod's own is a warning, not a failure", async () => {
  const review = await run({ signer: "https://github.com/owner/tinkerglass-mod-alpha/.github/workflows/ci.yml@refs/tags/v1.0.0" });
  assert.equal(review.ok, true);
  assert.equal(status(review)["build-workflow"], "warn");
  assert.match(detail(review, "build-workflow"), /own \.github\/workflows/);
});

test("a real attestation of another archive proves nothing for this one", async () => {
  const set = JSON.parse(readFileSync(new URL("../../core/test/fixtures/attestation-set.json", import.meta.url), "utf8"));
  const { deps } = world();
  const review = (await reviewModRelease(source, "v1.0.0", {
    get: deps.get, attestations: async () => set.bundles.map((bundle: unknown) => ({ bundle })),
  })).review;
  assert.equal(status(review).provenance, "fail");
  assert.match(detail(review, "provenance"), /does not cover/);
});

test("the verified tree is written for reading", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-"));
  try {
    const { releases } = await reviewModRelease(source, "v1.0.0", world().deps);
    extractReleases(dir, releases);
    assert.equal(readFileSync(join(dir, "tinkerglass-mod", "files", path), "utf8"), "library");
    assert.match(readFileSync(join(dir, "tinkerglass-mod", "release.json"), "utf8"), /"id": "alpha"/);
  } finally { rmSync(dir, { recursive: true }); }
});

test("extraction never mixes two releases", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-"));
  const dir = join(root, "out");
  try {
    const { releases } = await reviewModRelease(source, "v1.0.0", world().deps);
    extractReleases(dir, releases);
    assert.throws(() => extractReleases(dir, releases), /not empty/);
    assert.throws(() => requireFreshDirectory(dir), /not empty/);
    assert.deepEqual(readdirSync(root), ["out"], "no staging directory is left behind");
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    extractReleases(dir, releases);
    assert.equal(existsSync(join(dir, "tinkerglass-mod", "release.json")), true);
    const file = join(root, "file");
    writeFileSync(file, "");
    assert.throws(() => requireFreshDirectory(file), /not empty/);
  } finally { rmSync(root, { recursive: true }); }
});

test("paths that differ only in case are refused before anything is written", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-"));
  const dir = join(root, "out");
  try {
    const { releases } = await reviewModRelease(source, "v1.0.0", world().deps);
    const [{ release: one }] = releases;
    const files = new Map([...one.files, [path.replace("alpha.so", "Alpha.so"), file]]);
    assert.throws(() => extractReleases(dir, [{ name: "tinkerglass-mod.zip", release: { ...one, files } }]), /differ only in case/);
    const roots = [{ name: "tinkerglass-mod-zv902.zip", release: one }, { name: "tinkerglass-mod-ZV902.zip", release: one }];
    assert.throws(() => extractReleases(dir, roots), /differ only in case/);
    const dirs = new Map([...one.files, ["Mods/x.so", file]]);
    assert.throws(() => extractReleases(dir, [{ name: "tinkerglass-mod.zip", release: { ...one, files: dirs } }]), /differ only in case/);
    assert.deepEqual(readdirSync(root), [], "nothing is written");
  } finally { rmSync(root, { recursive: true }); }
});

test("an archive provenance is shown beside it", async () => {
  const { deps } = world();
  const commits = ["aaa", "bbb"];
  const { review } = await reviewModRelease(source, "v1.0.0", {
    ...deps, assess: async () => ({
      verdict: { verified: true, identity: { signer: SHARED, repository: source.url, repositoryDigest: commits.shift(), runUrl: "https://github.com/run/2" } },
      roles: ["provenance"],
    }),
  });
  assert.equal(review.archives[0].commit, "aaa");
  assert.match(reviewMarkdown(review), /`aaa` \(\[run\]\(https:\/\/github.com\/run\/2\)\)/);
});

test("a release is named by its URL or by a repository and a tag", () => {
  const url = "https://github.com/Owner/tinkerglass-mod-alpha/releases/tag/v1.0.0";
  assert.deepEqual(parseReleaseRef(url), { source, tag: "v1.0.0" });
  assert.deepEqual(parseReleaseRef("https://github.com/owner/tinkerglass-mod-alpha", "v1.0.0"), { source, tag: "v1.0.0" });
  assert.throws(() => parseReleaseRef("https://github.com/owner/tinkerglass-mod-alpha"), /release URL/);
  assert.throws(() => parseReleaseRef(url, "v2.0.0"), /differs/);
  assert.throws(() => parseReleaseRef("https://example.com/owner/repo/releases/tag/v1.0.0"), /github\.com/);
});
