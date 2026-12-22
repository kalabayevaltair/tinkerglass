<script lang="ts">
  import { app } from "#web/app.svelte.ts";
  import { devPath } from "#core/contract.ts";
  import ReportButtons from "./ReportButtons.svelte";

  let source = $state<"tinkerglass" | "bridge" | "pc">("tinkerglass");
  let comp = $state("all");
  let level = $state<"all" | "warn">("all");
  let follow = $state(false);
  let text = $state("");

  async function load() {
    if (source === "pc") { text = app.lines.join("\n"); return; }
    const g = app.g;
    if (!g) { text = ""; return; }
    text = source === "bridge" ? await g.tail(devPath("run", "pcdisplay/bridge.log"), 400) : await app.deviceLog(600);
  }
  // the browser's own log needs no connection: it is what shows why there is none
  // a lost connection makes these fail: the overview says why, the log just stays as it is
  $effect(() => { void source; void app.g; void app.lines; void load().catch(() => {}); });
  $effect(() => {
    if (!follow || source === "pc") return;
    const t = setInterval(() => void load().catch(() => {}), 3000);
    return () => clearInterval(t);
  });

  const lines = $derived(text.split("\n").filter(Boolean));
  const comps = $derived([...new Set(lines.map((l) => l.match(/^\S+ [DIWE] ([^[\s]+)\[/)?.[1]).filter(Boolean))] as string[]);
  const shown = $derived(source === "pc" ? lines : lines.filter((l) =>
    (comp === "all" || l.includes(` ${comp}[`)) && (level === "all" || / [WE] /.test(l.slice(24, 28)))));

</script>

<div class="card">
  <div class="row">
    <select id="log-source" bind:value={source} aria-label="Log">
      <option value="tinkerglass">tinkerglass log</option>
      <option value="bridge">PC Display bridge</option>
      <option value="pc">this computer</option>
    </select>
    {#if source === "tinkerglass"}
      <select id="log-comp" bind:value={comp} aria-label="Component">
        <option value="all">all components</option>
        {#each comps as c (c)}<option>{c}</option>{/each}
      </select>
      <select id="log-level" bind:value={level} aria-label="Level">
        <option value="all">all levels</option>
        <option value="warn">warnings and errors</option>
      </select>
    {/if}
    <label class="check small"><input type="checkbox" id="log-follow" bind:checked={follow} disabled={source === "pc"} /> follow</label>
    <button onclick={load}>Reload</button>
  </div>
  <pre class="log">{shown.join("\n") || "(empty)"}</pre>
  <div class="row">
    <ReportButtons />
    <span class="small muted">The report has the status, the goggles' logs and this computer's log in full (all components and levels, not just what is shown here); it contains no serial numbers.</span>
  </div>
</div>
