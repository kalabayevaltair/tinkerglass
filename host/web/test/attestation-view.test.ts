import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeStatement, verifyAttestation } from "../../core/src/sigstore.ts";
import { predicateLabel, predicateNote, provenanceView, refInfo } from "../src/lib/attestation-view.ts";

const set = JSON.parse(readFileSync(new URL("../../core/test/fixtures/attestation-set.json", import.meta.url), "utf8"));

test("SLSA provenance and certificate claims become a readable view", async () => {
  const statement = decodeStatement(set.bundles[0]);
  const verdict = await verifyAttestation(set.bundles[0], set.sha256);
  assert.equal(predicateLabel(statement.predicateType), "Build provenance");
  assert.equal(predicateLabel("https://tinkerglass.org/attestation/vouch/v1"), "Maintainer vouch");
  const view = provenanceView(statement, verdict.identity);
  assert.deepEqual(view.repo, { name: "stv0g/tinkerglass-mod-doom", url: "https://github.com/stv0g/tinkerglass-mod-doom" });
  assert.equal(view.ref?.name, "v0.8.1");
  assert.equal(view.ref?.url, "https://github.com/stv0g/tinkerglass-mod-doom/releases/tag/v0.8.1");
  assert.equal(view.commit?.short, "8108583");
  assert.equal(view.commit?.url, "https://github.com/stv0g/tinkerglass-mod-doom/commit/810858316a600d6b3de8598d4a98e705c36bfca7");
  assert.equal(view.workflow?.name, ".github/workflows/release.yml");
  assert.equal(view.trigger, "push");
  assert.deepEqual(view.runner, { label: "GitHub-hosted runner", selfHosted: false });
  assert.equal(view.run?.label, "47949804501");
  assert.equal(view.issuer, "GitHub Actions");
  assert.equal(view.signer?.name, "stv0g/tinkerglass/.github/workflows/mod-release.yml");
  assert.deepEqual(provenanceView({ subjects: [], predicateType: "https://spdx.dev/Document", predicate: {} }), {});
});

test("refs are named by kind", () => {
  assert.deepEqual(refInfo("refs/heads/main"), { kind: "branch", name: "main" });
  assert.deepEqual(refInfo("refs/pull/12/merge"), { kind: "pull request", name: "#12" });
});

test("a vouch note names a workflow signer, not a person", () => {
  const vouch = "https://tinkerglass.org/attestation/vouch/v1";
  assert.match(predicateNote(vouch, { issuer: "https://token.actions.githubusercontent.com" }) ?? "", /workflow/);
  assert.match(predicateNote(vouch, { issuer: "https://github.com/login/oauth" }) ?? "", /person/);
  assert.match(predicateNote(vouch) ?? "", /could not be verified/, "no identity claims nothing");
});
