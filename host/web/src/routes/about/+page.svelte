<script lang="ts">
  import { SOURCE_URL } from "#web/site.ts";
</script>

<svelte:head><title>tinkerglass — about</title></svelte:head>

<section class="wrap stack page">
  <h1>About</h1>
  <p>
    tinkerglass is a mod platform for the DJI Goggles 3 (and, experimentally, the Goggles N3): it installs small modules next to the stock
    software, starts them, and gives the goggles back their stock state when asked.
  </p>

  <h2>Credits</h2>
  <p>tinkerglass is based on two projects by grom-labs:</p>
  <ul>
    <li><strong>toolya</strong> — <a href="https://toolya.dev">https://toolya.dev</a>, by grom-labs (AGPL-3.0)</li>
    <li><strong>natartos</strong>, by grom-labs (AGPL-3.0)</li>
  </ul>
  <p class="small muted">Their copyright notices are kept in the NOTICE file that comes with the source.
    The libraries and fonts tinkerglass ships are listed with their licenses in THIRD-PARTY-NOTICES.</p>

  <h2>License</h2>
  <p>
    tinkerglass is free software: you can redistribute it and/or modify it under the terms of the GNU
    Affero General Public License, version 3 or (at your option) any later version.
    It comes with <strong>no warranty</strong>, to the extent permitted by law; see the
    <a href="https://www.gnu.org/licenses/agpl-3.0.html">GNU AGPL</a> for details.
  </p>
  <p>
    Source code: {#if SOURCE_URL}<a href={SOURCE_URL}>{SOURCE_URL}</a>{:else}published with every release of this site{/if}.
  </p>

  <h2>Trademarks</h2>
  <p class="small muted">Not affiliated with, authorized, or endorsed by DJI. DJI, Goggles 3, and related
    product names are trademarks of SZ DJI Technology Co., Ltd.</p>
</section>
