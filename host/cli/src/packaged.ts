// What the installed npm package (`npm i -g tinkerglass`) carries: the site of its own version, and in it the
// device bundle of that version (the site embeds the plain bundle; host/release/pack-npm.mjs).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bundleFileName, readBundle, requireBundleFor, type Bundle } from "../../core/src/bundle.ts";

export const embeddedSite = (root: string) => join(root, "site");

/** The device bundle the package carries for these goggles (pack-npm.mjs made its version the package's). */
export async function embeddedBundle(root: string, platform: string): Promise<Bundle> {
  const file = join(embeddedSite(root), "bundle", bundleFileName(platform));
  if (!existsSync(file)) throw new Error(`this tinkerglass package has no bundle for ${platform} (${file} is missing): reinstall it with npm i -g tinkerglass`);
  const bundle = await readBundle(new Uint8Array(readFileSync(file)), "official");
  requireBundleFor(bundle, platform);
  return bundle;
}
