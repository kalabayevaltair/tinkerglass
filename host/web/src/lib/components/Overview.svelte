<script lang="ts">
  // Installed: what runs, start at power-on, the mods with their settings; logs and the rest
  // (developer, uninstall) one tab away. No pause switch: Stop plus start at power-on off does the
  // same; the kill switch (`tg boot never`) still shows here, with Resume, when it is on.
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { app } from "#web/app.svelte.ts";
  import BootStart from "./BootStart.svelte";
  import Developer from "./Developer.svelte";
  import Icon from "./Icon.svelte";
  import { modIcon } from "#web/mod-icons.ts";
  import Logs from "./Logs.svelte";
  import SystemStats from "./SystemStats.svelte";
  import ModCard from "./ModCard.svelte";
  import Working from "./Working.svelte";
  import type { Manifest } from "#core/mod/manifest.ts";
  import { readInstalledMods, type InstalledMods } from "#core/mod/installed.ts";
  import { formatKb, sdCard, type SystemInfo } from "#core/sysinfo.ts";
  import { IS_DEV } from "#web/site.ts";

  const s = $derived(app.status);
  const installedDir = $derived(app.status?.dir);
  const installedRam = $derived(!!app.status?.ram);
  let marketplace = $state<InstalledMods | null>(null);
  let marketplaceError = $state("");
  $effect(() => {
    const g = app.g, dir = installedDir;
    void installedRam;
    marketplace = null;
    marketplaceError = "";
    if (!g || !dir) return;
    let active = true;
    const read = readInstalledMods(g);
    read.then((snapshot) => { if (active) marketplace = snapshot; },
      (error) => { if (active) marketplaceError = error instanceof Error ? error.message : String(error); });
    return () => { active = false; };
  });
  // lost: the page has no connection (what `s` says is the last sighting); the goggles keep going
  const phase = $derived(
    app.lost ? "lost" : !s?.session.running ? (s?.disabled ? "paused" : "stopped") : app.running ? "running" : "starting",
  );
  const installedMods = $derived(
    (s?.mods ?? []).filter((m) => m.kind !== "core").map((m) => ({
      ...m, manifest: marketplace?.mods.find((item) => item.id === m.id)?.release?.manifest ??
        marketplace?.mods.find((item) => item.id === m.id)?.local?.meta.manifest ??
        app.bundle?.meta.mods.find((b) => b.manifest.id === m.id)?.manifest,
    })),
  );
  let selectedId = $state<string | null>(null);
  let dirtyMods = $state<Record<string, boolean>>({});
  $effect(() => {
    if (!installedMods.length) { selectedId = null; return; }
    if (!selectedId || !installedMods.some((m) => m.id === selectedId)) selectedId = installedMods[0].id;
  });
  // #logs / #more open that tab (links, screenshots)
  const hash = typeof location !== "undefined" ? location.hash.slice(1) : "";
  let tab = $state<"mods" | "logs" | "more">(hash === "logs" || hash === "more" ? hash : "mods");
  let confirmRemove = $state(false);
  const fwOk = $derived(app.fw?.status === "supported");

  const openInstall = (screen: "install" | "marketplace") => {
    app.screen = screen;
    void goto(resolve("/app/install"));
  };
  const without = (_id: string) => { openInstall("install"); };
  // a full install of the installed mods (a new version, switched as a whole: no half-updated mix)
  const update = (ram: boolean) => {
    if (installedMods.length) openInstall("marketplace");
    else void app.install(app.update?.selection ?? app.selection(), { ram });
  };
  const upd = $derived(app.update);
  const down = $derived(upd ? null : app.downgrade);
  const downgrade = (ram: boolean) => {
    if (installedMods.length) openInstall("marketplace");
    else void app.install(app.downgrade?.selection ?? app.selection(), { ram, downgrade: true });
  };
  // a crash notice can be dismissed; it comes back only for a different crash
  const dismissedKey = "tg.crash.dismissed";
  let dismissed = $state((() => { try { return localStorage.getItem(dismissedKey); } catch { return null; } })());
  const dismissCrash = () => { dismissed = s?.last_crash ?? null; try { localStorage.setItem(dismissedKey, dismissed ?? ""); } catch { /* private window */ } };
  // memory and storage (More), the SD card's free space (here); read again with every status
  let info = $state<SystemInfo | null>(null);
  $effect(() => {
    void app.status;
    const g = app.g;
    if (!g) { info = null; return; }
    let live = true;
    g.systemInfo().then((i) => { if (live) info = i; }, () => {});
    return () => { live = false; };
  });
  const sd = $derived(info ? sdCard(info.disks) : null);
  const titles = { running: "Mods are running", starting: "Mods are starting", paused: "Mods are paused", stopped: "Mods are stopped", lost: "Lost the goggles" };
</script>

<div class="stack">
  <div class="card status {phase}">
    <div class="row between">
      <div class="lead">
        <span class="state"><span class="dot" class:live={phase === "running"}></span></span>
        <div class="stack tight">
          <h2>{titles[phase]}</h2>
          <p class="muted">
            {#if phase === "lost"}The page lost its connection to the goggles (the cable, the USB port,
            or another program took them over). This page picks them up again by itself once
            they are back. If the goggles were switched off and on, click Reconnect.
            {:else if phase === "running"}Find them in the goggles' menu{s?.ram ? " until the goggles restart (this is a try)" : app.bootState === "on" ? ", now and after every power-on" : " until you switch the goggles off"}.
            {:else if phase === "starting"}The goggles' menu is restarting with the mods.
            {:else if phase === "paused"}Start at power-on is set to never (<code>tg boot never</code>): no mods start, here or at power-on.
            {:else}The goggles show their normal menu. Start the mods to use them.{/if}
          </p>
        </div>
      </div>
      <div class="row acts">
        {#if phase === "lost"}
          <button class="primary" onclick={app.reconnect} disabled={!!app.busy}><Icon name="plug" size={18} /> Reconnect</button>
        {:else if phase === "paused"}
          <button class="primary" onclick={() => app.safeMode(false)} disabled={!!app.busy}><Icon name="play" size={18} /> Resume mods</button>
        {:else if phase === "stopped"}
          <button class="primary" onclick={app.start} disabled={!!app.busy}><Icon name="play" size={18} /> Start mods</button>
        {:else}
          <button onclick={app.restart} disabled={!!app.busy}><Icon name="refresh" size={18} /> Restart</button>
          <button onclick={app.stop} disabled={!!app.busy}><Icon name="stop" size={18} /> Stop</button>
        {/if}
      </div>
    </div>
    {#if app.linkBusy}
      <div class="note warn">
        <Icon name="alert" />
        <span>The goggles' USB control link is in use by another tab, browser window or program (eyepiece-pc, a tg command), so this page uses ADB. Close the other one, then <button class="link" onclick={app.reconnect} disabled={!!app.busy}>Reconnect</button>.</span>
      </div>
    {/if}
    {#if app.finalCheck && app.progress}<Working slim />{/if}
    <div class="chips">
      <span class="chip" class:warn={!fwOk}><Icon name={fwOk ? "check" : "alert"} size={15} /> Firmware {app.fw?.version ?? "unknown"}{fwOk ? "" : " · untested"}</span>
      <span class="chip"><Icon name="chip" size={15} /> tinkerglass {s?.version ?? ""}{s?.ram ? " · try" : ""}{#if s?.ram}
          <button class="link" onclick={app.endTry} disabled={!!app.busy}
            title="Ends the temporary install now, as a restart would: the stock UI comes back and the installed version on the goggles is current again.">End try</button>{/if}</span>
      {#if s?.battery}
        {@const b = s.battery}
        {@const temp = (b.temp_c10 / 10).toFixed(1)}
        <span class="chip" class:warn={b.soc <= 15 && !b.charging}
          title="The goggles' own battery: {b.soc} %{b.charging ? ", charging" : ""}, {temp} °C (the pack's MCU report)"><Icon name={b.charging ? "bolt" : "goggles"} size={15} /> {b.soc} %{b.charging ? " · charging" : ""}</span>
      {/if}
      {#if sd}
        {@const low = sd.freeKb < sd.totalKb * 0.05}
        <span class="chip" class:warn={low} title="SD card: {formatKb(sd.freeKb)} free of {formatKb(sd.totalKb)}"><Icon name={low ? "alert" : "check"} size={15} /> SD {formatKb(sd.freeKb)} free</span>
      {/if}
      <span class="chip conn" class:warn={app.lost}
        title={app.lost ? "No answer right now: the cable, this computer's USB port or another program on it. Nothing on the goggles changes."
          : app.link ? "Over the control link: no ADB in use" : "Over ADB"}>
        <Icon name={app.lost ? "unlink" : "plug"} size={15} /> USB{app.lost ? " · no answer" : app.dev ? " · ADB" : ""}
        <button class="link" onclick={app.disconnect} disabled={!!app.busy}
          title="Lets go of USB/ADB so other programs can use the goggles. Nothing on them changes.">Disconnect</button></span>
      {#if app.usbStock}
        <span class="chip warn" title="PC apps (eyepiece-pc, the PC Display panel) need the tinkerglass USB mode. A power-on start enters it by itself; this does it now, until the goggles restart."><Icon name="alert" size={15} /> DJI USB mode
          <button class="link" onclick={app.switchUsb} disabled={!!app.busy}>Switch for PC apps</button></span>
      {:else if app.usbRestart}
        <span class="chip warn" title="This update changed the USB layout; the goggles still run the previous USB rules until they restart."><Icon name="alert" size={15} /> Restart the goggles once to use the new USB mode</span>
      {/if}
    </div>
    <BootStart />
  </div>

  {#if app.progress && app.op && (app.op.kind === "restart" || app.op.kind === "save")}<Working compact />{/if}

  {#if s?.last_crash && s.last_crash !== dismissed && !app.running && !app.busy}
    <div class="note bad">
      <Icon name="alert" />
      <strong>The mods stopped after a crash.</strong>
      <span class="small mono">{s.last_crash}</span>
      {#if app.suspect && !app.suspect.startsWith("core") && app.suspect !== "loader"}
        <div class="row">
          <span>Most likely cause: <strong>{app.suspect}</strong>.</span>
          <button onclick={() => without(app.suspect!)} disabled={!!app.busy}>Reinstall without it</button>
        </div>
      {/if}
      <div><button class="ghost" onclick={dismissCrash}>Dismiss</button></div>
    </div>
  {/if}

  {#if upd}
    <div class="note info upd">
      <Icon name="sparkle" />
      <div class="upd-head">
        <div class="upd-copy">
          <strong>Update available{upd.from !== upd.to ? `: ${upd.from} → ${upd.to}` : ""}</strong>
          {#if installedMods.length}<span>Review the update{app.backend.ram ? " and choose a permanent install or a try" : " before it is installed"}.</span>{/if}
        </div>
        {#if installedMods.length}
          <button class="primary" onclick={() => update(false)} disabled={!!app.busy}><Icon name="download" size={18} /> Review update</button>
        {/if}
      </div>
      {#if upd.changed.length || upd.core}
        <ul class="small">
          {#each upd.changed as c (c.id)}<li>{c.name} {c.from} → {c.to}</li>{/each}
          {#if upd.core}<li>tinkerglass' core</li>{/if}
        </ul>
      {/if}
      {#if upd.gone.length}<span>Not in this version any more{IS_DEV ? "" : ", so the update removes it"}: <strong>{upd.gone.join(", ")}</strong>.</span>{/if}
      {#if installedMods.length}{:else if IS_DEV}
        <span>Try runs this version until the goggles restart; the installed version comes back afterwards. A persistent update replaces the installed version{app.bootState === "on" ? " and keeps start at power-on" : ""}.</span>
        <div class="row">
          <button class="primary" onclick={() => update(false)} disabled={!!app.busy}><Icon name="download" size={18} /> Update permanently</button>
          {#if app.backend.ram}<button onclick={() => update(true)} disabled={!!app.busy}><Icon name="play" size={18} /> Try until restart</button>{/if}
        </div>
      {:else}
        <span>Everything is installed anew, as one piece. Your settings{app.bootState === "on" ? " and start at power-on" : ""} stay as they are.</span>
        <div><button class="primary" onclick={() => update(false)} disabled={!!app.busy}><Icon name="download" size={18} /> Update</button></div>
      {/if}
    </div>
  {/if}

  {#if down}
    <div class="note warn down">
      <Icon name="alert" />
      <strong>This site has an older version: {down.from} → {down.to}</strong>
      {#if down.changed.length || down.core}
        <ul class="small">
          {#each down.changed as c (c.id)}<li>{c.name} {c.from} → {c.to}</li>{/each}
          {#if down.core}<li>tinkerglass' core</li>{/if}
        </ul>
      {/if}
      {#if down.gone.length}<span>Not in this version: <strong>{down.gone.join(", ")}</strong>. It is left out; its settings stay on the goggles.</span>{/if}
      <span>Developer mode only. Installed like an update (a new version directory, checked and switched as a whole). A permanent downgrade that fails its health check is rolled back to the installed version. A try until restart returns to the installed version after restart. Newer settings that the older version does not know are ignored.</span>
      <div class="row">
        {#if installedMods.length}
          <button class="danger" onclick={() => downgrade(false)} disabled={!!app.busy}><Icon name="download" size={18} /> Review downgrade</button>
        {:else}
          {#if app.backend.ram}<button onclick={() => downgrade(true)} disabled={!!app.busy}><Icon name="play" size={18} /> Try until restart</button>{/if}
          <button class="danger" onclick={() => downgrade(false)} disabled={!!app.busy}><Icon name="download" size={18} /> Downgrade permanently</button>
        {/if}
      </div>
    </div>
  {/if}

  <div class="tabs" role="tablist">
    <button role="tab" aria-selected={tab === "mods"} class:active={tab === "mods"} onclick={() => (tab = "mods")}><Icon name="puzzle" size={17} /> Mods</button>
    <button role="tab" aria-selected={tab === "logs"} class:active={tab === "logs"} onclick={() => (tab = "logs")}><Icon name="log" size={17} /> Logs</button>
    <button role="tab" aria-selected={tab === "more"} class:active={tab === "more"} onclick={() => (tab = "more")}><Icon name="settings" size={17} /> More</button>
  </div>

  {#if tab === "mods"}
    {#if marketplaceError}<p class="small" role="alert">Installed mod metadata: {marketplaceError}</p>{/if}
    {#if installedMods.length}
      <div class="mods-layout">
        <aside class="mods-rail">
          <div class="mods-list" role="listbox" aria-label="Installed mods">
            {#each installedMods as m (m.id)}
              {@const active = m.id === selectedId}
              <button type="button" class="mod-item" class:active role="option" aria-selected={active}
                onclick={() => (selectedId = m.id)}>
                <span class="mod-ico"><Icon name={modIcon(m.manifest?.id ?? m.id)} size={18} /></span>
                <span class="mod-meta">
                  <span class="mod-name">{m.manifest?.name ?? m.id}</span>
                  <span class="mod-ver muted">{m.version}{marketplace?.mods.find((item) => item.id === m.id)?.incompatible ? " · incompatible" : ""}</span>
                </span>
                {#if dirtyMods[m.id]}
                  <span class="unsaved-dot" title="Unsaved changes" aria-label="Unsaved changes"></span>
                {/if}
              </button>
            {/each}
          </div>
          <button class="add-mods" onclick={() => openInstall("install")} disabled={!!app.busy}>
            <Icon name="puzzle" size={17} /> Add or remove mods
          </button>
        </aside>
        <div class="mods-detail">
          {#each installedMods as m (m.id)}
            <div class="mods-pane" class:hidden={m.id !== selectedId}>
              <ModCard id={m.id} version={m.version} manifest={m.manifest} snapshot={marketplace}
                active={m.id === selectedId}
                ondirty={(d) => { if (!!dirtyMods[m.id] !== d) dirtyMods[m.id] = d; }} />
            </div>
          {/each}
        </div>
      </div>
    {:else}
      <div class="card empty">
        <span class="ico"><Icon name="puzzle" size={24} /></span>
        <h3>No mods installed yet</h3>
        <p class="muted">Only the core services are installed. Add a mod to see it here.</p>
      </div>
      <div><button onclick={() => openInstall("install")} disabled={!!app.busy}><Icon name="puzzle" size={18} /> Add or remove mods</button></div>
    {/if}
  {:else if tab === "logs"}
    <Logs />
  {:else}
    <div class="stack">
      <div class="card">
        <div class="row between">
          <div class="stack tight">
            <h3>Developer mode</h3>
            <p class="muted small">A root terminal, the goggles' screen with remote buttons, raw status, experimental mods.</p>
          </div>
          <label class="switch"><input type="checkbox" role="switch" checked={app.devMode} disabled={!!app.busy} onchange={(e) => app.setDevMode(e.currentTarget.checked)} /> <span class="small">{app.devMode ? "On" : "Off"}</span></label>
        </div>
      </div>
      {#if app.devMode}<Developer />{/if}
      <SystemStats {info} />
      <div class="card danger-zone">
        <h3>Uninstall</h3>
        <p class="muted small">Removes tinkerglass from the goggles and brings back their normal menu. Settings and pictures stay unless you remove them too.</p>
        {#if !confirmRemove}
          <div><button class="danger" onclick={() => (confirmRemove = true)} disabled={!!app.busy}><Icon name="trash" size={18} /> Uninstall…</button></div>
        {:else}
          <div class="row">
            <button class="danger" onclick={() => app.remove(false)} disabled={!!app.busy}>Uninstall, keep settings</button>
            <button class="danger" onclick={() => app.remove(true)} disabled={!!app.busy}>Uninstall and remove settings</button>
            <button class="ghost" onclick={() => (confirmRemove = false)}>Cancel</button>
          </div>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  /* the phase's colour: a stripe on the left and a wash from the top left corner */
  .status { --tone: var(--line-strong); padding: 24px 24px 24px 29px; gap: 18px; position: relative; overflow: hidden; box-shadow: var(--shadow-lg);
    background: radial-gradient(120% 140% at 0% 0%, color-mix(in srgb, var(--tone) 13%, transparent), transparent 55%), var(--surface); }
  .status::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 5px; background: var(--tone); }
  .status.running { --tone: var(--ok); border-color: color-mix(in srgb, var(--ok) 30%, var(--line)); }
  .status.starting { --tone: var(--accent); border-color: color-mix(in srgb, var(--accent) 30%, var(--line)); }
  .status.starting::before { background: var(--grad); }
  .status.paused, .status.lost { --tone: var(--warn); border-color: color-mix(in srgb, var(--warn) 30%, var(--line)); }
  .lost .state { background: var(--warn-soft); color: var(--warn); }
  .lead { display: flex; gap: 16px; align-items: center; min-width: 0; flex: 1 1 320px; }
  .state { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 50%; flex: none; background: var(--surface-2); color: var(--muted); }
  .running .state { background: var(--ok-soft); color: var(--ok); box-shadow: 0 0 0 6px color-mix(in srgb, var(--ok) 10%, transparent), 0 0 24px color-mix(in srgb, var(--ok) 30%, transparent); }
  .starting .state { background: var(--accent-soft); color: var(--accent); }
  .paused .state { background: var(--warn-soft); color: var(--warn); }
  .state .dot { width: 14px; height: 14px; }
  .starting .dot { animation: blink 1.2s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: 0.35; } }
  .tight { gap: 4px; }
  .acts { gap: 8px; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .conn .link { font-size: inherit; margin-left: 2px; }
  .chip { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px; font-size: 13px; font-weight: 600; background: var(--surface-2); color: var(--muted); }
  .chip.warn { background: var(--warn-soft); color: var(--warn); }
  .mods-layout { display: grid; grid-template-columns: 250px minmax(0, 1fr); gap: 18px; align-items: start; }
  .mods-rail { display: grid; gap: 10px; }
  .mods-list { display: grid; gap: 4px; max-height: 62vh; overflow-y: auto; padding: 6px; border-radius: var(--r);
    background: var(--surface); border: 1px solid var(--line); box-shadow: var(--shadow); }
  .mod-item { display: flex; align-items: center; gap: 10px; width: 100%; text-align: left; padding: 10px 12px;
    border-radius: 9px; border: 1px solid transparent; background: transparent; color: var(--ink); min-height: 44px; justify-content: flex-start; }
  .mod-item:hover:not(:disabled) { background: var(--surface-2); border-color: transparent; color: var(--ink); }
  .mod-item.active { background: var(--accent-soft); border-color: color-mix(in srgb, var(--accent) 30%, transparent); color: var(--accent); }
  .mod-ico { display: inline-grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; flex: none;
    background: var(--surface-2); color: var(--muted); }
  .mod-item.active .mod-ico { background: var(--surface); color: var(--accent); }
  .mod-meta { display: grid; min-width: 0; flex: 1; gap: 1px; }
  .mod-name { font-weight: 640; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mod-ver { font-size: 12px; font-weight: 500; }
  .unsaved-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warn); flex: none; }
  .add-mods { width: 100%; }
  .mods-detail { min-width: 0; }
  .mods-pane.hidden { display: none; }
  @media (max-width: 760px) {
    .mods-layout { grid-template-columns: 1fr; }
    .mods-list { max-height: 220px; }
  }
  /* scrolls sideways if it must, never up and down: the line is a shadow, the indicator and the
     focus ring stay inside the bar (overflow-x: auto makes the y axis scroll on any overhang) */
  .tabs { display: flex; gap: 4px; box-shadow: inset 0 -1px var(--line); margin-top: 8px; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; }
  .tabs button { background: none; border: none; border-radius: 10px 10px 0 0; padding: 12px 16px; color: var(--muted); min-height: 46px; position: relative; flex: none; }
  .tabs button:focus-visible { outline-offset: -2px; }
  .tabs button::after { content: ""; position: absolute; inset: auto 8px 0; height: 3px; border-radius: 3px 3px 0 0; background: var(--grad); transform: scaleX(0); transition: transform 0.2s; }
  .tabs button:hover:not(:disabled) { color: var(--ink); background: color-mix(in srgb, var(--accent-soft) 60%, transparent); }
  .tabs button.active { color: var(--accent); }
  .tabs button.active::after { transform: scaleX(1); }
  .empty { justify-items: center; text-align: center; padding: 32px; }
  .empty .ico { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 14px; background: var(--surface-2); color: var(--muted); }
  .upd-head { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
  .upd-copy { display: grid; gap: 4px; }
  .upd ul, .down ul { margin: 0; padding-left: 20px; }
  .danger-zone { border-color: color-mix(in srgb, var(--bad) 35%, var(--line)); }
  @media (max-width: 600px) {
    .state { width: 36px; height: 36px; }
    .lead { gap: 12px; align-items: flex-start; }
    .acts { width: 100%; }
    .acts button { flex: 1; }
    .status { padding: 18px 18px 18px 23px; }
  }
</style>
