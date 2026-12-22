<script lang="ts">
  import type { LocalPlan, MarketplaceChange, MarketplacePlan } from "#core/mod/plan.ts";
  import { changeAction, platformAction, reviewWarnings } from "#web/mod-review.ts";
  import Icon from "./Icon.svelte";

  let { prepared, localIds = [], trustedIds = [], currentVersion = null, downgrade = false, endsTry = false }: {
    prepared: LocalPlan | MarketplacePlan; localIds?: string[]; trustedIds?: string[];
    /** tinkerglass' version on the goggles, null when it is not installed */
    currentVersion?: string | null;
    downgrade?: boolean;
    /** a temporary install is running: a persistent install ends it first */
    endsTry?: boolean;
  } = $props();
  const platform = $derived(platformAction(currentVersion, prepared.plan.version, downgrade));
  const platformLabels = { install: "Install", keep: "Keep", update: "Update", downgrade: "Downgrade" };
  const warnings = $derived(reviewWarnings(prepared, trustedIds));
  const names = $derived(new Map(prepared.plan.mods.map(({ manifest }) => [manifest.id, manifest.name])));
  const labels: Record<LocalPlan["changes"][number]["action"] | MarketplaceChange["action"] | "downgrade", string> = {
    keep: "Keep", add: "Add", update: "Update", "replace-source": "Change source", migrate: "Migrate",
    remove: "Remove", downgrade: "Downgrade", "add-local": "Add local", "replace-with-local": "Use local",
  };
  const changed = $derived(prepared.changes.filter((change) => changeAction(change) !== "keep"));
  const kept = $derived(prepared.changes.filter((change) => changeAction(change) === "keep"));
  const unchangedSummary = $derived.by(() => {
    const parts: string[] = [];
    if (platform === "keep") parts.push("tinkerglass");
    if (kept.length) parts.push(`${kept.length} ${kept.length === 1 ? "mod" : "mods"}`);
    return `Unchanged (${parts.join(" + ")})`;
  });
</script>

{#snippet platformCard()}
  <li class="change">
    <div class="change-head">
      <div class="title"><strong>tinkerglass</strong><span class="small muted">platform</span></div>
      <span class="pill" class:idle={platform === "keep"} class:warn={platform === "downgrade"}
        class:accent={platform === "install" || platform === "update"}>{platformLabels[platform]}</span>
    </div>
    <div class="versions">
      <span><span class="muted small">Current</span> {currentVersion ?? "Not installed"}</span>
      <span aria-hidden="true">→</span>
      <span><span class="muted small">Planned</span> {prepared.plan.version}</span>
    </div>
  </li>
{/snippet}

{#snippet modChange(change: LocalPlan["changes"][number] | MarketplaceChange)}
  {@const action = changeAction(change)}
  <li class="change">
    <div class="change-head">
      <div class="title"><strong>{names.get(change.id) ?? change.id}</strong><span class="small muted mono">{change.id}</span></div>
      <span class="pill" class:idle={action === "keep"} class:warn={action === "remove" || action === "downgrade"}
        class:accent={action !== "keep" && action !== "remove" && action !== "downgrade"}>{labels[action]}</span>
    </div>
    <div class="versions">
      <span><span class="muted small">Current</span> {change.from?.version ?? "Not installed"}</span>
      <span aria-hidden="true">→</span>
      <span><span class="muted small">Planned</span> {change.to?.version ?? "Removed"}</span>
    </div>
    {#if change.to?.capabilities.length}<p class="small"><strong>Declared behavior:</strong> {change.to.capabilities.join("; ")}</p>{/if}
    {#if change.to?.panel}<p class="small muted">Includes a web panel</p>{/if}
    <details>
      <summary>Source and verification</summary>
      {#each [{ label: "Current", value: change.from }, { label: "Planned", value: change.to }] as item (item.label)}
        {#if item.value}
          <div class="source">
            <strong>{item.label}</strong>
            {#if item.value.identity}
              <span>{item.value.identity.source} · {item.value.identity.tag}</span>
              <code>sha256:{item.value.identity.sha256}</code>
            {:else if item.value.localSha256}
              <span>{item.label === "Planned" && localIds.includes(change.id) ? "Local directory" : "Local archive"}</span><code>sha256:{item.value.localSha256}</code>
            {:else}
              <span>{item.label === "Current" ? "Legacy or local source unknown" : "Local directory"}</span>
            {/if}
          </div>
        {/if}
      {/each}
    </details>
  </li>
{/snippet}

<div class="review">
  <div class="review-header">
    <div><span class="eyebrow">Prepared plan</span><h3>Confirm changes</h3></div>
    <span class="small muted mono">{prepared.plan.dir}</span>
  </div>
  {#if warnings.experimental.length}
    <div class="note warn" role="alert">
      <Icon name="alert" />
      <strong>Experimental mods</strong>
      <span>{warnings.experimental.join(", ")} {warnings.experimental.length === 1 ? "is" : "are"} marked experimental and may behave unexpectedly.</span>
    </div>
  {/if}
  {#if warnings.untrusted.length}
    <div class="note warn" role="alert">
      <Icon name="shield" />
      <strong>Review third-party mods</strong>
      <span>{warnings.untrusted.join(", ")} {warnings.untrusted.length === 1 ? "does" : "do"} not come from the tinkerglass organization or a maintainer. Review their sources; mods run with device privileges.</span>
    </div>
  {/if}
  {#if endsTry || platform !== "keep" || changed.length}
    <ul class="changes" aria-label="Planned changes">
      {#if endsTry}
        <li class="change">
          <div class="change-head">
            <div class="title"><strong>Temporary install</strong><span class="small muted">first step</span></div>
            <span class="pill warn">End</span>
          </div>
          <p class="small muted">
            Installing persistently first ends the running temporary install: the stock UI returns,
            then this plan is applied. If the install fails, the goggles keep what was on them
            before the temporary install.
          </p>
        </li>
      {/if}
      {#if platform !== "keep"}{@render platformCard()}{/if}
      {#each changed as change (change.id)}{@render modChange(change)}{/each}
    </ul>
  {:else}
    <p class="small muted">No changes.</p>
  {/if}
  {#if platform === "keep" || kept.length}
    <details class="unchanged">
      <summary>{unchangedSummary}</summary>
      <ul class="changes" aria-label="Unchanged items">
        {#if platform === "keep"}{@render platformCard()}{/if}
        {#each kept as change (change.id)}{@render modChange(change)}{/each}
      </ul>
    </details>
  {/if}
  {#each prepared.plan.warnings as warning}
    <p class="note warn" role="alert">{warning}</p>
  {/each}
</div>

<style>
  .review { display: grid; gap: 14px; min-width: 0; }
  .review-header { display: flex; flex-wrap: wrap; align-items: end; justify-content: space-between; gap: 10px; }
  .review-header > div { display: grid; gap: 6px; }
  .review-header .mono { overflow-wrap: anywhere; }
  .changes { display: grid; gap: 10px; list-style: none; padding: 0; margin: 0; }
  .change { display: grid; gap: 10px; min-width: 0; padding: 14px 16px; border: 1px solid var(--line);
    border-radius: var(--r-sm); background: var(--surface-2); overflow-wrap: anywhere; }
  .change-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; min-width: 0; }
  .versions { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
  details { font-size: 13px; border-top: 1px solid var(--line-strong); padding-top: 8px; }
  details.unchanged { border-top: 0; padding-top: 0; }
  details.unchanged > summary { cursor: pointer; font-weight: 560; }
  details.unchanged > .changes { margin-top: 10px; }
  summary { color: var(--muted); }
  .source { display: grid; gap: 3px; padding-top: 8px; }
  code { overflow-wrap: anywhere; }
</style>
