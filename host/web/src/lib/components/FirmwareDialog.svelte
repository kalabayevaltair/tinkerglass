<script lang="ts">
  // The explicit "yes" for an untested firmware: at connect (before ADB is enabled over DUML)
  // or, when the connection came without that question, before the first install.
  import { app } from "#web/app.svelte.ts";
  import { platformName } from "#core/contract.ts";
  import Icon from "./Icon.svelte";
  const q = $derived(app.fwQuestion!);
</script>

<div class="scrim" role="presentation">
  <div class="card dialog" role="alertdialog" aria-labelledby="fw-title" aria-describedby="fw-body" aria-modal="true">
    <span class="ico"><Icon name="alert" size={28} /></span>
    <h2 id="fw-title">{q.fw.version ? `Firmware ${q.fw.version} is not tested` : "This firmware could not be identified"}</h2>
    <div id="fw-body" class="stack tight">
      {#if q.fw.latest}
        <p>
          tinkerglass is tested on firmware <strong>{q.fw.latest}</strong> only. On other versions the mods can crash the
          goggles' menu (it comes back by itself), and parts may not work.
        </p>
        <p><strong>The safe choice:</strong> update the goggles to {q.fw.latest} with DJI Fly, then come back.</p>
      {:else}
        <p>
          tinkerglass has no fully tested firmware for the <strong>{platformName(q.fw.platform)}</strong> yet. Mods can crash the
          goggles' menu (it comes back by itself), and parts may not work.
        </p>
      {/if}
      {#if q.when === "connect"}
        <p class="small muted">Continuing only turns on the goggles' developer access over USB; nothing else changes until you install.</p>
      {:else}
        <p class="small muted">If the mods misbehave, switching the goggles off and on again brings back their normal menu.</p>
      {/if}
    </div>
    <div class="row">
      <button class="primary" onclick={() => app.answerFirmware(false)}>Stop here</button>
      <button class="danger" onclick={() => app.answerFirmware(true)}>{q.when === "connect" ? "Continue anyway" : "Install anyway"}</button>
    </div>
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: color-mix(in srgb, var(--bg) 60%, rgb(0 0 0 / 0.35)); backdrop-filter: blur(3px); display: grid; padding: 16px; z-index: 20; overflow-y: auto; }
  /* auto margins centre it and, unlike place-items, never push its top off a short screen */
  .dialog { margin: auto; max-width: 560px; box-shadow: var(--shadow-lg); border-top: 5px solid var(--warn); padding: 26px; }
  .tight { gap: 8px; }
  .ico { display: inline-grid; place-items: center; width: 52px; height: 52px; border-radius: 14px; background: var(--warn-soft); color: var(--warn); }
</style>
