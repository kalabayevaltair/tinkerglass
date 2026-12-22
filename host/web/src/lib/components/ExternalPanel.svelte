<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { asset } from "$app/paths";
  import { dataPath } from "#core/goggles.ts";
  import { sha256Hex } from "#core/bundle.ts";
  import { device } from "#core/contract.ts";
  import { installedPath, type InstalledMod, type InstalledMods } from "#core/mod/installed.ts";
  import { app } from "#web/app.svelte.ts";
  import { installedPanelAsset, PanelHost, PanelPreferences, type PanelOperations } from "#web/panel-host.ts";
  import { captureDisplay } from "#web/capture.ts";
  import { panelDocument, panelHeight } from "#web/panel-frame.ts";
  import { PANEL_THEME_MESSAGE } from "#web/theme.ts";
  import { theme } from "#web/theme.svelte.ts";
  import type { Manifest } from "#core/mod/manifest.ts";
  import appCss from "../../app.css?inline";

  let { snapshot, mod, onerror }: { snapshot: InstalledMods; mod: InstalledMod; onerror?: (message: string) => void } = $props();
  let frame: HTMLIFrameElement | undefined = $state();
  let html = $state<string | null>(null);
  let release = $state<Awaited<ReturnType<typeof app.installedPanel>> | null>(null);
  let error = $state("");
  let loading = $state(false);
  let height = $state(480);
  let measured = $state(false);
  let restartConfirm = $state(false);
  let restartDecision: ((approved: boolean) => void) | null = null;
  let cancelRestartButton: HTMLButtonElement | undefined = $state();
  let host: PanelHost | null = null;
  let initialized = false;
  let request = 0;
  let destroyed = false;
  let closing = Promise.resolve();
  let connection = app.g;
  let ram = app.status?.ram;

  const liveMods: string[] = import.meta.env.DEV ? JSON.parse(import.meta.env.VITE_TG_LIVE_PANELS || "[]") : [];
  const liveMod = $derived(!!mod.local && liveMods.includes(mod.id));

  function current() {
    if (!connection || app.g !== connection || app.status?.dir !== snapshot.dir || app.status.ram !== ram)
      throw new Error("the installed mod or connection changed");
    return connection;
  }

  function cancelRestart() {
    restartDecision?.(false);
    restartDecision = null;
    restartConfirm = false;
  }

  async function close() {
    request++;
    loading = false;
    cancelRestart();
    html = null;
    height = 480;
    measured = false;
    release = null;
    initialized = false;
    const old = host;
    host = null;
    if (old) closing = closing.then(() => old.close());
    await closing;
  }

  async function open() {
    const pending = close();
    const token = request;
    loading = true;
    error = "";
    connection = app.g;
    ram = app.status?.ram;
    try {
      await pending;
      if (destroyed || token !== request) return;
      current();
      let downloaded: Awaited<ReturnType<typeof app.installedPanel>>;
      if (liveMod) {
        const response = await fetch((asset as (path: string) => string)(`__tg_live/panel/${mod.id}`), { cache: "no-store" });
        if (!response.ok) throw new Error(await response.text());
        const bytes = new Uint8Array(await response.arrayBuffer());
        downloaded = { manifest: mod.local!.meta.manifest, entry: "index.html", files: new Map([["index.html", bytes]]) };
      } else {
        downloaded = await app.installedPanel(snapshot, mod);
      }
      if (destroyed || token !== request) return;
      current();
      const bytes = downloaded.files.get(downloaded.entry);
      if (!bytes) throw new Error("release has no panel entry");
      html = panelDocument(new TextDecoder("utf-8", { fatal: true }).decode(bytes), appCss, theme.mode);
      release = downloaded;
    } catch (e) {
      if (!destroyed && token === request) {
        error = e instanceof Error ? e.message : String(e);
        if (!liveMod) onerror?.(error);
      }
    } finally { if (token === request) loading = false; }
  }

  function operations(manifest: Manifest, readFile: (path: string) => Promise<Uint8Array>): PanelOperations {
    const preferences = () => new PanelPreferences(window.localStorage, manifest.id);
    const file = (slot: string) => {
      const path = manifest.data?.[slot]?.file;
      if (!path) throw new Error("unknown data slot");
      return dataPath(mod.id, path);
    };
    const idle = () => { if (app.busy) throw new Error(`app busy: ${app.busy}`); };
    return {
      readAsset: async (path) => {
        current();
        if (path.startsWith("assets/")) {
          const entry = installedPanelAsset(mod.id, mod.local?.meta.files ?? mod.release?.files ?? [], path);
          if (entry) {
            const goggles = current();
            const fullPath = installedPath(snapshot, entry.path);
            const bytes = await goggles.link.readWhole(fullPath, entry.size + 1);
            if (!bytes || bytes.length !== entry.size || await sha256Hex(bytes) !== entry.sha256)
              throw new Error("panel asset failed integrity check");
            return bytes;
          }
        }
        return readFile(path);
      },
      getStatus: async () => {
        const status = await current().status();
        const installed = status?.mods?.find((item) => item.id === mod.id);
        if (!status || status.dir !== snapshot.dir || !installed || installed.version !== mod.version)
          throw new Error("the installed mod changed");
        return { installed: true, version: mod.version, running: status.session.running };
      },
      getConfig: () => current().getConfig(mod.id),
      setConfig: async (values) => {
        current(); idle();
        await app.setConfig(mod.id, values);
        if (app.error) throw new Error(app.error);
      },
      readData: async (slot, limit) => current().link.readWhole(file(slot), limit + 1),
      writeData: async (slot, bytes) => {
        current(); idle();
        await app.setData(mod.id, manifest.data![slot].file, bytes);
        if (app.error) throw new Error(app.error);
      },
      removeData: async (slot) => {
        current(); idle();
        await app.removeData(mod.id, manifest.data![slot].file);
        if (app.error) throw new Error(app.error);
      },
      readFile: async (path, limit) => {
        const bytes = await current().link.readWhole(path, limit + 1);
        current();
        if (!bytes) throw new Error("file not found");
        if (bytes.length > limit) throw new Error("file exceeds size limit");
        return bytes;
      },
      getPreference: async (key) => preferences().get(key),
      setPreference: async (key, value) => { preferences().set(key, value); },
      requestRestart: async () => {
        current(); idle();
        if (restartDecision) throw new Error("restart confirmation already pending");
        const approved = await new Promise<boolean>((resolve) => {
          restartDecision = resolve;
          restartConfirm = true;
        });
        restartDecision = null;
        restartConfirm = false;
        if (!approved) return false;
        current(); idle();
        await app.restart();
        if (app.error) throw new Error(app.error);
        return true;
      },
      launch: async (index, args) => {
        const goggles = current(); idle();
        const token = request;
        if (destroyed || token !== request) throw new Error("panel closed");
        const { pid } = await goggles.link.launch({ entry: `${mod.id}.${index}`, args, replace: true, readyTimeoutMs: device.limits.link_ready_max_ms });
        return { pid };
      },
      openStream: async (pid) => {
        const goggles = current(); idle();
        const stream = await goggles.link.openStream(mod.id, pid);
        try { current(); } catch (e) { await stream.close(); throw e; }
        return stream;
      },
      startCapture: async (opts) => {
        current(); idle();
        const source = await captureDisplay(opts);
        try { current(); } catch (e) { source.stop(); throw e; }
        return source;
      },
    };
  }

  function loaded() {
    if (!release || !frame?.contentWindow) return;
    if (initialized) {
      error = "Panel navigated away; its device access was closed.";
      if (!liveMod) onerror?.(error);
      void close().catch((e) => { error = String(e); });
      return;
    }
    try {
      current();
      const files = release.files;
      initialized = true;
      const channel = new MessageChannel();
      host = new PanelHost(channel.port1, release.manifest, operations(release.manifest, async (path) => {
        const bytes = files.get(path);
        if (!bytes) throw new Error("panel asset not found");
        return bytes;
      }), cancelRestart);
      frame.contentWindow.postMessage({
        type: "tinkerglass-panel", version: 1, manifest: $state.snapshot(release.manifest),
      }, "*", [channel.port2]);
      frame.contentWindow.postMessage({ type: PANEL_THEME_MESSAGE, theme: theme.mode }, "*");
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      if (!liveMod) onerror?.(error);
      void close().catch((failure) => { error = String(failure); });
    }
  }

  $effect(() => {
    const g = app.g, dir = app.status?.dir, mode = app.status?.ram;
    if (g !== connection || dir !== snapshot.dir || mode !== ram)
      void close().catch((e) => { error = String(e); });
  });
  $effect(() => {
    if (restartConfirm) cancelRestartButton?.focus();
  });
  $effect(() => {
    frame?.contentWindow?.postMessage({ type: PANEL_THEME_MESSAGE, theme: theme.mode }, "*");
  });
  const panelChanged = (event: { id: string }) => {
    if (liveMod && event.id === mod.id) void open();
  };
  onMount(() => {
    const resize = (event: MessageEvent<unknown>) => {
      const next = panelHeight(event, frame?.contentWindow ?? null);
      if (next === null) return;
      height = next;
      measured = true;
    };
    window.addEventListener("message", resize);
    if (import.meta.hot) import.meta.hot.on("tg:panel-changed", panelChanged);
    void open();
    return () => window.removeEventListener("message", resize);
  });
  onDestroy(() => {
    destroyed = true;
    if (import.meta.hot) import.meta.hot.off("tg:panel-changed", panelChanged);
    void close().catch((e) => app.log(`panel close: ${String(e)}`));
  });
</script>

<div class="stack tight">
  {#if loading || (html !== null && !measured)}
    <p class="small muted" role="status">Loading panel…</p>
  {/if}
  {#if !loading && html !== null}
    <iframe bind:this={frame} class:pending={!measured} title="{mod.id} panel" sandbox="allow-scripts"
      srcdoc={html} onload={loaded} style:height="{height}px"></iframe>
  {/if}
  {#if restartConfirm}
    <div class="confirm" role="alertdialog" aria-modal="true" aria-labelledby="panel-restart-title">
      <strong id="panel-restart-title">Restart the goggles' UI?</strong>
      <span class="small muted">Restart to apply {release?.manifest.name ?? mod.id}'s saved data.</span>
      <div class="row">
        <button bind:this={cancelRestartButton} onclick={() => restartDecision?.(false)}>Cancel</button>
        <button class="primary" onclick={() => restartDecision?.(true)}>Restart UI</button>
      </div>
    </div>
  {/if}
  {#if error}<p class="small" role="alert">{error}</p>{/if}
</div>

<style>
  .tight { gap: 8px; position: relative; }
  iframe { width: 100%; border: 0; display: block; }
  /* laid out at a realistic size but out of flow until the first height arrives, so the page doesn't jump */
  iframe.pending { position: absolute; visibility: hidden; pointer-events: none; }
  .confirm { display: grid; gap: 10px; padding: 14px; border: 1px solid var(--line); border-radius: var(--r-sm); }
</style>
