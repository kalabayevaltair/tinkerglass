<script lang="ts">
  import "../app.css";
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { app } from "#web/app.svelte.ts";
  import Icon from "#web/components/Icon.svelte";
  import UpdateNotice from "#web/components/UpdateNotice.svelte";
  import { connection } from "#web/connection.svelte.ts";
  import { firmwareWarning } from "#web/firmware.ts";
  import { COLORS, DARK } from "#web/pwa.ts";
  import { DISCORD_URL, IS_DEV, PREVIEW_PR, PREVIEW_TITLE, PREVIEW_URL, REPO_URL, SITE_URL, SOURCE, VERSION } from "#web/site.ts";
  import { nextThemeMode, themeColorFor, themeLabel } from "#web/theme.ts";
  import { theme } from "#web/theme.svelte.ts";
  import { updates } from "#web/update.svelte.ts";
  let { children } = $props();

  onMount(() => {
    const stopTheme = theme.start();
    updates.idle = () => !app.g && !app.busy;   // nothing connected, nothing running: a switch costs nothing
    void updates.start();
    return stopTheme;
  });
  // phones: the firmware warning stays on screen, its explanation opens on a tap
  let explain = $state(typeof matchMedia === "undefined" || matchMedia("(min-width: 600px)").matches);
  const fwWarn = $derived(firmwareWarning(connection.fw, connection.connected));
  const here = (p: string) => page.url.pathname.endsWith(p) ? "page" : undefined;
  // the app's state is in this bundle anyway (UpdateNotice); the header shows whether the mods run
  const running = $derived(connection.connected && app.running && !app.lost);
</script>

<svelte:head>
  <title>tinkerglass</title>
  <!-- browser and installed-app title bar: the page background (app.css --bg; previews: --warn-soft) -->
  {#if theme.mode === "system"}
    <meta name="theme-color" media="(prefers-color-scheme: light)" content={SOURCE === "preview" ? COLORS.warnSoft : COLORS.bg} />
    <meta name="theme-color" media="(prefers-color-scheme: dark)" content={SOURCE === "preview" ? DARK.warnSoft : DARK.bg} />
  {:else}
    <meta name="theme-color" content={themeColorFor(theme.mode, SOURCE === "preview")} />
  {/if}
</svelte:head>

<div class="banners">
  {#if SOURCE === "preview"}
    <div class="preview" role="alert">
      <div class="wrap">
        <div class="pv-top"><Icon name="alert" size={18} /><span class="pv-head">
          {#if IS_DEV}
            <strong>Development build: latest main branch, not a release.</strong>
          {:else}
            <strong>Unchecked code: a preview of
              {#if PREVIEW_URL}<a href={PREVIEW_URL} target="_blank" rel="noopener">pull request #{PREVIEW_PR}</a>{:else}a pull request{PREVIEW_PR ? ` (#${PREVIEW_PR})` : ""}{/if}.</strong>
            {#if PREVIEW_TITLE}<span class="pv-title" title={PREVIEW_TITLE}>{PREVIEW_TITLE}</span>{/if}
          {/if}
        </span></div>
        {#if IS_DEV}
          <span class="pv-body">This build may be unstable; use <a href={SITE_URL}>tinkerglass.org</a> for normal use. "Try" runs it until the goggles restart.</span>
          <!-- Temporary notice during the mod marketplace rollout; remove once settled. -->
          <span class="pv-body pv-note"><strong>Temporary notice:</strong> Expect occasional issues and breakage here while the mod marketplace is being rolled out. The current state is already on <a href={SITE_URL}>tinkerglass.org</a>, so please use that instead.</span>
        {:else}
          <span class="pv-body">Nobody has reviewed it yet. Use it only if you trust the change. "Try" runs it until the goggles restart.</span>
        {/if}
      </div>
    </div>
  {/if}
  {#if fwWarn}
    <div class="fw" role="alert" data-testid="fw-warning">
      <details class="wrap fw-in" bind:open={explain}>
        <summary><Icon name="alert" size={24} /><strong>{fwWarn.title}: mods may not work</strong><span class="why">Why?</span></summary>
        <span>{fwWarn.body}</span>
      </details>
    </div>
  {/if}
</div>

<header class="top">
  <div class="wrap top-in">
    <a class="brand" href={resolve("/")}>
      <!-- the two-lens mark of docs/images/mark.svg, in the theme's colours -->
      <svg viewBox="66 132 380 248" width="46" height="30" aria-hidden="true"><defs><linearGradient id="brand" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--accent)"/><stop offset="1" stop-color="var(--accent-2)"/></linearGradient></defs><circle cx="190" cy="256" r="104" fill="none" stroke="url(#brand)" stroke-width="40"/><circle cx="190" cy="256" r="38" fill="var(--accent)"/><circle cx="322" cy="256" r="104" fill="none" stroke="url(#brand)" stroke-width="40" opacity="0.45"/></svg>
      tinkerglass
    </a>
    <!-- the app is the centrepiece: always in the middle, the same on every page; it is lit
         while you are in it, and a green dot on its corner says the mods run (the dot is out of
         the layout flow, so the header never changes size or moves) -->
    <a class="app" href={resolve("/app")} aria-current={here("/app/") || here("/app/install/")}>
      <Icon name={connection.connected ? "monitor" : "plug"} size={18} /> App
      {#if running}<span class="dot live" title="The mods are running"></span><span class="sr">(the mods are running)</span>{/if}
    </a>
    <nav class="row">
      <a href={resolve("/mods")} aria-current={here("/mods/")}>Mods</a>
      <a class="hide-xs" href={resolve("/about")} aria-current={here("/about/")}>About</a>
      <button
        type="button"
        class="theme-btn ghost"
        onclick={() => theme.cycle()}
        aria-label={`Theme: ${themeLabel(theme.mode)} (switch to ${themeLabel(nextThemeMode(theme.mode))})`}
        title={`Theme: ${themeLabel(theme.mode)} (switch to ${themeLabel(nextThemeMode(theme.mode))})`}
      >
        <Icon name={theme.mode === "light" ? "sun" : theme.mode === "dark" ? "moon" : "contrast"} size={18} />
      </button>
    </nav>
  </div>
</header>

<main>{@render children()}</main>

<footer>
  <div class="wrap foot">
    <div class="cols">
      <div class="col">
        <h3>tinkerglass</h3>
        <ul>
          <li><a href={resolve("/app")}>App</a></li>
          <li><a href={resolve("/mods")}>Mods</a></li>
          <li><a href={resolve("/about")}>About, credits and licenses</a></li>
        </ul>
      </div>
      <div class="col">
        <h3>Source</h3>
        <ul>
          <li><a href={REPO_URL}>tinkerglass <span class="muted">· Mods, App, CLI</span></a></li>
          <li><a href="https://github.com/tinkerglass-org/eyepiece-pc">eyepiece-pc <span class="muted">· The PC side of PC Display</span></a></li>
          <li><a href="https://codeberg.org/tinkerglass">Codeberg <span class="muted">· Mirror</span></a></li>
        </ul>
      </div>
      <div class="col">
        <h3>Community</h3>
        <ul>
          <li><a class="ext" href={DISCORD_URL}><Icon name="discord" size={16} /> Discord <span class="muted">· Chat and help</span></a></li>
          <li><a class="ext" href="{REPO_URL}/issues"><Icon name="github" size={16} /> Issues <span class="muted">· Report a problem</span></a></li>
        </ul>
      </div>
    </div>
    <!-- toolya's attribution must stay in the footer (its AGPL section 7(b) term, see NOTICE) -->
    <p class="fine muted">
      <span>
        tinkerglass {VERSION} is <a class="plain" href="{REPO_URL}/blob/main/LICENSE">free software</a>, based on
        toolya - <a class="plain" href="https://toolya.dev">https://toolya.dev</a> and <a class="plain" href="https://github.com/grom-labs/natartos">natartos</a>,
        not affiliated with, authorized, or endorsed by DJI. No tracking.
      </span>
    </p>
  </div>
</footer>

<UpdateNotice />

<style>
  /* stay on screen while scrolling, on every page */
  .banners { position: sticky; top: 0; z-index: 10; }
  .preview { background: var(--warn-soft); color: var(--ink); font-size: 15px; padding-block: 8px; border-bottom: 3px solid var(--warn); }
  .preview a { color: inherit; text-decoration: underline; }
  .preview .pv-top { padding-block: 4px; display: flex; gap: 8px; align-items: center; color: var(--ink); }
  .preview .pv-top :global(svg) { color: var(--warn); flex: none; }
  .preview span { display: block; padding-bottom: 4px; }
  /* always shown (the banner does not collapse), lined up with the text next to the icon */
  .preview .pv-body { padding-left: 26px; }
  .preview .pv-note { margin-left: 26px; padding-left: 0; margin-top: 4px; padding-top: 6px; border-top: 1px solid color-mix(in srgb, var(--warn) 35%, transparent); }
  /* the PR's title on a second line, one line long (the full title on hover and on the PR) */
  .preview .pv-head { display: flex; flex-direction: column; min-width: 0; padding-bottom: 0; }
  .preview .pv-title { padding-bottom: 0; font-size: 0.93em; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fw { background: var(--warn); color: var(--surface); padding-block: 12px; box-shadow: 0 4px 14px rgb(0 0 0 / 0.15); }
  .fw summary { display: flex; gap: 12px; align-items: center; font-weight: inherit; list-style: none; }
  .fw summary::-webkit-details-marker { display: none; }
  .fw summary :global(svg) { flex: none; }
  .fw .why { margin-left: auto; padding: 0 0 0 8px; font-size: 13.5px; text-decoration: underline; }
  .fw details[open] .why { display: none; }
  .fw strong { font-size: 16.5px; }
  .fw span { display: block; font-size: 14px; max-width: 90ch; padding: 4px 0 2px 36px; }
  .top { border-bottom: 1px solid var(--line); background: color-mix(in srgb, var(--surface) 82%, transparent); backdrop-filter: blur(10px) saturate(1.4); }
  /* brand left, the app in the middle, the rest right: three columns, so nothing moves between pages */
  .top-in { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 16px; padding-block: 12px; }
  .brand { display: inline-flex; gap: 10px; align-items: center; font-weight: 760; font-size: 19px; color: var(--ink); text-decoration: none; letter-spacing: -0.02em; justify-self: start; }
  nav { gap: 4px; justify-self: end; flex-wrap: nowrap; }
  nav a { color: var(--muted); text-decoration: none; font-weight: 600; padding: 8px 12px; border-radius: 8px; transition: background-color 0.15s, color 0.15s; }
  nav a:hover { color: var(--ink); background: var(--accent-soft); }
  nav a[aria-current="page"] { color: var(--accent); background: var(--accent-soft); }
  .theme-btn { width: 38px; height: 38px; min-height: 0; padding: 0; border-radius: 8px; color: var(--muted); }
  .app { position: relative; display: inline-flex; align-items: center; gap: 8px; padding: 10px 26px; border-radius: 999px; font-weight: 720; font-size: 16px; text-decoration: none;
    background: var(--accent) var(--grad); color: var(--accent-ink); box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.2), var(--glow);
    transition: box-shadow 0.2s, transform 0.15s, filter 0.15s; }
  .app:hover { filter: brightness(1.08) saturate(1.1); transform: translateY(-1px); }
  .app:active { transform: translateY(0); }
  /* on its page: a ring in the header's colour, then the accent */
  .app[aria-current="page"] { box-shadow: 0 0 0 3px var(--surface), 0 0 0 5px var(--accent), var(--glow); }
  /* running: a bright green dot with a white rim on the pill's corner */
  .app .dot { position: absolute; top: 3px; right: 3px; color: var(--live-dot); width: 10px; height: 10px; outline: 2px solid rgb(255 255 255 / 0.9); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  main { min-height: 62vh; }
  footer { border-top: 1px solid var(--line); margin-top: 56px; background: linear-gradient(180deg, var(--surface-2), var(--bg) 70%); position: relative; }
  footer::before { content: ""; position: absolute; inset: -1px 0 auto; height: 2px; background: var(--grad); opacity: 0.7; }
  .foot { padding-block: 32px 36px; display: grid; gap: 24px; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr)); gap: 24px; }
  .col h3 { font-size: 12px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); font-weight: 650; margin-bottom: 10px; }
  .col ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .col a { text-decoration: none; font-weight: 580; }
  .col a:hover { text-decoration: underline; }
  .col .muted { font-weight: 400; }
  .col .ext { display: inline-flex; align-items: center; gap: 7px; }
  .fine a.plain { color: inherit; text-decoration: none; }
  .fine a.plain:hover { text-decoration: underline; }
  .fine { width: 100%; max-width: none; font-size: 12.5px; padding-top: 16px; border-top: 1px solid var(--line); }
  .fine > span { display: block; max-width: 90ch; margin-inline: auto; text-align: center; }
  @media (max-width: 600px) {
    .preview { font-size: 14px; padding-block: 4px; }
    .fw { padding-block: 10px; }
    .fw strong { font-size: 15px; }
    .fw span { font-size: 13.5px; }
    .fw summary { min-height: 44px; }
    .top-in { padding-block: 8px; gap: 8px; }
    /* touch targets: the brand and the nav links get the full 44 px row; the brand shrinks to its mark */
    .brand, nav a, .app { min-height: 44px; display: inline-flex; align-items: center; }
    .brand { font-size: 0; gap: 0; }
    nav a { padding-inline: 10px; }
    .theme-btn { width: 44px; height: 44px; }
    .app { padding-inline: 18px; }
  }
  @media (max-width: 400px) { .hide-xs { display: none !important; } }
</style>
