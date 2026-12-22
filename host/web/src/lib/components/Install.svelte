<script lang="ts">
  // Install (or change the mods): the mods to choose from, already ticked as recommended,
  // one primary action, Install. "Try" (until the goggles restart) is the secondary one; on
  // previews it is also offered over an installed version.
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { app, localModIds } from "#web/app.svelte.ts";
  import { isAlpha, isCore, modMaturity, requiredIds, supportsFirmware, supportsPlatform, type Manifest } from "#core/mod/manifest.ts";
  import { installsEnforcing } from "#core/selinux.ts";
  import { targetPlatform } from "#core/contract.ts";
  import { IS_DEV, PREVIEW_PR, SOURCE } from "#web/site.ts";
  import Icon from "./Icon.svelte";
  import { modIcon } from "#web/mod-icons.ts";
  import MarketplaceInstall from "./MarketplaceInstall.svelte";
  import ExperimentalWarning from "./ExperimentalWarning.svelte";

  const preview = SOURCE === "preview";

  const platform = $derived(app.fw?.platform ?? targetPlatform());
  const mods = $derived(
    (app.bundle?.meta.mods ?? []).filter((m) =>
      !isCore(m.manifest.id) && supportsPlatform(m.manifest, platform)
      && (app.devMode || PREVIEW_PR !== undefined || !isAlpha(m.manifest))),
  );
  let chosen = $state<string[]>(app.selection());
  /** What the chosen mods require (the install adds it whatever its box says): id → the name of a mod that needs it */
  const required = $derived.by(() => {
    const byId = new Map((app.bundle?.meta.mods ?? []).map((m) => [m.manifest.id, m.manifest]));
    const out = new Map<string, string>();
    const add = (m: Manifest | undefined) => {
      for (const r of m ? requiredIds(m) : []) if (!isCore(r) && !out.has(r)) { out.set(r, m!.name); add(byId.get(r)); }
    };
    for (const id of chosen) add(byId.get(id));
    return out;
  });
  /** What the install adds, counted from the whole bundle: a chosen alpha mod stays chosen with Developer mode off */
  const picked = $derived(
    (app.bundle?.meta.mods ?? []).filter((m) => !isCore(m.manifest.id) && (chosen.includes(m.manifest.id) || required.has(m.manifest.id))),
  );
  const selected = $derived(picked.length);
  const hidden = $derived(picked.filter((m) => !mods.some((x) => x.manifest.id === m.manifest.id)).length);
  const reinstall = $derived(!!app.status?.installed);
  const blocked = $derived(!!app.busy);
  const enforcing = $derived(installsEnforcing(app.fw));

  function toggle(id: string, on: boolean) {
    chosen = on ? [...new Set([...chosen, id])] : chosen.filter((x) => x !== id);
  }
  const go = (ram: boolean) => app.install([...new Set([...chosen, ...required.keys()])], { ram });
</script>

{#if localModIds.length || app.status?.mods?.some((mod) => mod.kind !== "core") ||
    (app.bundle && !app.bundle.meta.mods.some((mod) => !isCore(mod.manifest.id)))}
  <MarketplaceInstall />
{:else}
<div class="stack">
  {#if enforcing}
    <div class="note plain">
      <Icon name="info" />
      <strong>Support for these goggles is experimental.</strong>
      <span>There is no "Try" on them: an install stays until you uninstall it. If the new version does not start, the previous one comes back by itself.</span>
    </div>
  {/if}
  {#if !reinstall}
    <ExperimentalWarning />
  {/if}

  <div class="card main">
    <div class="row between head">
      <div class="stack tight">
        <span class="eyebrow">{reinstall ? "Your mods" : "Ready to install"}</span>
        <h2>{reinstall ? "Choose your mods" : "Install tinkerglass"} <span class="ver">{app.bundle?.meta.version ?? ""}</span></h2>
      </div>
    </div>
    <p class="muted">
      {#if preview}
        {IS_DEV ? "This development build may be unstable." : "This is a preview of unreviewed code."} "Try" runs it until the goggles restart; nothing stays on them.
      {:else if reinstall}
        The goggles' menu restarts once with the new choice. Your settings stay.
      {:else}
        The mods start right away and appear in the goggles' menu. They run until you switch the goggles off; you can
        make them start by themselves afterwards.
      {/if}
    </p>

    <ul class="mods" aria-label="Mods">
      {#each mods as m (m.manifest.id)}
        {@const x = m.manifest}
        {@const needed = required.get(x.id)}
        {@const on = chosen.includes(x.id) || !!needed}
        <li>
          <label class="mod" class:on>
            <input type="checkbox" checked={on} disabled={!!needed} onchange={(e) => toggle(x.id, e.currentTarget.checked)} />
            <span class="mico"><Icon name={modIcon(x.id)} size={22} /></span>
            <span class="body">
              <span class="name"><strong>{x.name}</strong>
                {#if x.default}<span class="pill accent">Recommended</span>{/if}
                {#if modMaturity(x) !== "stable"}<span class="pill warn">{modMaturity(x).toUpperCase()}</span>{/if}</span>
              <span class="muted small">{x.summary}</span>
              {#if needed}<span class="small">Required by {needed}: installed with it.</span>{/if}
              {#if x.schema === 3 && (!app.fw?.version || !supportsFirmware(x, platform, app.fw.version))}
                <span class="small warn">Requires platform / firmware: {Object.entries(x.platforms).map(([p, range]) => `${p} ${range}`).join(", ")}.</span>
              {:else if x.schema === 2 && x.firmware && app.fw?.status === "supported" && app.fw.version && !x.firmware.includes(app.fw.version)}
                <span class="small warn">Tested on firmware {x.firmware.join(", ")} only.</span>
              {/if}
            </span>
            <span class="tick" aria-hidden="true"><Icon name="check" size={16} /></span>
          </label>
        </li>
      {/each}
    </ul>

    {#if hidden}
      <p class="muted small" data-testid="hidden-selection">
        {hidden} chosen alpha mod{hidden === 1 ? " is" : "s are"} not listed while Developer mode is off, and
        {hidden === 1 ? "is" : "are"} installed with the rest.
      </p>
    {/if}

    <div class="row actions">
      <button class="primary big" onclick={() => go(false)} disabled={blocked}>
        <Icon name="download" /> {reinstall ? `Install ${selected} mod${selected === 1 ? "" : "s"}` : "Install"}
      </button>
      {#if reinstall}<button class="ghost" onclick={() => { app.screen = "overview"; void goto(resolve("/app")); }} disabled={!!app.busy}>Cancel</button>{/if}
      <!-- not when installed (outside previews): a try would hide the installed mods until the next restart -->
      {#if (!reinstall || preview) && app.backend.ram}<button class="big ghost" onclick={() => go(true)} disabled={blocked}>Just try it (until restart)</button>{/if}
    </div>
    <p class="small muted">{selected - hidden} of {mods.length} selected. The display and menu services come with every install.</p>
  </div>

  {#if app.lines.length}
    <details class="small"><summary>Connection details</summary><pre class="log">{app.lines.join("\n")}</pre></details>
  {/if}
</div>
{/if}

<style>
  .main { padding: 26px; gap: 18px; }
  .tight { gap: 4px; }
  .head { align-items: flex-start; }
  .ver { color: var(--muted); font-weight: 500; font-size: 0.7em; }
  .mods { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr)); }
  .mod { display: flex; gap: 14px; align-items: flex-start; padding: 14px 16px; border: 1.5px solid var(--line); border-radius: 12px; cursor: pointer;
    transition: border-color 0.15s, background-color 0.15s; height: 100%; min-height: 44px; }
  .mod:hover { border-color: var(--line-strong); }
  .mod.on { border-color: var(--accent); background: color-mix(in srgb, var(--accent-soft) 45%, var(--surface)); }
  .mod input { position: absolute; opacity: 0; width: 1px; height: 1px; }
  .mod:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
  .mico { display: inline-grid; place-items: center; width: 40px; height: 40px; border-radius: 11px; background: var(--surface-2); color: var(--muted); flex: none; }
  .on .mico { background: var(--accent-soft); color: var(--accent); }
  .body { display: grid; gap: 3px; flex: 1; min-width: 0; }
  .name { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .tick { width: 24px; height: 24px; border-radius: 50%; border: 1.5px solid var(--line-strong); display: inline-grid; place-items: center; flex: none; color: transparent; }
  .on .tick { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
  .warn { color: var(--warn); }
  .actions { gap: 12px; }
  @media (max-width: 600px) {
    .main { padding: 18px; }
    .mod { padding: 12px; gap: 12px; }
    .mico { width: 34px; height: 34px; }
    /* the primary action stays in reach while the list scrolls */
    .actions { position: sticky; bottom: 0; z-index: 2; margin-inline: -18px; padding: 12px 18px max(12px, env(safe-area-inset-bottom, 0px));
      background: color-mix(in srgb, var(--surface) 92%, transparent); backdrop-filter: blur(6px); border-top: 1px solid var(--line); gap: 8px; }
    .actions .big { width: 100%; min-height: 48px; padding-block: 12px; }
  }
</style>
