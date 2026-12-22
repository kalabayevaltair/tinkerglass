<script lang="ts">
  import { resolve } from "$app/paths";
  import Icon, { type IconName } from "#web/components/Icon.svelte";
  import { DISCORD_URL, REPO_URL } from "#web/site.ts";
  import firmware from "../../../../contract/firmware.json";

  const features: { icon: IconName; title: string; text: string }[] = [
    { icon: "monitor", title: "PC Display", text: "Use the goggles as a monitor for your computer, with head tracking." },
    { icon: "image", title: "Your own home screen", text: "Put a picture of your choice, or one of the built-in looks, behind the menu." },
    { icon: "sparkle", title: "More to come", text: "Each mod adds an entry to the goggles' own menus. Settings live on the goggles." },
  ];
  const safety: { icon: IconName; title: string; text: string }[] = [
    { icon: "shield", title: "Never touches the system", text: "tinkerglass adds its own files next to DJI's software and changes none of DJI's." },
    { icon: "refresh", title: "Falls back by itself", text: "If a mod crashes, the goggles return to their normal menu and the app tells you which mod it was." },
    { icon: "power", title: "You decide what stays", text: "Mods run until you power off. Starting them automatically is a separate switch, and it turns itself off when something looks wrong." },
    { icon: "trash", title: "Removable in one click", text: "Uninstall puts the goggles back as they were. Your settings can be kept for later." },
  ];
</script>

<svelte:head>
  <title>tinkerglass — mods for DJI Goggles 3</title>
  <meta name="description" content="Install and manage mods on DJI Goggles 3 from the browser: PC Display, custom backgrounds and more." />
</svelte:head>

<section class="hero">
  <div class="wrap hero-in">
    <div class="copy">
      <span class="eyebrow">For DJI Goggles 3 · firmware {firmware.platforms.zv902.latest}</span>
      <h1>Mods for your goggles, <span class="grad-text">installed from the browser.</span></h1>
      <p class="lede">
        Plug the goggles in, click Install, and find new entries in their menu. Nothing to download,
        no account, and everything can be removed again.
      </p>
      <div class="row cta">
        <a class="btn primary big" href={resolve("/app")}><Icon name="plug" /> Open the app</a>
        <a class="btn big" href={resolve("/mods")}>See the mods</a>
      </div>
      <p class="small muted">Works in Chrome or Edge on a computer, and Chrome on Android. Free and
        <a href={REPO_URL}>open source</a>.</p>
    </div>
    <div class="art" aria-hidden="true">
      <svg viewBox="0 0 360 260" width="100%">
        <defs>
          <linearGradient id="lens" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="var(--accent)" />
            <stop offset="1" stop-color="var(--accent-2)" stop-opacity="0.85" />
          </linearGradient>
        </defs>
        <rect x="18" y="58" width="324" height="140" rx="58" fill="var(--surface)" stroke="var(--line-strong)" stroke-width="2" />
        <path d="M150 198c8-16 18-24 30-24s22 8 30 24" fill="var(--bg)" stroke="var(--line-strong)" stroke-width="2" />
        <rect class="lens" x="44" y="82" width="120" height="92" rx="40" fill="url(#lens)" />
        <rect class="lens" x="196" y="82" width="120" height="92" rx="40" fill="url(#lens)" />
        <g fill="var(--accent-ink)" opacity="0.95">
          <rect x="70" y="106" width="68" height="8" rx="4" />
          <rect x="70" y="122" width="48" height="8" rx="4" opacity="0.7" />
          <rect x="70" y="138" width="58" height="8" rx="4" opacity="0.5" />
        </g>
        <circle class="ring" cx="256" cy="128" r="22" fill="none" stroke="var(--accent-ink)" stroke-width="6" />
        <circle cx="256" cy="128" r="8" fill="var(--accent-ink)" />
        <rect x="170" y="20" width="20" height="40" rx="6" fill="var(--surface-2)" stroke="var(--line-strong)" stroke-width="2" />
        <path d="M180 20V6" stroke="var(--line-strong)" stroke-width="4" stroke-linecap="round" />
      </svg>
    </div>
  </div>
</section>

<section class="wrap block">
  <h2>What you get</h2>
  <div class="grid three">
    {#each features as f (f.title)}
      <div class="card feature">
        <span class="ico"><Icon name={f.icon} size={22} /></span>
        <h3>{f.title}</h3>
        <p class="muted">{f.text}</p>
      </div>
    {/each}
  </div>
</section>

<section class="wrap block">
  <h2>Three steps</h2>
  <ol class="steps">
    <li><span class="n">1</span><div><h3>Connect</h3><p class="muted">Switch the goggles on and plug them in with a USB-C cable.</p></div></li>
    <li><span class="n">2</span><div><h3>Install</h3><p class="muted">Pick your mods (the good ones are already ticked) and click Install. It takes about a minute.</p></div></li>
    <li><span class="n">3</span><div><h3>Use</h3><p class="muted">The mods are in the goggles' menu. Want them after every power-on too? One switch.</p></div></li>
  </ol>
</section>

<section class="wrap block">
  <h2>Built to be safe</h2>
  <div class="grid two">
    {#each safety as f (f.title)}
      <div class="safe">
        <span class="ico"><Icon name={f.icon} size={20} /></span>
        <div><h3>{f.title}</h3><p class="muted">{f.text}</p></div>
      </div>
    {/each}
  </div>
</section>

<section class="wrap block">
  <div class="card community">
    <div>
      <h2>Join the community</h2>
      <p class="muted">Questions, ideas for the next mod, or something you built: talk to the people who make
        tinkerglass and use it. Found a bug? Open an issue on GitHub.</p>
    </div>
    <div class="row cta">
      <a class="btn primary big" href={DISCORD_URL}><Icon name="discord" /> Join the Discord</a>
      <a class="btn big" href={REPO_URL}><Icon name="github" /> GitHub</a>
    </div>
  </div>
</section>

<section class="wrap block">
  <div class="card need">
    <h3>What you need</h3>
    <ul>
      <li>DJI Goggles 3 with firmware {firmware.platforms.zv902.latest} (update with DJI Fly first). DJI Goggles N3: experimental, firmware 01.00.0900 only.</li>
      <li>Chrome or Edge on a computer, or Chrome on Android, and a USB-C cable. iPhone and iPad can't connect (iOS has no WebUSB).</li>
      <li>On Windows: the WinUSB driver for the goggles' <b>BULK Interface (Interface 4)</b>, once (<a href="https://zadig.akeo.ie">Zadig</a>)</li>
    </ul>
  </div>
  <p class="small muted fine">
    Enabling ADB is an unauthorized modification of your own device. It may void your warranty, and
    DJI's terms may allow them to act on your account. Use it only on goggles you own. The software
    comes without warranty.
  </p>
</section>

<style>
  /* a faint HUD grid that fades out towards the edges, behind the glow */
  .hero::before { content: ""; position: absolute; inset: 0; pointer-events: none;
    background-image: linear-gradient(var(--grid) 1px, transparent 1px), linear-gradient(90deg, var(--grid) 1px, transparent 1px);
    background-size: 44px 44px; -webkit-mask-image: radial-gradient(70% 90% at 70% 40%, #000, transparent 75%); mask-image: radial-gradient(70% 90% at 70% 40%, #000, transparent 75%); }
  .hero-in { position: relative; }
  .hero { position: relative; overflow: hidden; border-bottom: 1px solid var(--line);
    background: radial-gradient(55% 75% at 80% 30%, var(--hero-glow), transparent 70%), radial-gradient(45% 60% at 100% 100%, var(--hero-glow-2), transparent 70%),
      radial-gradient(40% 60% at 0% 100%, var(--hero-glow-2), transparent 70%), radial-gradient(50% 50% at 10% 0%, var(--hero-glow), transparent 70%); }
  .hero-in { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 40px; align-items: center; padding-block: 64px 56px; }
  .copy { display: grid; gap: 20px; }
  .lede { font-size: 18.5px; color: var(--muted); line-height: 1.55; }
  .cta { gap: 12px; }
  .art svg { display: block; max-width: 420px; margin-inline: auto; filter: drop-shadow(0 24px 40px var(--hero-glow)); animation: float 6s ease-in-out infinite; }
  .art :global(.lens) { filter: drop-shadow(0 0 10px var(--hero-glow)); }
  .art :global(.ring) { transform-box: fill-box; transform-origin: center; animation: pulse 3s ease-in-out infinite; }
  @keyframes float { 50% { transform: translateY(-8px); } }
  @keyframes pulse { 50% { transform: scale(1.12); opacity: 0.75; } }
  .block { padding-top: 56px; display: grid; gap: 20px; }
  /* section headings: a short gradient bar above */
  .block > h2::before { content: ""; display: block; width: 36px; height: 4px; border-radius: 4px; background: var(--grad); margin-bottom: 12px; }
  .grid { display: grid; gap: 16px; }
  .three { grid-template-columns: repeat(auto-fit, minmax(min(250px, 100%), 1fr)); }
  .two { grid-template-columns: repeat(auto-fit, minmax(min(340px, 100%), 1fr)); gap: 24px 32px; }
  .ico { display: inline-grid; place-items: center; width: 40px; height: 40px; border-radius: 11px; background: var(--accent-soft); color: var(--accent); flex: none; }
  .feature .ico { background: var(--accent) var(--grad); color: var(--accent-ink); box-shadow: var(--glow); }
  .feature { gap: 10px; transition: transform 0.2s, box-shadow 0.2s, border-color 0.2s; }
  .feature { position: relative; overflow: hidden; }
  .feature::after { content: ""; position: absolute; inset: -40% -20% auto auto; width: 160px; height: 160px; border-radius: 50%; pointer-events: none;
    background: radial-gradient(circle, var(--hero-glow), transparent 70%); opacity: 0; transition: opacity 0.3s; }
  .feature:hover { transform: translateY(-3px); box-shadow: var(--shadow-lg); border-color: color-mix(in srgb, var(--accent) 45%, var(--line)); }
  .feature:hover::after { opacity: 1; }
  .safe { padding: 14px; border-radius: var(--r-sm); border: 1px solid var(--line); background: var(--surface); transition: border-color 0.2s; }
  .safe:hover { border-color: color-mix(in srgb, var(--accent) 45%, var(--line)); }
  .steps { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(250px, 100%), 1fr)); gap: 16px; }
  .steps li { display: flex; gap: 14px; align-items: flex-start; }
  .n { display: inline-grid; place-items: center; width: 34px; height: 34px; border-radius: 50%; background: var(--accent) var(--grad); color: var(--accent-ink); font-weight: 750; flex: none; box-shadow: var(--glow); }
  .steps h3 { margin-bottom: 4px; }
  .safe { display: flex; gap: 14px; align-items: flex-start; }
  .safe h3 { margin-bottom: 2px; }
  /* the community band: the hero's glow and grid in small, so the page ends where it began */
  .community { position: relative; overflow: hidden; display: flex; flex-wrap: wrap; gap: 20px 32px; align-items: center; justify-content: space-between;
    padding: 28px 32px; border-color: color-mix(in srgb, var(--accent) 35%, var(--line));
    background: radial-gradient(60% 120% at 100% 0%, var(--hero-glow), transparent 70%), radial-gradient(50% 120% at 0% 100%, var(--hero-glow-2), transparent 70%), var(--surface); }
  .community > div:first-child { flex: 1 1 380px; display: grid; gap: 8px; }
  .community p { max-width: 60ch; }
  ul { margin: 0; padding-left: 18px; display: grid; gap: 6px; }
  .fine { padding-top: 8px; }
  @media (max-width: 800px) {
    .hero-in { grid-template-columns: 1fr; padding-block: 36px 28px; gap: 24px; }
    .art { order: -1; }
    .art svg { max-width: 210px; }
    .block { padding-top: 40px; }
    .community { padding: 22px 20px; }
  }
</style>
