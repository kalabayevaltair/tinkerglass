import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { modSource } from "../src/mod/source.ts";
import { VOUCH_PREDICATE } from "../src/sigstore-sign.ts";
import { assessBundle, assessTrust, githubMaintainers, isTrusted, matchesTrust, NO_TRUST, TRUST_POLICY, trustReason, trustSummary } from "../src/mod/trust.ts";

const set = JSON.parse(readFileSync(new URL("./fixtures/attestation-set.json", import.meta.url), "utf8"));
const bundles = set.bundles.map((bundle: unknown) => ({ bundle }));
const doom = modSource("https://github.com/stv0g/tinkerglass-mod-doom");
// the fixture was built by a workflow in stv0g's repository: a maintainer by GitHub account
const byAccount = { org: "tinkerglass-org", maintainers: ["stv0g", "someone@example.com"] };

test("the maintainers are hardcoded in the contract", () => {
  assert.ok(TRUST_POLICY.maintainers.includes("post@steffenvogel.de"));
  assert.deepEqual(githubMaintainers({ maintainers: ["zuim", "post@steffenvogel.de", "stv0g"] }), ["zuim", "stv0g"], "an email is not a GitHub account");
  assert.equal(TRUST_POLICY.org, "tinkerglass-org");
});

test("a build provenance attestation of the signing account's repository counts for that account", async () => {
  const { trust } = await assessTrust(bundles, doom, "v0.8.1", set.sha256, byAccount);
  assert.deepEqual(trust, { provenance: true, org: false, maintainer: true });
  assert.equal(isTrusted(trust), true);
  assert.equal(isTrusted((await assessTrust(bundles, doom, "v0.8.1", set.sha256, { org: "x", maintainers: ["someone@example.com"] })).trust), false,
    "an email entry is not a GitHub account");
  assert.equal(trustSummary(trust), "Trusted by maintainers, Built by GitHub Actions");
  const organization = await assessTrust(bundles, doom, "v0.8.1", set.sha256, { org: "STV0G", maintainers: [] });
  assert.deepEqual(organization.trust, { provenance: true, org: true, maintainer: false });
  assert.equal(isTrusted(organization.trust), true);
});

test("provenance alone is not trusted by default; it must be for this repository and tag", async () => {
  const stranger = { org: "tinkerglass-org", maintainers: ["zuim"] };
  const { trust, reasons } = await assessTrust(bundles, doom, "v0.8.1", set.sha256, stranger);
  assert.deepEqual(trust, { provenance: true, org: false, maintainer: false });
  assert.equal(isTrusted(trust), false);
  assert.equal(matchesTrust(trust, "provenance"), true);
  assert.equal(matchesTrust(trust, "org"), false);
  assert.match(reasons[0], /built by https:\/\/github.com\/stv0g\/tinkerglass-mod-doom itself, which is neither in tinkerglass-org nor a maintainer/);
  assert.equal((await assessTrust(bundles, doom, "v0.8.2", set.sha256, stranger)).trust.provenance, false);
  assert.equal((await assessTrust(bundles, modSource("https://github.com/other/example"), "v0.8.1", set.sha256, stranger)).trust.provenance, false);
});

test("maintainers can vouch for a repository that is not theirs", async () => {
  const { trust } = await assessTrust(bundles, modSource("https://github.com/other/example"), "v0.8.1", set.sha256, byAccount);
  assert.deepEqual(trust, { provenance: false, org: false, maintainer: true });
});

test("invalid or foreign attestations prove nothing", async () => {
  const wrong = await assessTrust(bundles, doom, "v0.8.1", "0".repeat(64));
  assert.deepEqual(wrong.trust, NO_TRUST);
  assert.match(wrong.reasons[0], /does not cover/);
  assert.deepEqual((await assessTrust([{ bundle: { nope: true } }], doom, "v0.8.1", set.sha256)).trust, NO_TRUST);
  assert.deepEqual((await assessTrust([], doom, "v0.8.1", set.sha256)).trust, NO_TRUST);
  assert.equal(trustSummary(NO_TRUST), "no verified attestation");
});

test("the trust tooltip says why", () => {
  assert.equal(trustReason({ provenance: true, org: true, maintainer: false }, 2),
    "Trusted: built by GitHub Actions in the tinkerglass-org organization");
  assert.equal(trustReason({ provenance: false, org: false, maintainer: true }),
    "Trusted: attested by a tinkerglass maintainer");
  assert.equal(trustReason(NO_TRUST), "Not trusted: no attestation from the tinkerglass-org organization or a tinkerglass maintainer");
  assert.equal(trustReason({ provenance: true, org: false, maintainer: false }, 1),
    "Not trusted: 1 attestation, but none from the tinkerglass-org organization or a tinkerglass maintainer; it was built by GitHub Actions from its own repository");
});

test("a person's sign-in attestation counts for a maintainer's email at any supported identity provider", async () => {
  const verified = (issuer: string, subject: string): typeof import("../src/sigstore.ts").verifyAttestation =>
    async () => ({ verified: true, identity: { issuer, subject } });
  const roles = async (issuer: string, subject: string, policy = TRUST_POLICY) =>
    (await assessBundle({}, doom, "v0.8.1", set.sha256, policy, verified(issuer, subject))).roles;
  for (const issuer of ["https://github.com/login/oauth", "https://accounts.google.com", "https://login.microsoftonline.com"])
    assert.deepEqual(await roles(issuer, "Post@SteffenVogel.de"), ["maintainer"], issuer);
  assert.deepEqual(await roles("https://github.com/login/oauth", "someone@example.com"), []);
  assert.deepEqual(await roles("https://github.com/login/oauth", "zuim"), [], "a GitHub name is no email identity");
  assert.deepEqual(await roles("https://evil.example", "post@steffenvogel.de"), [], "an unknown identity provider");
  assert.deepEqual(await roles("https://github.com/login/oauth", "post@steffenvogel.de", { org: "x", maintainers: ["zuim"] }), []);
  const unverified = await assessBundle({}, doom, "v0.8.1", set.sha256, TRUST_POLICY,
    async () => ({ verified: false, error: "bad signature", identity: { issuer: "https://github.com/login/oauth", subject: "post@steffenvogel.de" } }));
  assert.deepEqual(unverified.roles, []);
});

test("the mod review repository's vouch statements count, nothing else from it", async () => {
  const statement = (predicateType: string) => ({ dsseEnvelope: { payload: Buffer.from(JSON.stringify({ predicateType })).toString("base64") } });
  const actions = (repository: string, workflow: string, ref: string): typeof import("../src/sigstore.ts").verifyAttestation => async () => ({
    verified: true,
    identity: {
      issuer: "https://token.actions.githubusercontent.com", repository: `https://github.com/${repository}`, ref,
      signer: `https://github.com/${repository}/.github/workflows/${workflow}@${ref}`,
    },
  });
  const roles = async (predicate: string, repository: string, ref: string, workflow = "mod-attest.yml") =>
    (await assessBundle(statement(predicate), doom, "v0.8.1", set.sha256, TRUST_POLICY, actions(repository, workflow, ref))).roles;
  const repository = "tinkerglass-org/tinkerglass-mods";
  assert.ok(TRUST_POLICY.maintainers.includes(repository));
  assert.deepEqual(githubMaintainers(TRUST_POLICY).filter((name) => name.includes("/")), [], "a repository is no account to ask GitHub about");
  assert.deepEqual(await roles(VOUCH_PREDICATE, repository, "refs/heads/main"), ["maintainer"]);
  assert.deepEqual(await roles(VOUCH_PREDICATE, "TinkerGlass-Org/TinkerGlass-Mods", "refs/heads/main"), ["maintainer"], "case does not matter");
  assert.deepEqual(await roles("https://slsa.dev/provenance/v1", repository, "refs/heads/main"), [], "its own provenance is no vouch");
  assert.deepEqual(await roles(VOUCH_PREDICATE, repository, "refs/heads/main", "mod-review.yml"), [], "another workflow of the repository");
  assert.deepEqual(await roles(VOUCH_PREDICATE, repository, "refs/heads/evil"), [], "a branch cannot sign");
  assert.deepEqual(await roles(VOUCH_PREDICATE, repository, "refs/tags/v1"), []);
  assert.deepEqual(await roles(VOUCH_PREDICATE, "tinkerglass-org/other", "refs/heads/main"), [], "another repository of the organization");
});
