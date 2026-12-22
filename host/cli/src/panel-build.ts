import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Rollup } from "vite";
import { validateManifest } from "../../core/src/mod/manifest.ts";

/** Bundle a standalone panel into one HTML file, with its assets inlined. */
export async function buildPanelHtml(root: string, dir: string): Promise<string> {
  const modDir = resolve(dir);
  const manifest = validateManifest(JSON.parse(readFileSync(join(modDir, "mod.json"), "utf8")), modDir);
  if (manifest.schema !== 3 || !manifest.web?.panel) throw new Error("standalone mod must declare a panel");
  // loaded here, not at the top: the installed package has no vite
  const { svelte } = await import("@sveltejs/vite-plugin-svelte");
  const { build: viteBuild } = await import("vite");
  const result = await viteBuild({
    configFile: false, root: join(modDir, "web"), publicDir: false,
    plugins: [{
      name: "panel-svelte-resolution",
      enforce: "pre",
      async resolveId(source) {
        if (source !== "svelte" && !source.startsWith("svelte/")) return null;
        return this.resolve(source, join(root, "host/web/vite.config.ts"), { skipSelf: true });
      },
    }, svelte({ configFile: false })],
    resolve: { alias: [
      { find: "#tg/panel.css", replacement: join(root, "device/sdk/panel.css") },
      { find: "#tg/panel", replacement: join(root, "device/sdk/panel.ts") },
    ] },
    build: { write: false, emptyOutDir: false, assetsInlineLimit: () => true, cssCodeSplit: false,
      rolldownOptions: { output: { codeSplitting: false } } },
    logLevel: "silent",
  });
  if (Array.isArray(result) || !result || !("output" in result)) throw new Error("unexpected panel build output");
  const files = result.output as Rollup.OutputAsset[] | Rollup.OutputChunk[];
  const page = files.find((item) => item.fileName === "index.html");
  const scripts = files.filter((item) => item.type === "chunk");
  const styles = files.filter((item) => item.type === "asset" && item.fileName.endsWith(".css"));
  if (!page || page.type !== "asset" || typeof page.source !== "string" ||
      scripts.length !== 1 || scripts[0].type !== "chunk" || styles.length > 1 ||
      files.length !== 2 + styles.length)
    throw new Error("panel build must produce one page, one script and at most one stylesheet");
  const script = scripts[0];
  if (/<\/script/i.test(script.code)) throw new Error("panel script contains an unsafe HTML closing tag");
  let html = page.source;
  const scriptTag = new RegExp(`<script\\s+type="module"\\s+crossorigin\\s+src="/?${script.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"></script>`);
  if (!scriptTag.test(html)) throw new Error("panel HTML has no generated module script");
  html = html.replace(scriptTag, () => `<script type="module">${script.code}</script>`);
  if (styles.length) {
    const style = styles[0];
    if (style.type !== "asset" || typeof style.source !== "string" || /<\/style/i.test(style.source))
      throw new Error("invalid panel stylesheet");
    const styleTag = new RegExp(`<link\\s+rel="stylesheet"\\s+crossorigin\\s+href="/?${style.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}">`);
    if (!styleTag.test(html)) throw new Error("panel HTML has no generated stylesheet");
    html = html.replace(styleTag, () => `<style>${style.source}</style>`);
  }
  return html;
}

export async function buildPanel(root: string, dir: string): Promise<string> {
  const modDir = resolve(dir);
  const manifest = validateManifest(JSON.parse(readFileSync(join(modDir, "mod.json"), "utf8")), modDir);
  const html = await buildPanelHtml(root, modDir);
  const out = join(root, "out", "panels", manifest.id);
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).some((name) => name !== "index.html")) throw new Error(`unexpected files in ${out}`);
  const path = join(out, "index.html");
  writeFileSync(path, html);
  return out;
}
