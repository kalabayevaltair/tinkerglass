<script lang="ts">
  import { onDestroy } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import { INTERACTIVE_SHELL } from "#core/contract.ts";
  import type { ShellSession } from "#core/link.ts";
  import Icon from "./Icon.svelte";
  import Remote from "./Remote.svelte";

  let termEl: HTMLDivElement | undefined = $state();
  let remoteOpen = $state(false);
  let term = $state<{ dispose(): void } | null>(null);
  let shell: ShellSession | null = null;
  /** the shell in `term` ended; its last output stays until a new one opens */
  let ended = $state(false);
  /** the root terminal's warning was read and accepted (this page view only) */
  let rootOk = $state(false);
  let path = $state("/data/tinkerglass/state/last_crash");
  /** the power action waiting for its confirmation */
  let confirm = $state<"reboot" | "off" | null>(null);
  let scan = $state((() => { try { return localStorage.getItem("tg.scan") === "1"; } catch { return false; } })());

  /** the terminal's code is being loaded: a second click must not open a second one */
  let opening = $state(false);
  async function openTerminal() {
    if (opening) return;
    opening = true;
    try { await startTerminal(); }
    catch (e) { app.error = `terminal: ${e instanceof Error ? e.message : e}`; }
    finally { opening = false; }
  }
  async function startTerminal() {
    if (!app.g || (term && !ended) || !termEl) return;
    await shell?.close().catch(() => {});
    shell = null;
    term?.dispose();
    term = null;
    ended = false;
    const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
    await import("@xterm/xterm/css/xterm.css");
    const t = new Terminal({ fontSize: 13, cursorBlink: true, convertEol: true });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(termEl);
    fit.fit();
    term = t;
    try {
      // not a plain login shell: DJI's rc asks production units for a debug password (contract.ts)
      const pty = await app.g.link.openShell({
        command: INTERACTIVE_SHELL, rows: t.rows, cols: t.cols, term: "xterm-256color",
        onData: (d) => t.write(d),
      });
      shell = pty;
      let inputLost = false;
      t.onData((d) => void pty.write(d).catch((e) => {
        if (inputLost) return;
        inputLost = true;
        t.writeln(`\r\n[input lost: ${e instanceof Error ? e.message : e}]`);
      }));
      t.onResize(({ rows, cols }) => void pty.resize(rows, cols).catch(() => {}));
      void pty.exited.then((code) => `exit ${code}`, (e) => (e instanceof Error ? e.message : String(e))).then((why) => {
        t.writeln(`\r\n[shell ended: ${why}]`);
        if (shell === pty) shell = null;
        if (term === t) ended = true;
      });
    } catch (e) {
      t.writeln(`\r\n[could not open shell: ${e instanceof Error ? e.message : e}]`);
      if (term === t) ended = true;
    }
  }
  onDestroy(() => { void shell?.close().catch(() => {}); shell = null; term?.dispose(); });

  async function pull() {
    if (!app.g) return;
    try {
      const data = await app.g.device().pull(path);
      const url = URL.createObjectURL(new Blob([data as BlobPart]));
      const a = document.createElement("a");
      a.href = url;
      a.download = path.split("/").pop() || "file";
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) { app.error = `pull ${path}: ${e instanceof Error ? e.message : e}`; }
  }
  function setScan(on: boolean) { scan = on; try { localStorage.setItem("tg.scan", on ? "1" : "0"); } catch { /* ignore */ } }
  import { TRUST_POLICY } from "#core/mod/trust.ts";
</script>

<div class="card dev">
  <div class="row between">
    <h3><Icon name="terminal" size={18} /> Developer</h3>
    <span class="small muted mono">tgd {app.status?.tgd} · {app.g?.via === "usb" ? "USB link" : app.dev?.label ?? "ADB"}{app.status?.ram ? " · temporary install" : ""}</span>
  </div>
  <p class="small muted">Installs go to <code>/vendor/tinkerglass</code> (a try: a RAM overlay over it), settings and data to
    <code>/data/tinkerglass</code>. Sessions run in the stock UI's SELinux domain, permissive (connecting switches goggles that booted stock).</p>

  <label class="check small">
    <input type="checkbox" id="dev-scan" checked={scan} onchange={(e) => setScan(e.currentTarget.checked)} />
    When enabling ADB, also try unknown DJI command ids (only for untested firmware; their effect is unknown)
  </label>
  <label class="check small">
    <input type="checkbox" bind:checked={app.allowUntrusted} />
    Show and install untrusted mods: not built in the {TRUST_POLICY.org} organization or trusted by maintainers, including ZIPs and local checkouts (not recommended; this page session only)
  </label>

  {#if app.g && app.status?.session.running}
    <div class="power">
      <div class="row between">
        <div class="stack tight">
          <strong class="small">Goggles power</strong>
          <span class="small muted">As with the power button: the mods stop on the way.</span>
        </div>
        <div class="row">
          <button onclick={() => (confirm = "reboot")} disabled={!!app.busy}><Icon name="reboot" size={18} /> Reboot</button>
          <button onclick={() => (confirm = "off")} disabled={!!app.busy}><Icon name="power" size={18} /> Power off</button>
        </div>
      </div>
      {#if confirm}
        <div class="note warn">
          <Icon name={confirm === "off" ? "power" : "reboot"} />
          <strong>{confirm === "off" ? "Switch the goggles off?" : "Reboot the goggles?"}</strong>
          <span>{confirm === "off"
            ? "They switch off as with the power button. The connection drops; the power button turns them on again, with the mods as they are."
            : "They restart with the mods as they are now (about a minute). The connection drops in the meantime; this page picks them up again by itself."}</span>
          <div class="row">
            <button class="primary" disabled={!!app.busy}
              onclick={() => { const c = confirm; confirm = null; if (c === "off") app.powerOff(); else app.reboot(); }}>
              {confirm === "off" ? "Switch off now" : "Reboot now"}</button>
            <button class="ghost" onclick={() => (confirm = null)}>Cancel</button>
          </div>
        </div>
      {/if}
    </div>
  {/if}

  <details bind:open={remoteOpen}>
    <summary>Remote (screen + buttons)</summary>
    {#if remoteOpen}<Remote />{/if}
  </details>

  <details>
    <summary>Root terminal</summary>
    {#if !rootOk}
      <div class="note bad root-warn" role="alert">
        <Icon name="alert" />
        <strong>A root shell can brick the goggles for good.</strong>
        <span>Every command runs as root, with nothing in between to check it or undo it. A wrong
          command can damage the goggles permanently, with no known way to repair them, not even by DJI's
          own update. In particular:</span>
        <ul>
          <li><strong>Never write to <code>/system</code></strong> (no remount, no new files): its integrity check
            reboots the goggles on any change, again and again.</li>
          <li>Don't <code>dd</code> to partitions in <code>/dev/block</code>, don't remount <code>/vendor</code>
            (only tinkerglass' installer changes it), don't format or delete things in <code>/data</code> or <code>/cache</code>.</li>
          <li>Don't run DJI's test scripts (<code>test_fan*.sh</code>, <code>*production_check*</code>,
            <code>*temperature*.sh</code>): they drive the fan and sensors outside their limits.</li>
          <li>Be careful with <code>setprop</code>, <code>kill</code> and anything in <code>/sys</code> or <code>/proc</code>:
            they change the running system.</li>
        </ul>
        <span>Use it only if you know exactly what each command does. Reading (<code>ls</code>, <code>cat</code>,
          <code>ps</code>) is safe.</span>
        <div><button class="danger" onclick={() => (rootOk = true)}>I understand the risk</button></div>
      </div>
    {:else}
      <p class="small muted">Runs as root through the control link. <code>exit</code> ends it.</p>
      <div class="term" bind:this={termEl}></div>
      {#if !term || ended}<div><button class="danger" disabled={opening} onclick={openTerminal}><Icon name="terminal" size={18} /> {opening ? "Opening…" : ended ? "Open a new root terminal" : "Open root terminal"}</button></div>{/if}
    {/if}
  </details>

  <details>
    <summary>Download a file</summary>
    <div class="row"><input type="text" id="dev-path" bind:value={path} size="44" /><button onclick={pull}>Download</button></div>
  </details>

  <details>
    <summary>Raw status</summary>
    <pre class="log">{JSON.stringify(app.status, null, 2)}</pre>
  </details>
</div>

<style>
  .dev h3 { display: inline-flex; gap: 8px; align-items: center; }
  .power .tight { gap: 2px; }
  .power { display: grid; gap: 8px; padding: 10px 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); }
  .term { min-height: 320px; margin-top: 8px; }
  .term:empty { min-height: 0; }
  .root-warn { margin-top: 8px; }
  .root-warn ul { margin: 4px 0; padding-left: 20px; display: grid; gap: 4px; }
  /* width 100 %: an input's own width would otherwise widen the card past a phone screen */
  #dev-path { flex: 1 1 16em; width: 100%; min-width: 0; }
</style>
