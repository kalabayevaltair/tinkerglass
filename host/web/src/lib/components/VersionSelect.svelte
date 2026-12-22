<script lang="ts">
  // A dropdown of a mod card (its version, or the repository it comes from), shared by the catalog cards and the detail page.
  import type { Snippet } from "svelte";
  import type { VersionOption } from "#web/mod-catalog.ts";

  let { options, value, onchange, disabled = false, note, label = "Version", name = "version" }: {
    options: VersionOption[];
    value: string;
    onchange?: (value: string) => void;
    disabled?: boolean;
    /** shown next to the label */
    note?: Snippet;
    label?: string;
    name?: string;
  } = $props();
</script>

{#if options.length}
  <label class="version"><span class="head">{label} {@render note?.()}</span>
    <select {name} {value} onchange={(event) => onchange?.(event.currentTarget.value)} {disabled}>
      {#each options as option (option.value)}
        <option value={option.value} disabled={option.disabled}>{option.label}</option>
      {/each}
    </select>
  </label>
{/if}

<style>
  .head { display: flex; align-items: center; gap: 6px; min-height: 20px; line-height: 1.2; }
  .version { position: relative; z-index: 2; display: grid; gap: 5px; font-size: 13px; font-weight: 620; }
</style>
