<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import type { Manifest } from "#core/mod/manifest.ts";
  import AuthorLinks from "./AuthorLinks.svelte";
  import type { ModSource } from "#core/mod/source.ts";
  import { isTrusted, type ModTrust } from "#core/mod/trust.ts";
  import type { VersionOption } from "#web/mod-catalog.ts";
  import Icon from "./Icon.svelte";
  import { modIcon } from "#web/mod-icons.ts";
  import ModFacts from "./ModFacts.svelte";
  import VersionSelect from "./VersionSelect.svelte";

  let { id, manifest, version, source, tag, versions = [], versionValue = "", onversion, repositories = [], repository = "", onrepository, stars = null, downloads = null, attestations = null, trust, origin, replaces, migration, yanked, update, local = false, selected = false, disabled = false, onselect, detailHref, children }: {
    id: string;
    manifest?: Manifest;
    version?: string;
    source?: ModSource;
    tag?: string;
    versions?: VersionOption[];
    versionValue?: string;
    /** every repository that lists this mod; offered only when there is more than one */
    repositories?: VersionOption[];
    repository?: string;
    onrepository?: (url: string) => void;
    onversion?: (variant: string) => void;
    stars?: number | null;
    downloads?: number | null;
    attestations?: number | null;
    trust?: ModTrust;
    /** the repository's owner, when the name alone could mislead (sourceLabel) */
    origin?: string;
    /** the owner of the repository of an installed mod with this ID that installing this replaces */
    replaces?: string;
    /** an install from before the marketplace or local build: what happens to it */
    migration?: "migrate" | "remove" | "unlisted" | "local-untrusted" | "incompatible";
    yanked?: string;
    /** a newer release of this installed mod: its version, and whether it is chosen */
    update?: { version: string; chosen: boolean };
    local?: boolean;
    selected?: boolean;
    disabled?: boolean;
    onselect?: () => void;
    detailHref?: string;
    children?: Snippet;
  } = $props();

  const icon = $derived(modIcon(id));
  const name = $derived(manifest?.name ?? id);
</script>

<article class="available" class:selected class:update={!!update}>
  <div class="top">
    <span class="mod-icon"><Icon name={icon} size={22} /></span>
    <div class="heading">
      <h3>{#if detailHref}<a href={detailHref} target={onselect ? "_blank" : undefined}
        rel={onselect ? "noopener" : undefined} aria-label={onselect ? `${name} details (opens in a new tab)` : undefined}>{name}</a>{:else}{name}{/if}</h3>
      {#if origin}<p class="origin" class:untrusted={!!trust && !isTrusted(trust)}>from {#if source}<a href={source.url} title={source.url}
        target={onselect ? "_blank" : undefined} rel={onselect ? "noopener" : undefined}>{origin}</a>{:else}<strong>{origin}</strong>{/if}</p>{/if}
      {#if manifest?.authors?.length}<p class="byline">by <AuthorLinks authors={manifest.authors} /></p>{/if}
    </div>
    {#if onselect}
      <label class="select">
        <input type="checkbox" checked={selected} onchange={(event) => { const box = event.currentTarget; onselect(); void tick().then(() => { box.checked = selected; }); }} disabled={disabled || (yanked !== undefined && !selected)}
          aria-label={`Select ${local ? "local" : "remote"} ${name}${manifest ? "" : ` (${id})`}`} />
      </label>
    {/if}
  </div>

  {#if manifest}
    <p class="summary">{manifest.summary}</p>
    <div class="meta">
    {#if repositories.length > 1}<VersionSelect label="Repository" name="repository" options={repositories} value={repository} onchange={onrepository} {disabled} />{/if}
    <VersionSelect options={versions} value={versionValue} onchange={onversion} {disabled}>
      {#snippet note()}{#if update}<span class="badge">{update.chosen ? `updating to ${update.version}` : `${update.version} available`}</span>{/if}{/snippet}
    </VersionSelect>
    <ModFacts {manifest} {source} {tag} {stars} {downloads} {attestations} {trust} />
    </div>
  {:else}
    <p class="small muted">Mod details unavailable in the current bundle.</p>
    {#if version}<div class="facts"><span class="fact">v{version}</span></div>{/if}
  {/if}

  {#if migration}
    <p class="migration" class:warn={migration !== "migrate"} role="status">
      <Icon name={migration === "migrate" ? "refresh" : "alert"} size={14} />
      {migration === "migrate" ? "Will be migrated to this marketplace release"
        : migration === "remove" ? "Will be removed"
        : migration === "local-untrusted" ? "Installed locally — select a marketplace release to replace it, or uncheck to remove it"
        : migration === "incompatible" ? "Built for another tinkerglass version and not in the marketplace: it will be removed"
        : "Not in the marketplace: unselect it to remove it"}
    </p>
  {/if}

  {#if replaces}
    <p class="migration warn" role="note">
      <Icon name="alert" size={14} />
      Same mod ID as the installed one from {replaces}: installing this replaces it
    </p>
  {/if}

  {#if yanked !== undefined}<p class="yanked" role="alert">Yanked{yanked ? `: ${yanked}` : ""}</p>{/if}

  {@render children?.()}
</article>

<style>
  .available { position: relative; display: flex; flex-direction: column; gap: 14px; min-width: 0; height: 100%; padding: 20px;
    border: 1px solid var(--line); border-radius: var(--r); background: var(--surface); box-shadow: var(--shadow);
    overflow-wrap: anywhere; transition: border-color 0.15s, box-shadow 0.15s; }
  .available:hover { border-color: var(--line-strong); }
  .badge { padding: 1px 6px; line-height: 1.2; border-radius: 5px; background: var(--update); color: var(--update-ink); font-size: 11px; font-weight: 700; }
  .available.selected { border-color: color-mix(in srgb, var(--accent) 70%, var(--line)); }
  .available.update { border-color: color-mix(in srgb, var(--update) 70%, var(--line)); background: color-mix(in srgb, var(--update) 7%, var(--surface)); }
  .top { display: flex; align-items: flex-start; gap: 12px; }
  .mod-icon { display: grid; place-items: center; flex: none; width: 42px; height: 42px; border-radius: 12px;
    color: var(--accent); background: var(--accent-soft); }
  .heading { display: grid; gap: 4px; flex: 1; min-width: 0; }
  .select { display: grid; place-items: center; flex: none; width: 44px; height: 44px; margin: -16px -16px 0 0; cursor: pointer; }
  .select:has(input:disabled) { cursor: not-allowed; }
  .select::after { content: ""; position: absolute; inset: 0; z-index: 1; cursor: pointer; }
  .select:has(input:disabled)::after { cursor: not-allowed; }
  .select input { position: relative; z-index: 2; appearance: none; width: 23px; height: 23px; margin: 0; cursor: inherit;
    border: 1px solid var(--line-strong); border-radius: 50%; background: var(--surface); display: grid; place-items: center;
    transition: background 0.15s, border-color 0.15s; }
  .select input::after { content: ""; width: 10px; height: 5px; margin-top: -2px; border-left: 2px solid var(--accent-ink);
    border-bottom: 2px solid var(--accent-ink); transform: rotate(-45deg) scale(0); transition: transform 0.12s; }
  .select input:checked { background: var(--accent); border-color: var(--accent); }
  .select input:checked::after { transform: rotate(-45deg) scale(1); }
  .select input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .select input:disabled { opacity: 0.5; }
  .available :global(a), .available :global(button) { position: relative; z-index: 2; }
  h3 { font-size: 17px; }
  h3 a { color: inherit; text-decoration: none; }
  h3 a:hover { color: var(--accent); text-decoration: underline; }
  .summary { color: var(--muted); line-height: 1.5; }
  .byline { color: var(--muted); font-size: 13px; }
  .origin { color: var(--muted); font-size: 13px; }
  .origin.untrusted { color: var(--bad); }
  .origin a, .origin strong { color: inherit; font-weight: 600; text-decoration: none; }
  .origin a:hover { text-decoration: underline; }
  .meta { display: grid; gap: 14px; margin-top: auto; }
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .fact { padding: 4px 9px; border-radius: 6px; background: var(--surface-2); color: var(--muted); font-size: 12px; font-weight: 600; }
  .migration { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-radius: var(--r-sm); background: var(--accent-soft); color: var(--accent); font-size: 13px; font-weight: 600; }
  .migration.warn { background: var(--warn-soft); color: var(--warn); }
  .yanked { padding: 10px 12px; border-radius: var(--r-sm); background: var(--bad-soft); color: var(--bad); font-size: 13px; }
  @media (max-width: 600px) {
    .available { padding: 16px; }
  }
</style>
