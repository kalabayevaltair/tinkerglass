<script lang="ts">
  import { addBrowserRepository } from "#web/mod-proxy.ts";
  import { app } from "#web/app.svelte.ts";
  import ErrorNote from "./ErrorNote.svelte";
  import type { KnownMod } from "#core/mod/proxy.ts";

  let { sources, disabled = false, onadd, onremove, onbusychange }: {
    sources: string[];
    disabled?: boolean;
    onadd: (mods: KnownMod[]) => void;
    onremove: (url: string) => void;
    onbusychange: (busy: boolean) => void;
  } = $props();

  let url = $state("");
  let busy = $state(false);
  let error = $state("");

  async function add(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    try {
      busy = true;
      onbusychange(true);
      const mods = await addBrowserRepository(url, sources, app.fw?.version ?? "", app.bundle?.meta.sdk, app.allowUntrusted, app.fw?.platform);
      onadd(mods);
      url = "";
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      onadd([]);
    } finally {
      busy = false;
      onbusychange(false);
    }
  }
</script>

<section class="card options" aria-labelledby="repository-heading">
  <div>
    <h3 id="repository-heading">Add a Mod from a Git Repository</h3>
    <p class="small muted">Enter one GitHub repository URL with the "tinkerglass-mod" topic to add its latest release.</p>
  </div>
  <form onsubmit={add}>
    <label>Repository URL
      <input type="text" inputmode="url" bind:value={url} disabled={disabled || busy} required
        placeholder="https://github.com/owner/repository" />
    </label>
    <button type="submit" disabled={disabled || busy}>Add mod</button>
  </form>
  {#if busy}<p class="small muted" role="status">Fetching and verifying the release…</p>{/if}
  {#if error}<ErrorNote title="Could not add the mod" text={error} ondismiss={() => { error = ""; }} />{/if}
  {#if sources.length}
    <div>
      <h4>Selected repositories</h4>
      <ul class="sources">
        {#each sources as source (source)}
          <li>
            <span class="mono">{source}</span>
            <button type="button" class="ghost" disabled={disabled || busy} onclick={() => onremove(source)}
              aria-label={`Remove ${source}`}>Remove</button>
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</section>

<style>
  .options { gap: 14px; }
  h3 + p { margin-top: 5px; }
  form { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
  label { display: grid; gap: 6px; flex: 1 1 260px; min-width: 0; font-weight: 620; }
  input { width: 100%; }
  .sources { display: grid; gap: 8px; list-style: none; padding: 8px 0 0; margin: 0; }
  .sources li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 10px; }
  .sources .mono { min-width: 0; overflow-wrap: anywhere; }
</style>
