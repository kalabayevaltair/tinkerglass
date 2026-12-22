// The marketplace page of the web app, mounted with a fake marketplace proxy and a fake installed snapshot, for
// the browser test of the catalog's repository dropdown. ?scenario=local: as installed, with a local checkout of alpha.
// ?scenario=installed: alpha is installed from repository A at
// a release the marketplace lists; ?scenario=unlisted: from A at a release it no longer lists. Repositories A and
// B both list alpha 1.0.0.
import { mount } from "svelte";
import { validateManifest } from "../../../core/src/mod/manifest.ts";
import MarketplaceInstall from "../../src/lib/components/MarketplaceInstall.svelte";
import { app, localMods } from "./app.ts";

const A = "https://github.com/owner-a/alpha-mod";
const B = "https://github.com/owner-b/alpha-mod";
const digest = (letter: string) => letter.repeat(64);
const manifest = (version: string) => validateManifest({
  schema: 3, id: "alpha", name: "Alpha", summary: "A useful mod", version, sdk: "^1.0.0",
  platforms: { zv902: "^1.0.0" }, build: { preload: { src: ["main.c"] } },
});
const repo = (url: string, sha: string) => ({
  url, releases: [{ tag: "v1.0.0", releaseId: 1, mods: { alpha: [{ assetId: 1, sha256: sha, size: 1, manifest: manifest("1.0.0") }] } }],
});

const json = (value: unknown) => Response.json(value);
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.pathname === "/repos") return json({ repos: [repo(A, digest("a")), repo(B, digest("b"))] });
  if (url.pathname.endsWith("/-/stars")) return json({ stars: 1 });
  if (url.pathname.endsWith("/downloads")) return json({ downloads: 1 });
  if (url.pathname.endsWith("/attestations")) return json({ bundles: [], githubIds: [] });
  return new Response("not found", { status: 404 });
};

const scenario = new URLSearchParams(location.search).get("scenario");
const listed = scenario !== "unlisted";
if (scenario === "local") {
  localMods.push({ id: "alpha", directory: "alpha" });
  app.bundle = { meta: { sdk: "1.4.0", mods: [{ manifest: manifest("2.0.0") }] } };
}
app.snapshot = {
  dir: "/data/tinkerglass", version: "1.0.0",
  mods: [{
    id: "alpha", version: listed ? "1.0.0" : "0.9.0",
    release: {
      identity: { schema: 1, source: A, tag: listed ? "v1.0.0" : "v0.9.0", releaseId: 1, assetId: 1, sha256: digest(listed ? "a" : "c") },
      manifest: manifest(listed ? "1.0.0" : "0.9.0"), files: [],
    },
  }],
};
(globalThis as unknown as { app: typeof app }).app = app;
mount(MarketplaceInstall, { target: document.getElementById("app")! });
