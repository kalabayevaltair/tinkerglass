<script lang="ts">
  import Icon from "./Icon.svelte";
  import VerifiedBadge from "./VerifiedBadge.svelte";
  import { loadAttestations } from "#web/mod-proxy.ts";
  import { decodeStatement, type AttestationStatement, type AttestationVerdict } from "#core/sigstore.ts";
  import { assessBundle, TRUST_LABELS, type TrustRole } from "#core/mod/trust.ts";
  import { predicateLabel, predicateNote, provenanceView } from "#web/attestation-view.ts";
  import { highlightJson } from "#web/json-highlight.ts";
  import type { ModSource } from "#core/mod/source.ts";

  type Item = { statement: AttestationStatement; verdict: AttestationVerdict; roles: TrustRole[]; githubId?: number };
  let { digest, source, id, archiveUrl, repoUrl, tag }: {
    digest: string; source: ModSource; id: string; archiveUrl?: string; repoUrl?: string; tag?: string;
  } = $props();
  let items = $state<Item[]>([]);
  let loading = $state(true);
  let error = $state("");

  $effect(() => {
    const current = digest, currentSource = source, currentTag = tag ?? "", currentId = id;
    let active = true;
    loading = true; error = ""; items = [];
    loadAttestations(currentSource, currentTag, currentId, current)
      .then((bundles) => Promise.all(bundles.map(async ({ bundle, githubId }): Promise<Item> => {
        const { verdict, roles } = await assessBundle(bundle, currentSource, currentTag, current);
        return { statement: decodeStatement(bundle), verdict, roles, ...(githubId !== undefined ? { githubId } : {}) };
      })))
      .then((value) => {
        if (active) items = value.sort((a, b) => (b.verdict.signedAt?.getTime() ?? 0) - (a.verdict.signedAt?.getTime() ?? 0));
      },
        (e) => { if (active) error = e instanceof Error ? e.message : String(e); })
      .finally(() => { if (active) loading = false; });
    return () => { active = false; };
  });

  const when = (date: Date) => date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
</script>

<section class="card section">
  <h2>Attestations</h2>
  {#if loading}<p class="small muted" role="status">Loading and verifying attestations…</p>
  {:else if error}<p role="alert">{error}</p>
  {:else if !items.length}<p class="small muted">No attestations are stored for this archive.</p>
  {:else}
    <p class="small muted">
      Verified in this browser against the Sigstore public-good trust root: the signature, the certificate chain, the
      transparency log entry, and who signed it. A mod is trusted when it was built in the tinkerglass organization or a maintainer vouches for it. This shows who built the archive and from what, not that the mod is safe.
    </p>
    <div class="list">
    {#each items as { statement, verdict, roles, githubId }, i (i)}
      {@const view = provenanceView(statement, verdict.identity)}
      <details class="att" class:failed={!verdict.verified} open={!verdict.verified}>
        <summary>
          <span class="caret" aria-hidden="true"></span>
          <h3 title={predicateNote(statement.predicateType, verdict.identity)}>{predicateLabel(statement.predicateType)}</h3>
          <span class="meta">
            {#if view.repo}<span>{view.repo.name}</span>{/if}
            {#if view.ref}<span>{view.ref.name}</span>{/if}
            {#if view.commit}<span class="mono">{view.commit.short}</span>{/if}
          </span>
          <span class="badges">
            {#if verdict.verified}
              <span class="badge ok" title="Signature, certificate chain and transparency log verified"><VerifiedBadge size={13} /> Verified</span>
            {:else}
              <span class="badge bad"><Icon name="alert" size={13} /> Not verified</span>
            {/if}
            {#each roles as role (role)}<span class="badge ok">{TRUST_LABELS[role]}</span>{/each}
            {#if verdict.verified && !roles.length}<span class="badge bad" title="Valid signature, but not by this repository's workflow, the organization or a maintainer">Unrecognized signer</span>{/if}
            {#if verdict.signedAt}<time class="badge neutral" title="Signed" datetime={verdict.signedAt.toISOString()}>{when(verdict.signedAt)}</time>{/if}
            {#if repoUrl}<a class="badge neutral link" href={githubId ? `${repoUrl}/attestations/${githubId}` : `${repoUrl}/attestations`}
              title={githubId ? "Open this attestation on GitHub" : "Open the repository's attestations on GitHub"}><Icon name="github" size={13} /> GitHub ↗</a>{/if}
          </span>
        </summary>

        <div class="body">
          {#if !verdict.verified}<p class="reason" role="alert">{verdict.error}</p>{/if}
          <div class="panes">
            {#if view.repo}
              <section class="pane">
                <h4>Source</h4>
                <a class="ref" href={view.repo.url}><Icon name="github" size={16} /> {view.repo.name}</a>
                <div class="chips">
                  {#if view.ref}
                    {#if view.ref.url}<a class="chip" href={view.ref.url} title={`Open ${view.ref.kind} on GitHub`}><span class="kind">{view.ref.kind}</span> {view.ref.name}</a>
                    {:else}<span class="chip"><span class="kind">{view.ref.kind}</span> {view.ref.name}</span>{/if}
                  {/if}
                  {#if view.commit}
                    {#if view.commit.url}<a class="chip" href={view.commit.url} title="Open commit on GitHub"><span class="kind">commit</span> <span class="mono">{view.commit.short}</span></a>
                    {:else}<span class="chip"><span class="kind">commit</span> <span class="mono">{view.commit.short}</span></span>{/if}
                  {/if}
                  {#if view.visibility}<span class="chip"><span class="kind">visibility</span> {view.visibility}</span>{/if}
                </div>
              </section>
            {/if}

            {#each statement.subjects as subject}
              <section class="pane wide">
                <h4>Subject</h4>
                {#if archiveUrl && subject.sha256 === digest}<a class="ref" href={archiveUrl} title="Download"><Icon name="file" size={16} /> {subject.name ?? "archive"}</a>
                {:else}<span class="ref"><Icon name="file" size={16} /> {subject.name ?? "archive"}</span>{/if}
                <div class="chips"><span class="chip hash" title="SHA-256"><span class="kind">sha256</span> <span class="mono">{subject.sha256}</span></span></div>
              </section>
            {/each}

            {#if view.workflow || view.run || view.trigger || view.runner}
              <section class="pane">
                <h4>Build by</h4>
                {#if view.workflow}
                  {#if view.workflow.url}<a class="ref mono" href={view.workflow.url}>{view.workflow.name}</a>
                  {:else}<span class="ref mono">{view.workflow.name}</span>{/if}
                {/if}
                <div class="chips">
                  {#if view.trigger}<span class="chip" title="Triggering event"><span class="kind">trigger</span> {view.trigger}</span>{/if}
                  {#if view.runner}<span class="chip" class:warn={view.runner.selfHosted}><span class="kind">runner</span> {view.runner.label}</span>{/if}
                  {#if view.buildType}<span class="chip"><span class="kind">type</span> {view.buildType}</span>{/if}
                  {#if view.run}<a class="chip" href={view.run.url}><span class="kind">run</span> {view.run.label} ↗</a>{/if}
                </div>
              </section>
            {/if}

            {#if view.signer || view.issuer || verdict.identity?.subject}
              <section class="pane">
                <h4>Signed by</h4>
                {#if view.signer}<a class="ref mono" href={view.signer.url}>{view.signer.name}</a>
                {:else if verdict.identity?.subject}<span class="ref">{verdict.identity.subject}</span>{/if}
                <div class="chips">
                  {#if view.signer}<span class="chip" title="Version (commit or tag) of the signing workflow"><span class="kind">version</span> <span class="mono">{view.signer.version.length > 20 ? view.signer.version.slice(0, 7) : view.signer.version}</span></span>{/if}
                  {#if view.issuer}<span class="chip" title="Identity provider that vouched for the signer"><span class="kind">issuer</span> {view.issuer}</span>{/if}
                  {#if verdict.logIndex !== undefined}<a class="chip" href={`https://search.sigstore.dev/?logIndex=${verdict.logIndex}`}
                    title="Look up the signature in the Rekor transparency log"><span class="kind">log</span> {verdict.logIndex} ↗</a>{/if}
                </div>
              </section>
            {/if}
          </div>

          <details class="stmt">
            <summary>Statement</summary>
            <pre><code>{#each highlightJson(statement.predicate) as token}<span class={token.kind}>{token.text}</span>{/each}</code></pre>
          </details>
        </div>
      </details>
    {/each}
    </div>
  {/if}
</section>

<style>
  .list { display: grid; gap: 8px; margin-top: 12px; }
  .att { border: 1px solid var(--line); border-radius: var(--r); background: var(--surface); min-width: 0; }
  .att.failed { border-color: color-mix(in srgb, var(--warn) 50%, var(--line)); }
  .att > summary { display: grid; grid-template-columns: 14px auto minmax(0, 1fr) auto; align-items: center; gap: 12px;
    padding: 10px 14px; cursor: pointer; list-style: none; }
  .att > summary::-webkit-details-marker { display: none; }
  .att > summary:hover { background: var(--surface-2); border-radius: var(--r); }
  .caret { width: 7px; height: 7px; border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted); transform: rotate(-45deg); transition: transform 0.15s; }
  .att[open] > summary .caret { transform: rotate(45deg); }
  .badges { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 4px 6px; }
  h3 { margin: 0; font-size: 14px; }
  .badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 5px; font-size: 11.5px; font-weight: 600; white-space: nowrap; }
  .badge.ok { background: var(--ok-soft); color: var(--ok); }
  .badge.bad { background: var(--warn-soft); color: var(--warn); }
  .badge.neutral { background: var(--surface-2); color: var(--muted); font-weight: 500; }
  .badge.link { color: var(--accent); font-weight: 600; text-decoration: none; }
  .badge.link:hover { text-decoration: underline; }
  .meta { display: flex; gap: 0 8px; min-width: 0; overflow: hidden; color: var(--muted); font-size: 12.5px; white-space: nowrap; }
  .meta > span { overflow: hidden; text-overflow: ellipsis; }
  .meta > span + span::before { content: "·"; margin-right: 8px; }
  .body { display: grid; gap: 12px; padding: 4px 14px 14px 40px; min-width: 0; }
  .panes { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .pane { display: grid; align-content: start; gap: 8px; min-width: 0; padding: 12px 14px; border-radius: var(--r-sm); background: var(--surface-2); }
  .pane.wide { grid-column: 1 / -1; }
  h4 { margin: 0; color: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: 0.07em; text-transform: uppercase; }
  .ref { display: inline-flex; align-items: center; gap: 6px; min-width: 0; font-weight: 600; font-size: 13.5px; overflow-wrap: anywhere; }
  a.ref { color: var(--accent); text-decoration: none; }
  a.ref:hover { text-decoration: underline; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--line);
    background: var(--surface); color: var(--ink); font-size: 12px; font-weight: 600; text-decoration: none; }
  a.chip { color: var(--accent); }
  a.chip:hover { border-color: var(--line-strong); }
  .chip.warn { color: var(--warn); background: var(--warn-soft); border-color: transparent; }
  .chip.hash { overflow-wrap: anywhere; word-break: break-all; }
  .kind { color: var(--muted); font-weight: 500; }
  .reason { margin: 0; color: var(--warn); font-size: 13px; }
  .mono, code { font-family: var(--f-mono); }
  .small { margin: 0; font-size: 12.5px; }
  .stmt > summary { cursor: pointer; color: var(--muted); font-size: 13px; font-weight: 600; }
  pre { box-sizing: border-box; width: 100%; max-width: 100%; margin: 8px 0 0; padding: 14px; overflow-x: auto; border-radius: 10px; background: var(--surface-2); font-size: 12px; }
  pre code { font-size: inherit; overflow-wrap: normal; }
  .key { color: var(--accent); }
  .string { color: var(--accent-2); }
  .number { color: var(--warn); }
  .literal { color: var(--bad); }
  @media (max-width: 640px) {
    .att > summary { grid-template-columns: 14px minmax(0, 1fr); }
    .meta, .badges { grid-column: 2; justify-content: flex-start; }
    .body { padding-left: 14px; }
  }
</style>
