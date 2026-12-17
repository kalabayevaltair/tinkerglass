<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { app, localMods } from "#web/app.svelte.ts";
  import { marketplaceDraft } from "#web/marketplace-draft.svelte.ts";
  import { fitsRamInstall } from "#core/plan.ts";
  import type { KnownMod } from "#core/mod/proxy.ts";
  import {
    DEFAULT_MODS,
    isLegacyMod,
    localCheckoutSha256,
    marketplaceSelection,
    modSelectionKey,
    modVariantKey,
  } from "#web/mod-catalog.ts";
  import AddRepository from "./AddRepository.svelte";
  import ModCatalog from "./ModCatalog.svelte";
  import ErrorNote from "./ErrorNote.svelte";
  import ExperimentalWarning from "./ExperimentalWarning.svelte";
  import ModReview from "./ModReview.svelte";
  import UsbClaimNote from "./UsbClaimNote.svelte";

  let busy = $state(false);
  let adding = $state(false);
  let error = $state("");
  let catalogRevision = $state(0);
  let snapshotLoading = $state(marketplaceDraft.snapshot === null);
  let snapshotError = $state("");
  let fileInput = $state<HTMLInputElement | null>(null);
  const installed = $derived(marketplaceDraft.snapshot?.mods ?? []);
  const locals = $derived(
    localMods.map(({ id, directory }) => ({
      id,
      directory,
      manifest: app.localBundle?.meta.mods.find((mod) => mod.manifest.id === id)
        ?.manifest,
      sha256: localCheckoutSha256(app.localBundle, id),
    })),
  );
  const selected = $derived(marketplaceDraft.selectedMods.map(modSelectionKey));
  const selectedVariants = $derived(
    Object.fromEntries(
      marketplaceDraft.selectedMods.map((mod) => [modSelectionKey(mod), modVariantKey(mod)]),
    ),
  );
  const sources = $derived([
    ...new Set(marketplaceDraft.selectedMods.map((mod) => mod.source.url)),
  ]);

  $effect(() => {
    if (!fileInput || !marketplaceDraft.files.length || typeof DataTransfer === "undefined") return;
    const dt = new DataTransfer();
    for (const file of marketplaceDraft.files) dt.items.add(file);
    fileInput.files = dt.files;
  });

  async function loadInstalled() {
    if (marketplaceDraft.snapshot === null) snapshotLoading = true;
    snapshotError = "";
    try {
      marketplaceDraft.snapshot = await app.installedSnapshot();
    } catch (e) {
      snapshotError = e instanceof Error ? e.message : String(e);
    } finally {
      snapshotLoading = false;
    }
  }
  onMount(() => {
    void loadInstalled();
    if (localMods.length) void app.loadLiveBundle().catch(() => {});
  });
  onDestroy(() => {
    void app.releaseMarketplace();
  });

  function toggleMod(mod: KnownMod, isSelected: boolean) {
    const next = marketplaceSelection(
      mod,
      isSelected,
      installed,
      marketplaceDraft.selectedMods,
      marketplaceDraft.remove,
    );
    marketplaceDraft.selectedMods = next.requests;
    marketplaceDraft.remove = next.removed;
    marketplaceDraft.selectedLocal = marketplaceDraft.selectedLocal.filter((id) => id !== mod.id);
    marketplaceDraft.invalidate();
  }
  function toggleLocal(id: string) {
    const wasSelected = marketplaceDraft.selectedLocal.includes(id);
    marketplaceDraft.selectedLocal = wasSelected
      ? marketplaceDraft.selectedLocal.filter((item) => item !== id)
      : [...marketplaceDraft.selectedLocal, id];
    marketplaceDraft.selectedMods = marketplaceDraft.selectedMods.filter((item) => item.id !== id);
    marketplaceDraft.remove =
      wasSelected && installed.some((item) => item.id === id)
        ? [...new Set([...marketplaceDraft.remove, id])]
        : marketplaceDraft.remove.filter((item) => item !== id);
    marketplaceDraft.invalidate();
  }
  function selectVersion(mod: KnownMod) {
    const key = modSelectionKey(mod);
    const previous = installed.find(
      (item) =>
        item.id === mod.id && item.release?.identity.source === mod.source.url,
    );
    if (
      selected.includes(key) ||
      (previous && !marketplaceDraft.remove.includes(mod.id) && !marketplaceDraft.selectedLocal.includes(mod.id))
    ) {
      marketplaceDraft.selectedMods = marketplaceDraft.selectedMods.filter((item) => item.id !== mod.id);
      if (
        !previous?.release ||
        previous.release.identity.tag !== mod.tag ||
        previous.release.identity.sha256 !== mod.sha256
      )
        marketplaceDraft.selectedMods = [...marketplaceDraft.selectedMods, mod];
    }
    marketplaceDraft.invalidate();
  }
  function addMods(mods: KnownMod[]) {
    for (const mod of mods) {
      marketplaceDraft.selectedMods = [
        ...marketplaceDraft.selectedMods.filter((item) => item.id !== mod.id),
        mod,
      ];
      marketplaceDraft.selectedLocal = marketplaceDraft.selectedLocal.filter((id) => id !== mod.id);
      marketplaceDraft.remove = marketplaceDraft.remove.filter((id) => id !== mod.id);
    }
    marketplaceDraft.invalidate();
    catalogRevision++;
  }
  function removeSource(url: string) {
    marketplaceDraft.selectedMods = marketplaceDraft.selectedMods.filter((mod) => mod.source.url !== url);
    marketplaceDraft.invalidate();
  }
  function keepVersion(id: string) {
    marketplaceDraft.selectedMods = marketplaceDraft.selectedMods.filter((mod) => mod.id !== id);
    marketplaceDraft.selectedLocal = marketplaceDraft.selectedLocal.filter((item) => item !== id);
    marketplaceDraft.remove = marketplaceDraft.remove.filter((item) => item !== id);
    marketplaceDraft.invalidate();
  }
  async function prepare() {
    marketplaceDraft.invalidate();
    const token = marketplaceDraft.revision;
    busy = true;
    error = "";
    try {
      const preview = await app.previewMarketplace(
        marketplaceDraft.selectedMods,
        marketplaceDraft.remove,
        marketplaceDraft.files,
        marketplaceDraft.snapshot,
        marketplaceDraft.selectedLocal,
      );
      if (token === marketplaceDraft.revision) marketplaceDraft.preview = preview;
    } catch (e) {
      if (token === marketplaceDraft.revision) error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
      catalogRevision++;
    }
  }
  function apply(ram: boolean) {
    if (!marketplaceDraft.preview) return;
    const selected = marketplaceDraft.preview.prepared.plan.mods
      .filter((mod) => !mod.manifest.id.startsWith("core."))
      .map((mod) => mod.manifest.id);
    void app.install(selected, {
      ram,
      marketplace: marketplaceDraft.preview,
      downgrade: !!marketplaceDraft.preview.downgrade,
    });
  }
</script>

<div class="install-page">
  <header class="card intro">
    <div class="heading">
      <span class="eyebrow">Marketplace</span>
      <h2>{installed.length ? "Install or remove mods" : "Install mods"}</h2>
      <p class="muted">
        Check mods to install or keep them, uncheck installed mods to remove them, then review the plan.
      </p>
    </div>
    {#if !app.status?.installed}<ExperimentalWarning />{/if}
    {#if app.legacy?.running}
      <p class="note warn" role="alert">
        natartos is running. Restart the goggles before installing.
      </p>
    {:else if app.legacy?.present}
      <p class="note plain">
        Installing replaces natartos. A temporary install leaves it alone.
      </p>
    {/if}
    <p class="note info">
      Mods run with device privileges. Check each repository or ZIP before
      installing. Settings and data are kept.
    </p>
  </header>

  <section class="section" aria-labelledby="marketplace-heading">
    <div class="section-heading">
      <h3 id="marketplace-heading">Available mods</h3>
    </div>
    <p class="small muted">
      Click on a title for details and manifest.
    </p>
    {#if installed.some(isLegacyMod)}
      <p class="note info">
        Some installed mods predate the marketplace. Each one is selected with
        the release of the same mod and will be migrated to it; unselect a mod
        to remove it instead.
      </p>
    {/if}
    {#if snapshotLoading}<p class="small muted" role="status">
        Loading installed mods…
      </p>
    {:else if snapshotError}<ErrorNote
        title="Could not read the installed mods"
        text={snapshotError}
        onretry={loadInstalled}
      />
    {:else}
      <ModCatalog
        recommended={app.status?.installed ? [] : DEFAULT_MODS}
        onselect={toggleMod}
        onversion={selectVersion}
        onkeep={keepVersion}
        {selectedVariants}
        disabled={busy || adding}
        {selected}
        {installed}
        {locals}
        selectedLocal={marketplaceDraft.selectedLocal}
        onselectLocal={toggleLocal}
        removed={marketplaceDraft.remove}
        onselectInstalled={(id, isSelected) => {
          marketplaceDraft.remove = isSelected
            ? [...new Set([...marketplaceDraft.remove, id])]
            : marketplaceDraft.remove.filter((item) => item !== id);
          marketplaceDraft.selectedMods = marketplaceDraft.selectedMods.filter((item) => item.id !== id);
          marketplaceDraft.selectedLocal = marketplaceDraft.selectedLocal.filter((item) => item !== id);
          marketplaceDraft.invalidate();
        }}
        revision={catalogRevision}
        draft={marketplaceDraft.catalog}
      />
    {/if}
  </section>

  {#if app.allowUntrusted}
    <AddRepository
      {sources}
      disabled={busy || !!app.busy || snapshotLoading || !!snapshotError}
      onadd={addMods}
      onremove={removeSource}
      onbusychange={(value) => {
        adding = value;
      }}
    />
  {/if}

  {#if app.allowUntrusted}<section
      class="card options"
      aria-labelledby="zip-heading"
    >
      <div>
        <h3 id="zip-heading">Add Mod from ZIP file</h3>
        <p class="small muted">Choose mod release ZIPs not listed above.</p>
      </div>
      <label class="source-input">
        Mod ZIP files
        <input
          bind:this={fileInput}
          type="file"
          accept=".zip,application/zip"
          multiple
          disabled={busy || adding}
          onchange={(e) => {
            marketplaceDraft.files = Array.from(e.currentTarget.files ?? []);
            marketplaceDraft.invalidate();
          }}
        />
      </label>
    </section>{/if}

  {#if !marketplaceDraft.preview}
    <section class="card options" aria-labelledby="review-heading">
      <div class="heading">
        <span class="eyebrow">Next step</span>
        <h2 id="review-heading">Review changes</h2>
        <p class="small muted">Check the exact plan before anything is installed.</p>
      </div>
      <div class="row">
        <button
          class="primary"
          onclick={prepare}
          disabled={busy ||
            adding ||
            !!app.busy ||
            snapshotLoading ||
            !!snapshotError}
        >
          Preview
        </button>
        {#if app.status?.installed}<button
            class="ghost"
            onclick={() => {
              marketplaceDraft.reset();
              app.screen = "overview";
              void goto(resolve("/app"));
            }}
            disabled={busy || adding || !!app.busy}
          >
            Cancel
          </button>{/if}
      </div>
      {#if error}<ErrorNote
          title="Could not prepare the preview"
          text={error}
          ondismiss={() => {
            error = "";
          }}
          scroll
        />{/if}
      {#if app.claimError !== null}<UsbClaimNote scroll />{/if}
      {#if app.error}<ErrorNote
          text={app.error}
          ondismiss={() => {
            app.error = null;
          }}
          scroll
        />{/if}
    </section>
  {:else}
    {@const preview = marketplaceDraft.preview}
    <section class="card options" aria-label="Prepared plan">
      {#if preview.downgrade}
        <p class="note warn" role="alert">
          Platform downgrade: {preview.downgrade.from} → {preview.downgrade.to}.
          Review the retained mods before installing.
        </p>
      {/if}
      <ModReview
        prepared={preview.prepared}
        localIds={marketplaceDraft.selectedLocal}
        trustedIds={preview.trustedIds}
        currentVersion={preview.snapshot?.version ?? null}
        downgrade={!!preview.downgrade}
        endsTry={!!preview.snapshot?.ram}
      />
      <div class="row">
        <button
          class:primary={!preview.downgrade}
          class:danger={!!preview.downgrade}
          onclick={() => apply(false)}
          disabled={busy ||
            adding ||
            !!app.busy ||
            !!app.legacy?.running}
        >
          {preview.downgrade
            ? "Downgrade permanently"
            : preview.snapshot?.ram
              ? "End try and install permanently"
              : "Install permanently"}
        </button>
        <button
          onclick={() => apply(true)}
          disabled={busy ||
            adding ||
            !!app.busy ||
            !!app.legacy?.running ||
            !fitsRamInstall(preview.prepared.plan)}
        >
          Try until restart
        </button>
        <button
          class="ghost"
          onclick={() => {
            marketplaceDraft.invalidate();
          }}
          disabled={busy || !!app.busy}
        >
          Cancel
        </button>
      </div>
      {#if !fitsRamInstall(preview.prepared.plan)}<ErrorNote
          title="Too large for a temporary install"
          text="This plan exceeds the RAM install size limit."
        />{/if}
      {#if app.claimError !== null}<UsbClaimNote scroll />{/if}
      {#if app.error}<ErrorNote
          text={app.error}
          ondismiss={() => {
            app.error = null;
          }}
          scroll
        />{/if}
    </section>
  {/if}
</div>

<style>
  .install-page,
  .section {
    display: grid;
    gap: 18px;
    min-width: 0;
  }
  .intro,
  .options {
    gap: 14px;
  }
  .section-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .options h3 + p {
    margin-top: 5px;
  }
  .heading {
    display: grid;
    gap: 6px;
  }
  .heading p {
    margin: 0;
  }
  .source-input {
    display: grid;
    gap: 6px;
    min-width: 0;
    font-weight: 620;
  }
  input[type="file"] {
    width: 100%;
    min-width: 0;
  }
</style>
