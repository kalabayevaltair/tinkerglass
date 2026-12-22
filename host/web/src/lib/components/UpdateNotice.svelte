<script lang="ts">
  // "A new version is ready": the switch happens only on this click, never during an operation.
  import { app } from "#web/app.svelte.ts";
  import { updates } from "#web/update.svelte.ts";
</script>

{#if (updates.waiting || updates.stale) && !updates.dismissed}
  <div class="update" role="status">
    <p>
      <strong>{updates.stale ? "tinkerglass was updated in another tab." : "A new version of tinkerglass is ready."}</strong>
      {#if app.busy}Reload when “{app.busy}” is done.{:else if updates.blocked}Another tinkerglass tab is busy; reload when it is done.{:else if app.g}Reloading disconnects the goggles; connect again afterwards.{/if}
    </p>
    <div class="row">
      <button class="primary" onclick={() => updates.reload()} disabled={!!app.busy}>Reload</button>
      <button class="link" onclick={() => (updates.dismissed = true)}>Later</button>
    </div>
  </div>
  <!-- room to scroll the end of the page out from under the notice -->
  <div class="room" aria-hidden="true"></div>
{/if}

<style>
  .update {
    position: fixed; z-index: 15; right: 16px; bottom: max(16px, env(safe-area-inset-bottom, 0px)); max-width: 420px;
    display: grid; gap: 10px; padding: 14px 16px; border-radius: var(--r);
    background: var(--surface); border: 1px solid var(--accent); box-shadow: 0 10px 30px rgb(0 0 0 / 0.18);
    font-size: 14px;
  }
  .room { height: 150px; }
  @media (max-width: 600px) { .update { left: 12px; right: 12px; bottom: max(12px, env(safe-area-inset-bottom, 0px)); max-width: none; } }
</style>
