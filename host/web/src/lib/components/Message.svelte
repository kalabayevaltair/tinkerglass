<script lang="ts">
  // A message as text: its lines that start with "- " become a list under the sentence before
  // them; `backticks` mark a command, shown in the mono font.
  let { text }: { text: string } = $props();
  const lines = $derived(text.split("\n"));
  const lead = $derived(lines.filter((l) => !l.startsWith("- ")).join(" "));
  const items = $derived(lines.filter((l) => l.startsWith("- ")).map((l) => l.slice(2)));
  /** the text's alternating plain and `code` segments */
  const parts = (s: string) => s.split("`").map((t, i) => ({ t, code: i % 2 === 1 }));
</script>

  <span>{#each parts(lead) as p}{#if p.code}<code>{p.t}</code>{:else}{p.t}{/if}{/each}</span>
  {#if items.length}<ul class="message-list">{#each items as item}<li>{#each parts(item) as p}{#if p.code}<code>{p.t}</code>{:else}{p.t}{/if}{/each}</li>{/each}</ul>{/if}

<style>
  .message-list { margin: 4px 0 0; padding-left: 20px; }
</style>
