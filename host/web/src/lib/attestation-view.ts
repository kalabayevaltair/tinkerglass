import { GITHUB_ACTIONS_ISSUER, type AttestationIdentity, type AttestationStatement } from "#core/sigstore.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown) => typeof value === "string" && value ? value : undefined;

export function predicateLabel(type: string | undefined): string {
  switch (type) {
    case "https://slsa.dev/provenance/v1":
    case "https://slsa.dev/provenance/v0.2": return "Build provenance";
    case "https://spdx.dev/Document": return "SBOM (SPDX)";
    case "https://cyclonedx.org/bom": return "SBOM (CycloneDX)";
    case "https://tinkerglass.org/attestation/vouch/v1": return "Maintainer vouch";
    default: return type ?? "Attestation";
  }
}

export function predicateNote(type: string | undefined, identity: AttestationIdentity = {}): string | undefined {
  switch (type) {
    case "https://slsa.dev/provenance/v1":
    case "https://slsa.dev/provenance/v0.2": return "Where and how this archive was built.";
    case "https://tinkerglass.org/attestation/vouch/v1": return !identity.issuer
      ? "Someone vouched for this archive; who could not be verified."
      : identity.issuer === GITHUB_ACTIONS_ISSUER
        ? "A repository's workflow vouched for this archive on behalf of its maintainers."
        : "A person signed in with their own account and vouched for this archive.";
    default: return undefined;
  }
}

export interface ProvenanceView {
  repo?: { name: string; url: string };
  ref?: { kind: "tag" | "branch" | "pull request" | "ref"; name: string; url?: string };
  commit?: { short: string; url?: string };
  /** workflow file in the source repository */
  workflow?: { name: string; url?: string };
  /** (reusable) workflow that signed, from the signing certificate */
  signer?: { name: string; version: string; url?: string };
  trigger?: string;
  runner?: { label: string; selfHosted: boolean };
  visibility?: string;
  run?: { label: string; url: string };
  issuer?: string;
  buildType?: string;
}

const ISSUERS: Record<string, string> = { "https://token.actions.githubusercontent.com": "GitHub Actions" };
// GitHub's runner_environment values; the certificate carries the same two
const RUNNERS: Record<string, { label: string; selfHosted: boolean }> = {
  "github-hosted": { label: "GitHub-hosted runner", selfHosted: false },
  "self-hosted": { label: "Self-hosted runner", selfHosted: true },
};

export function refInfo(ref: string): NonNullable<ProvenanceView["ref"]> {
  const tag = /^refs\/tags\/(.+)$/.exec(ref), branch = /^refs\/heads\/(.+)$/.exec(ref), pull = /^refs\/pull\/(\d+)\//.exec(ref);
  if (tag) return { kind: "tag", name: tag[1] };
  if (branch) return { kind: "branch", name: branch[1] };
  if (pull) return { kind: "pull request", name: `#${pull[1]}` };
  return { kind: "ref", name: ref };
}

const httpUrl = (value: string | undefined) => {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
  } catch { return undefined; }
};

/** `https://github.com/o/r/.github/workflows/f.yml@ref` -> its parts */
function workflowRef(uri: string | undefined) {
  const m = /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/(.+?)@(.+)$/.exec(uri ?? "");
  return m ? { repo: m[1], path: m[2], ref: m[3] } : undefined;
}

/** Combine the signed statement with the certificate's claims into what a reader wants to see. */
export function provenanceView(statement: AttestationStatement, identity: AttestationIdentity = {}): ProvenanceView {
  const p = object(statement.predicate) ? statement.predicate : {};
  const slsa = statement.predicateType === "https://slsa.dev/provenance/v1";
  const build = slsa && object(p.buildDefinition) ? p.buildDefinition : {};
  const run = slsa && object(p.runDetails) ? p.runDetails : {};
  const external = object(build.externalParameters) ? build.externalParameters : {};
  const workflow = object(external.workflow) ? external.workflow : {};
  const internal = object(build.internalParameters) && object(build.internalParameters.github) ? build.internalParameters.github : {};
  const dependency = Array.isArray(build.resolvedDependencies) ? build.resolvedDependencies.find(object) : undefined;
  const view: ProvenanceView = {};

  const repoUrl = httpUrl(str(workflow.repository) ?? identity.repository);
  if (repoUrl) view.repo = { name: repoUrl.pathname.replace(/^\/|\/$/g, ""), url: repoUrl.href.replace(/\/$/, "") };
  const ref = str(workflow.ref) ?? identity.ref;
  if (ref) {
    view.ref = refInfo(ref);
    if (view.repo) {
      const path = view.ref.name.split("/").map(encodeURIComponent).join("/");
      const page = { tag: `releases/tag/${path}`, branch: `tree/${path}`, "pull request": `pull/${view.ref.name.slice(1)}`, ref: "" }[view.ref.kind];
      if (page) view.ref.url = `${view.repo.url}/${page}`;
    }
  }
  const sha = (object(dependency?.digest) ? str(dependency.digest.gitCommit) : undefined) ?? identity.repositoryDigest;
  if (sha) view.commit = { short: sha.slice(0, 7), ...(view.repo ? { url: `${view.repo.url}/commit/${sha}` } : {}) };
  const path = str(workflow.path);
  if (path) view.workflow = { name: path, ...(view.repo ? { url: `${view.repo.url}/blob/${sha ?? ref ?? "HEAD"}/${path}` } : {}) };

  const signer = workflowRef(identity.signer ?? identity.subject);
  if (signer) view.signer = {
    name: new URL(signer.repo).pathname.slice(1) + "/" + signer.path, version: signer.ref,
    url: `${signer.repo}/blob/${identity.signerDigest ?? signer.ref}/${signer.path}`,
  };
  const trigger = str(internal.event_name) ?? identity.trigger;
  if (trigger) view.trigger = trigger;
  const runner = str(internal.runner_environment) ?? identity.runner;
  if (runner) view.runner = RUNNERS[runner] ?? { label: runner, selfHosted: false };
  if (identity.visibility) view.visibility = identity.visibility;
  const runUrl = httpUrl(str(object(run.metadata) ? run.metadata.invocationId : undefined) ?? identity.runUrl);
  if (runUrl) {
    const id = /\/runs\/(\d+)/.exec(runUrl.pathname)?.[1];
    view.run = { url: runUrl.href, label: id ?? "" };
  }
  if (identity.issuer) view.issuer = ISSUERS[identity.issuer] ?? identity.issuer;
  const type = str(build.buildType);
  if (type) view.buildType = type === "https://actions.github.io/buildtypes/workflow/v1" ? "GitHub Actions workflow" : type;
  return view;
}
