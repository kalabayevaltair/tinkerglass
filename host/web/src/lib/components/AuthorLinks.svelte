<script lang="ts">
  import Icon, { type IconName } from "./Icon.svelte";
  import { safeModLink } from "#web/mod-catalog.ts";
  import type { ModAuthor } from "#core/mod/manifest.ts";

  let { authors }: { authors: (ModAuthor | string)[] } = $props();
  const fields: { key: "github" | "x" | "mastodon" | "discord" | "website"; icon: IconName; label: string }[] = [
    { key: "github", icon: "github", label: "GitHub" }, { key: "x", icon: "x", label: "X" },
    { key: "mastodon", icon: "mastodon", label: "Mastodon" }, { key: "discord", icon: "discord", label: "Discord" },
    { key: "website", icon: "globe", label: "Website" },
  ];
</script>

{#each authors as author, i}{i ? ", " : ""}{typeof author === "string" ? author : author.name}{#if typeof author !== "string"}
    {#if author.email}<a class="author-link" href={`mailto:${author.email}`} aria-label={`${author.name}: email`} title="Email"><Icon name="mail" size={14} /></a>{/if}
    {#each fields as field}{@const url = safeModLink(author[field.key])}
      {#if url}<a class="author-link" href={url} target={field.key === "github" ? "_blank" : undefined}
        rel={field.key === "github" ? "noopener noreferrer" : undefined}
        aria-label={`${author.name}: ${field.label}`} title={field.label}><Icon name={field.icon} size={14} /></a>{/if}
    {/each}
  {/if}{/each}

<style>
  .author-link { display: inline-flex; vertical-align: -2px; margin-left: 4px; color: var(--accent); }
</style>
