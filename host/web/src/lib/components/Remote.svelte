<script lang="ts">
  // Remote: the goggles' UI as a screenshot, with the buttons laid over it like
  // on the hardware (5-way joystick + BACK, bottom right). Same calls as
  // `tg dev snap` / `tg dev key` (host core), so what works here works for agents.
  import { onDestroy } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import { pressKeys, type KeyName } from "#core/input.ts";
  import { screenshot, type Shot } from "#core/screen.ts";

  let canvas: HTMLCanvasElement | undefined = $state();
  let frame: HTMLDivElement | undefined = $state();
  let live = $state(false);
  let shot = $state<{ w: number; h: number; at: number; ms: number } | null>(null);
  let note = $state<string | null>(null);
  let pressed = $state<KeyName | null>(null);
  let busy = $state(false);
  let alive = true;
  let queue: Promise<unknown> = Promise.resolve();

  /** Run device actions one after another: fast clicks never overlap. */
  const serial = <T,>(fn: () => Promise<T>) => (queue = queue.then(fn, fn)) as Promise<T>;

  function draw(s: Shot) {
    if (!canvas) return;
    canvas.width = s.w;
    canvas.height = s.h;
    canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(s.rgba.buffer as ArrayBuffer, s.rgba.byteOffset, s.rgba.byteLength), s.w, s.h), 0, 0);
  }

  async function refresh(scale = 2) {
    if (!app.g) return;
    busy = true;
    const t0 = performance.now();
    try {
      const s = await serial(() => screenshot(app.g!.device(), { scale }));
      draw(s);
      shot = { w: s.w, h: s.h, at: Date.now(), ms: Math.round(performance.now() - t0) };
      note = null;
    } catch (e) {
      note = e instanceof Error ? e.message : String(e);
      live = false;
    } finally { busy = false; }
  }

  async function press(k: KeyName) {
    if (!app.g) return;
    pressed = k;
    setTimeout(() => { if (pressed === k) pressed = null; }, 260);
    try {
      await serial(() => pressKeys(app.g!.device(), [k]));
      if (!live) setTimeout(() => void refresh(), 350);
    } catch (e) { note = e instanceof Error ? e.message : String(e); }
  }

  async function loop() {
    while (alive && live) {
      await refresh();
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  function toggleLive() { live = !live; if (live) void loop(); }

  async function save() {
    if (!app.g) return;
    try {
      const s = await serial(() => screenshot(app.g!.device(), { scale: 1 }));
      const c = document.createElement("canvas");
      c.width = s.w; c.height = s.h;
      c.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(s.rgba.buffer as ArrayBuffer, s.rgba.byteOffset, s.rgba.byteLength), s.w, s.h), 0, 0);
      const a = document.createElement("a");
      a.href = c.toDataURL("image/png");
      a.download = `goggles-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
      a.click();
    } catch (e) { note = e instanceof Error ? e.message : String(e); }
  }

  const KEYMAP: Record<string, KeyName> = {
    ArrowUp: "UP", ArrowDown: "DOWN", ArrowLeft: "LEFT", ArrowRight: "RIGHT",
    Enter: "OK", " ": "OK", Backspace: "BACK", Escape: "BACK",
  };
  /** Keys work while focus is inside the remote (click the picture or any button). */
  function onKey(e: KeyboardEvent) {
    const k = KEYMAP[e.key];
    if (!k || e.repeat || !frame?.contains(document.activeElement)) return;
    e.preventDefault();
    void press(k);
  }

  $effect(() => { if (app.g && canvas && !shot && !note) void refresh(); });
  onDestroy(() => { alive = false; live = false; });

  const age = $derived(shot ? `${shot.w}×${shot.h} · ${shot.ms} ms` : "");
</script>

<svelte:window onkeydown={onKey} />

<div class="remote">
  <div class="frame" bind:this={frame}>
    <button class="screen" onclick={() => refresh()} aria-label="Goggles screen: click to refresh; then arrows, Enter = press, Backspace = back">
      <canvas bind:this={canvas} width="960" height="540" class:dim={!!note}></canvas>
    </button>

    {#if note}
      <div class="empty">
        <p>{note}</p>
        <div class="row">
          <button onclick={() => refresh()}>Try again</button>
          {#if !app.status?.session.running}<button class="primary" onclick={app.restart} disabled={!!app.busy}>Start the mods</button>{/if}
        </div>
      </div>
    {/if}

    <div class="bar">
      <button class="chip" class:on={live} onclick={toggleLive} aria-pressed={live} title="Refresh about once a second">
        <span class="dot" class:pulse={live}></span>{live ? "Live" : "Paused"}
      </button>
      <button class="chip" onclick={() => refresh()} disabled={busy} title="Refresh now" aria-label="Refresh">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5" /></svg>
      </button>
      <button class="chip" onclick={save} title="Save a full-size PNG" aria-label="Save PNG">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14" /></svg>
      </button>
      {#if age}<span class="meta">{age}</span>{/if}
    </div>

    <div class="controls">
      <button class="back" class:hit={pressed === "BACK"} onclick={() => press("BACK")} aria-label="Back" title="Back (Backspace)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></svg>
      </button>
      <div class="pad" aria-label="Joystick">
        <button class="dir up" class:hit={pressed === "UP"} onclick={() => press("UP")} aria-label="Up"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6" /></svg></button>
        <button class="dir right" class:hit={pressed === "RIGHT"} onclick={() => press("RIGHT")} aria-label="Right"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg></button>
        <button class="dir down" class:hit={pressed === "DOWN"} onclick={() => press("DOWN")} aria-label="Down"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg></button>
        <button class="dir left" class:hit={pressed === "LEFT"} onclick={() => press("LEFT")} aria-label="Left"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6" /></svg></button>
        <button class="ok" class:hit={pressed === "OK"} onclick={() => press("OK")} aria-label="Press (OK)" title="Press (Enter)"></button>
      </div>
    </div>
  </div>
  <p class="small muted">The goggles' menu layer as the UI draws it (the video plane is not captured). Click into the picture to use the keyboard: arrows, Enter = press, Backspace = back. Agents use the same calls: <code>tg dev key DOWN OK --snap=ui.png</code>.</p>
</div>

<style>
  .remote { display: grid; gap: 8px; }
  .frame {
    --glass: rgba(10, 16, 18, 0.55);
    --glass-line: rgba(255, 255, 255, 0.16);
    --glyph: #e8f1f1;
    position: relative; aspect-ratio: 16 / 9; width: 100%;
    background: #05090a; border-radius: 14px; overflow: hidden;
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06), 0 10px 30px rgba(0, 0, 0, 0.25);
  }
  .frame:focus-within { box-shadow: 0 0 0 2px var(--accent), 0 10px 30px rgba(0, 0, 0, 0.25); }
  .screen { all: unset; display: block; width: 100%; height: 100%; cursor: pointer; }
  canvas { display: block; width: 100%; height: 100%; object-fit: contain; transition: opacity 0.2s; }
  canvas.dim { opacity: 0.25; }

  .empty {
    position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 12px;
    padding: 24px; text-align: center; color: var(--glyph);
  }
  .empty p { max-width: 46ch; font-size: 14px; }

  .bar { position: absolute; top: 10px; left: 10px; right: 10px; display: flex; gap: 6px; align-items: center; }
  .chip {
    display: inline-flex; align-items: center; gap: 7px; padding: 6px 11px; min-height: 30px;
    font: 600 12px/1 var(--f-ui); color: var(--glyph); background: var(--glass); border: 1px solid var(--glass-line);
    border-radius: 999px; backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
  }
  .chip:hover:not(:disabled) { border-color: var(--accent); }
  .chip svg { width: 15px; height: 15px; }
  .chip.on { color: #fff; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #7d8b8d; }
  .on .dot { background: #ff5a4f; }
  .pulse { animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: 0.35; } }
  .meta { margin-left: auto; font: 500 11px/1 var(--f-mono); color: rgba(232, 241, 241, 0.7); text-shadow: 0 1px 2px #000; }

  svg { fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }

  /* control cluster, bottom right, like the goggles' right side */
  .controls {
    --pad: clamp(96px, 17vw, 128px);
    position: absolute; right: 14px; bottom: 14px; display: flex; align-items: flex-end; gap: 12px;
    opacity: 0.82; transition: opacity 0.2s;
  }
  .frame:hover .controls, .frame:focus-within .controls { opacity: 1; }
  .controls button { padding: 0; border: 0; color: var(--glyph); background: none; cursor: pointer; min-height: 0; }
  .controls button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  .back {
    width: calc(var(--pad) * 0.42); height: calc(var(--pad) * 0.42); border-radius: 50% !important;
    display: grid; place-items: center; margin-bottom: 4px;
    background: var(--glass) !important; border: 1px solid var(--glass-line) !important;
    backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
    transition: transform 0.08s, box-shadow 0.15s;
  }
  .back svg { width: 46%; height: 46%; }

  .pad {
    position: relative; width: var(--pad); height: var(--pad); border-radius: 50%;
    background: radial-gradient(circle at 50% 38%, rgba(255, 255, 255, 0.10), transparent 62%), var(--glass);
    border: 1px solid var(--glass-line); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
  }
  .dir {
    position: absolute; width: 34%; height: 34%; display: grid; place-items: center; border-radius: 10px;
    transition: transform 0.08s, color 0.15s;
  }
  .dir svg { width: 62%; height: 62%; }
  .dir:hover { color: #fff; }
  .up { top: 2%; left: 33%; }
  .down { bottom: 2%; left: 33%; }
  .left { left: 2%; top: 33%; }
  .right { right: 2%; top: 33%; }
  .ok {
    position: absolute; inset: 31%; border-radius: 50% !important;
    background: linear-gradient(160deg, rgba(255, 255, 255, 0.28), rgba(255, 255, 255, 0.06)) !important;
    border: 1px solid rgba(255, 255, 255, 0.22) !important;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25), 0 2px 6px rgba(0, 0, 0, 0.4);
    transition: transform 0.08s, box-shadow 0.15s;
  }
  .hit { color: var(--accent) !important; }
  .ok.hit, .back.hit { transform: scale(0.92); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 55%, transparent) !important; }
  .dir.hit { transform: scale(0.88); }

  /* touch: fingertip-sized chips and joystick (each direction ~50 px, OK and BACK larger) */
  @media (pointer: coarse) {
    .chip { min-height: 44px; padding: 6px 14px; }
    .controls { --pad: 150px; }
  }
  /* phones: the picture is too small to cover; the chips and the controls get strips of their own below it */
  @media (max-width: 560px) {
    .frame { aspect-ratio: auto; }
    .screen { height: auto; aspect-ratio: 16 / 9; }
    .empty { bottom: auto; aspect-ratio: 16 / 9; padding: 12px; }
    .bar { position: static; padding: 10px 14px 0; gap: 8px; }
    .chip { min-height: 44px; padding: 6px 14px; }
    .chip svg { width: 18px; height: 18px; }
    .controls {
      --pad: 150px;
      position: static; justify-content: center; align-items: center; gap: 28px; opacity: 1;
      padding: 12px 14px 16px;
    }
    .back { margin-bottom: 0; }
    .meta { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse { animation: none; }
  }
</style>
