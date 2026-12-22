import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { modSource } from "../../core/src/mod/source.ts";
import { compareModCounts, listKnownMods, proxiedTrust } from "../../core/src/mod/proxy.ts";
import { isTrusted, matchesTrust, type TrustFilter } from "../../core/src/mod/trust.ts";
import { serveProxy } from "../../proxy/src/server.ts";
import { Option } from "commander";
import { modReader, modSelection, modSourceOptions, modVariantOptions, type ModSourceOpts, type ModVariantOpts } from "./mod-reader.ts";
import { proxyDirOptions, proxyOptions, type ProxyOpts } from "./proxy-options.ts";
import { act, INSTALLED, mod, ROOT } from "./registry.ts";

const list = mod.command("list").description("list trusted marketplace mods: built in the tinkerglass-org organization or trusted by maintainers")
  .option("--all", "include every known release, not only the newest of each mod")
  .addOption(new Option("--sort <by>", "order by popularity").choices(["downloads", "stars"]))
  .addOption(new Option("--trust <role>", "only mods with a verified attestation of this role").choices(["provenance", "org", "maintainer"]));
modSourceOptions(list);
proxyDirOptions(list, { conflicts: ["modProxy"] });
list.action(act<ModSourceOpts & ProxyOpts & { all?: boolean; sort?: "downloads" | "stars"; trust?: TrustFilter }>(async ({ opts, out }) => {
  const trustFilter: TrustFilter = opts.trust ?? "all";
  const sort = opts.sort;
  const url = opts.modProxy;
  const proxy = url ? null : await serveProxy({ ...proxyOptions(opts, 0), port: 0, refresh: false });
  try {
    if (proxy) await proxy.proxy.refresh();
    const proxyUrl = proxy ? proxy.url : String(url);
    const verified = await Promise.all((await listKnownMods(proxyUrl, !!opts.all)).map(async (mod) =>
      ({ mod, trust: await proxiedTrust(proxyUrl, mod) })));
    const mods = verified.filter(({ trust }) => (opts.allowUntrusted || isTrusted(trust)) && matchesTrust(trust, trustFilter))
      .map(({ mod, trust }) => ({ ...mod, trust }));
    if (sort) mods.sort((a, b) => compareModCounts(a[sort], b[sort]) ||
      a.name.localeCompare(b.name) || a.source.url.localeCompare(b.source.url));
    const lines = mods.map((mod) =>
      `${mod.id} ${mod.version} ${mod.source.url} ${mod.tag} sha256:${mod.sha256} downloads=${mod.downloads} stars=${mod.stars ?? "unknown"} trust=${(["org", "maintainer", "provenance"] as const).filter((role) => mod.trust[role]).join(",") || "none"}${mod.yanked !== undefined ? ` (yanked${mod.yanked ? `: ${mod.yanked}` : ""})` : ""}`);
    out(lines.join("\n") || "no mods available", { ok: true, mods });
  } finally { await proxy?.close(); }
}));

const fetchCommand = mod.command("fetch").description("cache/register and download a mod release through the shared mod proxy cache")
  .argument("<repository>", "mod repository URL")
  .addOption(new Option("--out <file>", "write the archive here (default: out/<repository>-<version>.zip)"));
modVariantOptions(fetchCommand);
modSourceOptions(fetchCommand);
proxyDirOptions(fetchCommand, { conflicts: ["modProxy"] });
fetchCommand.action(act<ModSourceOpts & ModVariantOpts & ProxyOpts & { out?: string }>(async ({ opts, args, out }) => {
  const selection = modSelection(opts);
  const output = opts.out;
  const source = modSource(args[0]);
  const release = await (async () => {
    if (opts.modProxy) return modReader(opts)(source, selection?.tag, selection);
    const proxy = await serveProxy({ ...proxyOptions(opts, 0), port: 0, refresh: false });
    try { return await modReader({ ...opts, modProxy: proxy.url })(source, selection?.tag, selection); }
    finally { await proxy.close(); }
  })();
  // a checkout keeps downloads in its out/; an installed package's folder is not the user's to write to
  const dir = INSTALLED ? process.cwd() : join(ROOT, "out");
  const file = output ? resolve(output) : join(dir, `${release.source.repo}-${release.mod.meta.manifest.version}.zip`);
  if (!output) mkdirSync(dir, { recursive: true });
  writeFileSync(file, release.archive, { flag: "wx" });
  const path = relative(process.cwd(), file);
  out(`${path}: ${release.mod.meta.manifest.id} ${release.mod.meta.manifest.version}`, {
    ok: true, path, source: release.source.url, tag: release.tag, releaseId: release.releaseId,
    assetId: release.assetId, sha256: release.digest,
  });
}));
