<script lang="ts">
  // The facts row of a mod, shared by the catalog cards and the detail page.
  import { modMaturity, type Manifest } from "#core/mod/manifest.ts";
  import { modReleaseUrl, type ModSource } from "#core/mod/source.ts";
  import { maturityLabel, isGitHubSource, safeModLink } from "#web/mod-catalog.ts";
  import Icon from "./Icon.svelte";
  import { isTrusted, trustReason, type ModTrust } from "#core/mod/trust.ts";
  import ModStats from "./ModStats.svelte";

  let { manifest, source, tag, stars = null, downloads = null, attestations = null, trust }: {
    manifest: Manifest;
    source?: ModSource;
    tag?: string;
    stars?: number | null;
    downloads?: number | null;
    attestations?: number | null;
    trust?: ModTrust;
  } = $props();

  const sourceUrl = $derived(source?.url ?? safeModLink(manifest.links?.source));
  const github = $derived(isGitHubSource(source, sourceUrl));
  const maturity = $derived(modMaturity(manifest));
</script>

<div class="facts">
  <ModStats {stars} {downloads} {attestations} {trust} />
  {#if sourceUrl}<a class="fact link" href={source && tag ? modReleaseUrl(source, tag) : sourceUrl}>{#if github}<Icon name="github" size={14} />{/if} {github ? "GitHub" : "Source"} ↗</a>{/if}
  {#if maturity !== "stable"}<span class="fact warn">{maturityLabel(maturity)}</span>{/if}
  {#if trust && !isTrusted(trust)}<span class="fact bad" title={trustReason(trust, attestations)}>Untrusted</span>{/if}
</div>

<style>
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; position: relative; z-index: 2; }
  .fact { display: inline-flex; align-items: center; gap: 4px; padding: 4px 9px; border-radius: 6px; background: var(--surface-2);
    color: var(--muted); font-size: 12px; font-weight: 600; }
  .fact.warn { background: var(--warn-soft); color: var(--warn); }
  .fact.bad { background: var(--bad-soft); color: var(--bad); }
  .link { color: var(--accent); text-decoration: none; }
  .link:hover { text-decoration: underline; }
</style>
