<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { resolve } from "$app/paths";
  import { app } from "#web/app.svelte.ts";
  import { device } from "#core/contract.ts";
  import type { Manifest } from "#core/mod/manifest.ts";
  import type { InstalledMod } from "#core/mod/installed.ts";
  import { CatalogDraft } from "#web/marketplace-draft.svelte.ts";
  import {
    listKnownMods,
    type KnownMod,
  } from "#web/mod-proxy.ts";
  import {
    availableUpdates,
    catalogChoices,
    catalogReleases,
    compatibleManifest,
    filterMods,
    isInstalledRelease,
    isLegacyMod,
    modSelectionKey,
    modVariantKey,
    versionOptions,
    LOCAL_VERSION,
    type ListedMod,
  } from "#web/mod-catalog.ts";
  import AvailableMod from "./AvailableMod.svelte";
  import { TRUST_POLICY } from "#core/mod/trust.ts";
  import ErrorNote from "./ErrorNote.svelte";
  import MultiSelect from "./MultiSelect.svelte";
  import Icon from "./Icon.svelte";

  type LocalMod = { id: string; directory: string; manifest?: Manifest };
  let {
    onselect,
    onversion,
    onkeep,
    selectedVariants = {},
    disabled = false,
    selected = [],
    revision = 0,
    locals = [],
    selectedLocal = [],
    onselectLocal,
    browseAllWhenDisconnected = false,
    installed = [],
    removed = [],
    onselectInstalled,
    recommended = [],
    draft = new CatalogDraft(),
  }: {
    onselect?: (mod: KnownMod, selected: boolean) => void;
    onversion?: (mod: KnownMod) => void;
    onkeep?: (id: string) => void;
    selectedVariants?: Record<string, string>;
    disabled?: boolean;
    selected?: string[];
    revision?: number;
    locals?: LocalMod[];
    selectedLocal?: string[];
    onselectLocal?: (id: string) => void;
    browseAllWhenDisconnected?: boolean;
    installed?: InstalledMod[];
    removed?: string[];
    onselectInstalled?: (id: string, selected: boolean) => void;
    recommended?: string[];
    draft?: CatalogDraft;
  } = $props();
  const firmwareVersion = $derived(app.fw?.version ?? "");
  const sdk = $derived(app.bundle?.meta.sdk ?? device.sdk);
  let loading = $state(true);
  let error = $state("");
  let loadRevision = 0;
  const permitted = $derived(
    draft.mods.filter((mod) => app.allowUntrusted || mod.trusted),
  );
  const choices = $derived(
    catalogChoices(
      draft.mods,
      installed,
      app.allowUntrusted,
      device.platform,
      firmwareVersion,
      browseAllWhenDisconnected,
      sdk,
    ),
  );
  const installedVariants = $derived(
    Object.fromEntries(
      choices
        .filter((mod) => isInstalledRelease(mod, installed))
        .map((mod) => [modSelectionKey(mod), modVariantKey(mod)]),
    ),
  );
  function versionsFor(mod: KnownMod) {
    return choices.filter(
      (choice) => choice.source.url === mod.source.url && choice.id === mod.id,
    );
  }
  // a local build counts as chosen when picked, or when it is installed and nothing else replaces it
  function localActive(id: string): boolean {
    return (
      selectedLocal.includes(id) ||
      (installed.some((mod) => mod.id === id && !!mod.local) &&
        !removed.includes(id) &&
        !selected.some((key) => key.endsWith(`\0${id}`)))
    );
  }
  function toggleLocalItem(id: string) {
    if (!selectedLocal.includes(id) && localActive(id))
      onselectInstalled?.(id, true);
    else onselectLocal?.(id);
  }
  function chooseVersion(mod: KnownMod) {
    draft.variants = { ...draft.variants, [modSelectionKey(mod)]: modVariantKey(mod) };
    if (localActive(mod.id)) onselect?.(mod, false);
    else onversion?.(mod);
  }
  // installed before the marketplace, or installed locally without Developer mode: replaced by a marketplace release, or removed
  const legacyIds = $derived(
    new Set(installed.filter(isLegacyMod).map((mod) => mod.id)),
  );
  const localUntrustedIds = $derived(
    new Set(
      installed
        .filter((mod) => !!mod.local && !app.allowUntrusted && !locals.some((item) => item.id === mod.id))
        .map((mod) => mod.id),
    ),
  );
  const available = $derived.by<ListedMod[]>(() => {
    if (!draft.loaded) return [];
    const localMods = locals.filter(
      (mod) =>
        !!mod.manifest &&
        compatibleManifest(
          mod.manifest,
          device.platform,
          firmwareVersion,
          browseAllWhenDisconnected,
          sdk,
        ),
    );
    const remote =
      !error
        ? catalogReleases(choices, {
            ...draft.variants,
            ...installedVariants,
            ...selectedVariants,
          })
        : [];
    return [
      // a local checkout of a listed mod is one more version in that mod's dropdown
      ...localMods
        .filter((mod) => !remote.some((item) => item.id === mod.id))
        .map((mod): ListedMod => ({ kind: "local", mod })),
      ...(onselectInstalled
        ? installed
            .filter((mod) =>
              isLegacyMod(mod) || localUntrustedIds.has(mod.id)
                ? !remote.some((item) => item.id === mod.id) &&
                  !localMods.some((item) => item.id === mod.id)
                : !(mod.local && localMods.some((item) => item.id === mod.id)) &&
                  !permitted.some(
                    (item) =>
                      item.id === mod.id &&
                      item.source.url === mod.release?.identity.source &&
                      item.tag === mod.release.identity.tag &&
                      item.sha256 === mod.release.identity.sha256,
                  ),
            )
            .map((mod): ListedMod => ({ kind: "installed", mod }))
        : []),
      ...remote.map(
        (mod): ListedMod => ({
          kind: "remote",
          mod,
          local: localMods.find((item) => item.id === mod.id),
        }),
      ),
    ];
  });
  function previousOf(item: ListedMod) {
    return item.kind === "remote"
      ? installed.find(
          (mod) =>
            mod.id === item.mod.id &&
            mod.release?.identity.source === item.mod.source.url,
        )
      : undefined;
  }
  // updates not chosen yet: one release each, only where the update is unambiguous
  const pendingUpdates = $derived(
    available.flatMap((item) => {
      if (item.kind !== "remote" || !onversion) return [];
      const previous = previousOf(item);
      const updates = previous
        ? availableUpdates(previous, versionsFor(item.mod))
        : [];
      return updates.length === 1 &&
        selectedVariants[modSelectionKey(item.mod)] !==
          modVariantKey(updates[0])
        ? [updates[0]]
        : [];
    }),
  );
  function matchesState(
    item: ListedMod,
    state: "installed" | "updates",
  ): boolean {
    if (state === "installed")
      return (
        item.kind === "installed" ||
        !!previousOf(item) ||
        (item.kind === "remote" && (legacyIds.has(item.mod.id) || localUntrustedIds.has(item.mod.id))) ||
        (item.kind === "local" &&
          installed.some((mod) => mod.id === item.mod.id))
      );
    const previous = previousOf(item);
    return (
      item.kind === "remote" &&
      !!previous &&
      availableUpdates(previous, versionsFor(item.mod)).length > 0
    );
  }
  const stateFiltered = $derived.by(() => {
    if (!draft.origin.length) return available;
    const sources = draft.origin.filter((value) => value === "local" || value === "remote");
    const bySource = sources.length
      ? new Set(filterMods(available, "", sources, "all", "name"))
      : new Set<ListedMod>();
    const states = draft.origin.filter(
      (value) => value === "installed" || value === "updates",
    );
    return available.filter(
      (item) =>
        bySource.has(item) || states.some((state) => matchesState(item, state)),
    );
  });
  const visible = $derived(
    filterMods(stateFiltered, draft.query, "all", draft.status, draft.sort, "all", draft.trust),
  );
  const filtered = $derived(
    !!draft.query.trim() ||
      draft.origin.length > 0 ||
      draft.status.length > 0 ||
      draft.trust.length > 0,
  );
  // a legacy or locally-installed mod (without Developer mode) starts out migrating to its marketplace release
  $effect(() => {
    if (!onselect || loading || error) return;
    for (const item of available) {
      if (
        item.kind !== "remote" ||
        item.mod.yanked !== undefined ||
        (!legacyIds.has(item.mod.id) && !localUntrustedIds.has(item.mod.id)) ||
        draft.preselected.has(item.mod.id)
      )
        continue;
      draft.preselected.add(item.mod.id);
      untrack(() => onselect(item.mod, false));
    }
  });
  // recommended: repository URLs; their mods start out selected (once, so unselecting one sticks)
  $effect(() => {
    if (!onselect || loading || error || !recommended.length) return;
    for (const item of available) {
      if (
        item.kind !== "remote" ||
        !recommended.includes(item.mod.source.url) ||
        draft.recommendedDone.has(modSelectionKey(item.mod))
      )
        continue;
      draft.recommendedDone.add(modSelectionKey(item.mod));
      if (item.mod.yanked === undefined && !untrack(() => itemSelected(item)))
        untrack(() => onselect(item.mod, false));
    }
  });
  function migration(
    item: ListedMod,
    isSelected: boolean,
  ): "migrate" | "remove" | "unlisted" | "local-untrusted" | undefined {
    const id = item.mod.id;
    if (removed.includes(id)) return "remove";
    if (legacyIds.has(id))
      return !isSelected ? "remove" : item.kind === "installed" ? "unlisted" : "migrate";
    if (localUntrustedIds.has(id))
      return !isSelected ? "remove" : item.kind === "installed" ? "local-untrusted" : "migrate";
    return undefined;
  }
  function itemSelected(item: ListedMod): boolean {
    const id = item.mod.id;
    const other = (key: string | null) =>
      selected.some((value) => value !== key && value.endsWith(`\0${id}`));
    if (item.kind === "local") return localActive(id);
    if (item.kind === "installed")
      return (
        !removed.includes(id) && !selectedLocal.includes(id) && !other(null)
      );
    const key = modSelectionKey(item.mod);
    return (
      (!!item.local && localActive(id)) ||
      selected.includes(key) ||
      (!!installedVariants[key] &&
        !removed.includes(id) &&
        !selectedLocal.includes(id) &&
        !other(key))
    );
  }
  // what select all acts on: the shown mods that can be toggled, one per mod ID
  const toggleable = $derived.by(() => {
    const ids = new Set<string>();
    return visible.filter((item) => {
      const handler =
        item.kind === "local"
          ? onselectLocal
          : item.kind === "installed"
            ? onselectInstalled
            : onselect || onselectLocal;
      if (
        !handler ||
        ids.has(item.mod.id) ||
        (item.kind === "remote" &&
          item.mod.yanked !== undefined &&
          !itemSelected(item))
      )
        return false;
      ids.add(item.mod.id);
      return true;
    });
  });
  const anySelected = $derived(toggleable.some(itemSelected));
  const allSelected = $derived(toggleable.every(itemSelected));
  function toggleAll(select: boolean) {
    for (const item of toggleable.filter(
      (entry) => itemSelected(entry) !== select,
    )) {
      const id = item.mod.id;
      if (item.kind === "local") toggleLocalItem(id);
      else if (item.kind === "installed")
        onselectInstalled?.(id, itemSelected(item));
      else if (item.local && localActive(id)) toggleLocalItem(id);
      else onselect?.(item.mod, itemSelected(item));
    }
  }
  const selectedCount = $derived(available.filter(itemSelected).length);
  function resetFilters() {
    draft.query = "";
    draft.origin = [];
    draft.status = [];
    draft.trust = [];
  }

  async function load() {
    const current = ++loadRevision;
    loading = true;
    error = "";
    try {
      const result = await listKnownMods();
      if (current === loadRevision) draft.mods = result;
    } catch (e) {
      if (current === loadRevision)
        error = e instanceof Error ? e.message : String(e);
    } finally {
      if (current === loadRevision) {
        loading = false;
        draft.loaded = true;
      }
    }
  }
  onMount(() => {
    void load();
  });
  $effect(() => {
    if (revision) void load();
  });
</script>

<p class="small muted">
  Each mod lives in its own repository. Only mods from the {TRUST_POLICY.org} organization
  or trusted by maintainers are shown by default.
</p>
{#if browseAllWhenDisconnected && !firmwareVersion}<p class="small muted">
    Connect goggles to filter by firmware compatibility.
  </p>{/if}
<div class="catalog-controls">
  <label>
    Search mods
    <input
      type="search"
      bind:value={draft.query}
      placeholder="Name, author, description…"
    />
  </label>
  <MultiSelect
    label="Source"
    placeholder="All sources"
    bind:selected={draft.origin}
    options={[
      { value: "local", label: "Local" },
      { value: "remote", label: "Remote" },
      { value: "installed", label: "Installed" },
      { value: "updates", label: "Update available" },
    ]}
  />
  <MultiSelect
    label="Stability"
    placeholder="All mods"
    bind:selected={draft.status}
    options={[
      { value: "stable", label: "Stable" },
      { value: "alpha", label: "Alpha" },
      { value: "beta", label: "Beta" },
      { value: "eol", label: "End of life" },
    ]}
  />
  <MultiSelect
    label="Trust"
    placeholder="Any"
    bind:selected={draft.trust}
    options={[
      { value: "provenance", label: "Built by GitHub Actions" },
      { value: "org", label: "Built by tinkerglass" },
      { value: "maintainer", label: "Trusted by maintainers" },
    ]}
  />
  <label>
    Sort by
    <select bind:value={draft.sort}>
      <option value="name">Name</option><option value="stars">
        Stars
      </option><option value="downloads">Downloads</option><option
        value="attestations"
      >
        Attestations
      </option>
      <option value="author">Author</option>
    </select>
  </label>
</div>
{#if error}<ErrorNote
    title="Could not load the mods"
    text={error}
    onretry={load}
  />
{:else if draft.loaded && !available.length}<p class="empty small muted" role="status">
    No mods available.
  </p>
{/if}
{#if available.length}
  <div class="list-head">
    <div class="chips">
      <span class="chip" aria-live="polite">
        <Icon name="filter" size={16} /> Showing {visible.length} of {available.length}
        mods
      </span>
      {#if selectedCount}<span class="chip accent">
          <Icon name="check" size={16} />
          {selectedCount}
          {selectedCount === 1 ? "mod" : "mods"} selected
        </span>{/if}
      {#if pendingUpdates.length}
        <button
          type="button"
          class="tool orange"
          {disabled}
          onclick={() => pendingUpdates.forEach(chooseVersion)}
        >
          <Icon name="download" size={16} /> Update all ({pendingUpdates.length})
        </button>
      {/if}
    </div>
    <div class="actions">
      {#if filtered}
        <button type="button" class="tool" onclick={resetFilters}>
          <Icon name="refresh" size={16} /> Reset filters
        </button>
      {/if}
      {#if toggleable.length && !allSelected}
        <button
          type="button"
          class="tool"
          {disabled}
          onclick={() => toggleAll(true)}
        >
          <Icon name="checks" size={16} /> Select all
        </button>
      {/if}
      {#if anySelected}
        <button
          type="button"
          class="tool"
          {disabled}
          onclick={() => toggleAll(false)}
        >
          <Icon name="close" size={16} /> Deselect all
        </button>
      {/if}
    </div>
  </div>
{/if}
{#if available.length && !visible.length}<p
    class="empty small muted"
    role="status"
  >
    No mods match these filters.
  </p>{/if}
{#if visible.length}
  <ul class="mods" aria-label="Available mods">
    {#each visible as item (item.kind === "local" ? `local:${item.mod.id}` : item.kind === "installed" ? `installed:${item.mod.id}` : `remote:${modSelectionKey(item.mod)}`)}
      <li>
        {#if item.kind === "local"}
          <AvailableMod
            id={item.mod.id}
            manifest={item.mod.manifest}
            local
            selected={localActive(item.mod.id)}
            versions={versionOptions([], () => false, item.mod)}
            versionValue={LOCAL_VERSION}
            migration={migration(item, localActive(item.mod.id))}
            detailHref={resolve(
              "/mod/local/[[dir]]",
              item.mod.directory
                ? { dir: encodeURIComponent(item.mod.directory) }
                : {},
            )}
            {disabled}
            onselect={onselectLocal
              ? () => toggleLocalItem(item.mod.id)
              : undefined}
          />
        {:else if item.kind === "installed"}
          {@const isSelected = itemSelected(item)}
          <AvailableMod
            id={item.mod.id}
            version={item.mod.version}
            manifest={item.mod.release?.manifest ??
              item.mod.local?.meta.manifest}
            local={!!item.mod.local}
            selected={isSelected}
            {disabled}
            migration={migration(item, isSelected)}
            onselect={() => onselectInstalled?.(item.mod.id, isSelected)}
          />
        {:else}
          {@const key = modSelectionKey(item.mod)}
          {@const previous = installed.find(
            (mod) =>
              mod.id === item.mod.id &&
              mod.release?.identity.source === item.mod.source.url,
          )}
          {@const updates = previous
            ? availableUpdates(previous, versionsFor(item.mod))
            : []}
          {@const localSelected = !!item.local && localActive(item.mod.id)}
          {@const isSelected = itemSelected(item)}
          <AvailableMod
            id={item.mod.id}
            manifest={item.mod.manifest}
            source={item.mod.source}
            tag={item.mod.tag}
            stars={item.mod.stars}
            downloads={item.mod.downloads}
            attestations={item.mod.attestations}
            trust={item.mod.trust}
            migration={migration(item, isSelected)}
            versions={versionOptions(
              versionsFor(item.mod),
              (release) =>
                isInstalledRelease({ ...item.mod, ...release }, installed),
              item.local,
            )}
            versionValue={localSelected
              ? LOCAL_VERSION
              : modVariantKey(item.mod)}
            onversion={(variant) => {
              if (variant === LOCAL_VERSION) {
                if (item.local && !localSelected) onselectLocal?.(item.mod.id);
                return;
              }
              const mod = versionsFor(item.mod).find(
                (choice) => modVariantKey(choice) === variant,
              );
              if (mod) chooseVersion(mod);
            }}
            detailHref={`${resolve("/mod/[host]/[owner]/[repo]/[tag]", { host: new URL(item.mod.source.url).hostname, owner: item.mod.source.owner, repo: item.mod.source.repo, tag: item.mod.tag })}?mod=${encodeURIComponent(item.mod.id)}&sha256=${item.mod.sha256}`}
            yanked={item.mod.yanked}
            update={updates.length
              ? {
                  version: updates[0].version,
                  chosen: selectedVariants[key] === modVariantKey(updates[0]),
                }
              : undefined}
            selected={isSelected}
            {disabled}
            onselect={localSelected
              ? () => toggleLocalItem(item.mod.id)
              : onselect
                ? () => onselect?.(item.mod, isSelected)
                : undefined}
          >
            {#if isSelected && !localSelected && selectedVariants[key] && selectedVariants[key] !== modVariantKey(item.mod)}
              <ErrorNote
                title="Version unavailable"
                text="Selected release variant is no longer available or compatible. Select another version."
              />
              <button
                type="button"
                {disabled}
                onclick={() => chooseVersion(item.mod)}
              >
                <Icon name="refresh" size={16} /> Use {item.mod.tag}
              </button>
            {/if}
            {#if onkeep && previous && updates.length && isSelected}
              <div class="update">
                <p class="small">
                  Update available: {updates[0].version} (installed: {previous.version})
                </p>
                <div class="row">
                  <button
                    type="button"
                    {disabled}
                    aria-pressed={!selectedVariants[key]}
                    onclick={() => onkeep?.(previous.id)}
                  >
                    <Icon name="check" size={16} /> Keep {previous.version}
                  </button>
                  {#if updates.length === 1}
                    <button
                      type="button"
                      {disabled}
                      aria-pressed={selectedVariants[key] ===
                        modVariantKey(updates[0])}
                      onclick={() => chooseVersion(updates[0])}
                    >
                      <Icon name="download" size={16} /> Install {updates[0]
                        .version}
                    </button>
                  {:else}
                    <span class="small">Choose an update variant above.</span>
                  {/if}
                </div>
              </div>
            {/if}
          </AvailableMod>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .catalog-controls {
    display: grid;
    grid-template-columns: minmax(200px, 2fr) repeat(4, minmax(135px, 1fr));
    gap: 12px;
  }
  .catalog-controls label {
    display: grid;
    gap: 5px;
    font-size: 13px;
    font-weight: 620;
    min-width: 0;
  }
  .catalog-controls input,
  .catalog-controls select {
    width: 100%;
    min-width: 0;
  }
  .catalog-controls select {
    box-sizing: border-box;
    padding: 9px 11px;
    border-radius: 10px;
    border: 1px solid var(--line-strong);
    background: var(--surface);
    font: inherit;
    font-weight: 400;
  }
  @media (min-width: 701px) {
    .catalog-controls input,
    .catalog-controls select {
      height: 41px;
    }
  }
  .catalog-controls input {
    font: inherit;
    font-size: 15px;
    padding: 9px 11px;
    border-radius: 10px;
    border: 1px solid var(--line-strong);
    background: var(--surface);
    color: var(--ink);
  }
  .list-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .chips,
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .tool,
  .chip {
    min-height: 34px;
    padding: 6px 12px;
    border-radius: 10px;
    font: 620 13px/1 var(--f-ui);
    gap: 6px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--muted);
  }
  .chip.accent {
    border-color: color-mix(in srgb, var(--accent) 35%, transparent);
    background: var(--accent-soft);
    color: var(--accent);
  }
  @media (max-width: 700px) {
    .catalog-controls {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .catalog-controls label:first-child {
      grid-column: 1 / -1;
    }
    .catalog-controls input {
      font-size: 16px;
    }
  }
  .mods {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 14px;
    grid-template-columns: repeat(auto-fit, minmax(min(290px, 100%), 1fr));
  }
  .empty {
    display: grid;
    justify-items: start;
    gap: 10px;
    padding: 18px;
    border: 1px dashed var(--line-strong);
    border-radius: var(--r);
    background: var(--surface);
  }
  .update {
    display: grid;
    gap: 8px;
  }
  .orange {
    background: #f28c28;
    border-color: transparent;
    color: #1f1100;
    font-weight: 700;
  }
  .orange:hover:not(:disabled) {
    background: #f59b45;
    border-color: transparent;
    color: #1f1100;
  }
</style>
