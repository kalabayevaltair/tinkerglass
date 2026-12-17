<script lang="ts">
  import { onMount } from "svelte";
  import { app, localModIds, localMods } from "#web/app.svelte.ts";
  import { modsCatalogDraft } from "#web/marketplace-draft.svelte.ts";
  import ModCatalog from "#web/components/ModCatalog.svelte";

  let localError = $state("");
  const locals = $derived(
    localMods.map(({ id, directory }) => ({
      id,
      directory,
      manifest: app.localBundle?.meta.mods.find((mod) => mod.manifest.id === id)
        ?.manifest,
    })),
  );

  async function loadLocalMods() {
    localError = "";
    try {
      await app.loadLiveBundle();
    } catch (e) {
      localError = e instanceof Error ? e.message : String(e);
    }
  }
  onMount(() => {
    if (localModIds.length) void loadLocalMods();
  });
</script>

<svelte:head><title>tinkerglass — mods</title></svelte:head>

<section class="wrap stack page">
  <h1>Mods</h1>
  {#if localError}<div>
      <p role="alert">Local mod details: {localError}</p>
      <button onclick={loadLocalMods}>Retry</button>
    </div>{/if}
  <ModCatalog {locals} browseAllWhenDisconnected draft={modsCatalogDraft} />
</section>

<style>
  .page {
    padding-block: 32px 40px;
  }
</style>
