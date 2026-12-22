// The npm package `tinkerglass` (`npm i -g tinkerglass`, `npx tinkerglass`): the CLI compiled to one file, with
// the site of this version (host/web/build) beside it, which embeds the device bundle. A `tg` from it needs only
// Node; it works on the goggles with the bundle it carries and serves the site with `tg web`.
// Usage: node host/release/pack-npm.mjs [--site=host/web/build] [--out=out/npm]
// Run it from the repository root, after `tg web --build --bundle=<core-only bundle>` (release.yml does).
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { unzipSync } from "fflate";

const flag = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const site = resolve(flag("site", join(root, "host/web/build")));
const out = resolve(flag("out", join(root, "out/npm")));

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const fail = (why) => { console.error(`pack-npm: ${why}`); process.exit(1); };

// The site's embedded bundles are the ones the package ships (the Goggles 3's is tinkerglass.zip, the others
// tinkerglass-<platform>.zip), and their version is the package's: a release's plain version (TG_VERSION_SUFFIX=none,
// release.yml checks it against the tag), in CI a -dev-/-pr- one of package.json's.
const bundleDir = join(site, "bundle");
const bundleFiles = existsSync(bundleDir) ? readdirSync(bundleDir).filter((f) => /^tinkerglass(-\w+)?\.zip$/.test(f)).sort() : [];
if (!existsSync(join(site, "index.html")) || !bundleFiles.includes("tinkerglass.zip")) fail(`${site} is no built site with a bundle (tg web --build --bundle=<zip>)`);
const versions = new Set();
for (const f of bundleFiles) {
  const meta = JSON.parse(new TextDecoder().decode(unzipSync(readFileSync(join(bundleDir, f)))["bundle.json"] ?? new Uint8Array()) || "{}");
  if (meta.name !== "tinkerglass" || typeof meta.version !== "string" || (meta.version !== pkg.version && !meta.version.startsWith(`${pkg.version}-`)))
    fail(`${f} of the site is a bundle of ${meta.name} ${meta.version}, package.json is ${pkg.version}`);
  versions.add(meta.version);
}
if (versions.size !== 1) fail(`the site's bundles are of different versions: ${[...versions].join(", ")}`);
const [version] = versions;

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "dist"), { recursive: true });

// `usb` (libusb) and `koffi` (the Windows WinUSB link) are native and installed beside it; vite and the svelte plugin build panels, which only a checkout does
const external = ["usb", "koffi", "vite", "@sveltejs/vite-plugin-svelte"];
await build({
  entryPoints: [join(root, "host/cli/src/main.ts")],
  outfile: join(out, "dist/tg.js"),
  bundle: true, platform: "node", format: "esm", target: "node24",
  external, define: { TG_PACKAGED: "true" }, legalComments: "none", logLevel: "warning",
  banner: { js: "#!/usr/bin/env node" },
});
chmodSync(join(out, "dist/tg.js"), 0o755);

cpSync(site, join(out, "site"), { recursive: true });
for (const f of ["LICENSE", "NOTICE", "THIRD-PARTY-NOTICES"]) cpSync(join(root, f), join(out, f));
cpSync(join(root, "host/release/npm-README.md"), join(out, "README.md"));

writeFileSync(join(out, "package.json"), JSON.stringify({
  name: pkg.name,
  version,
  description: pkg.description,
  license: pkg.license,
  homepage: "https://tinkerglass.org",
  repository: pkg.repository,
  bugs: { url: "https://github.com/tinkerglass-org/tinkerglass/issues" },
  keywords: ["dji", "goggles", "mods", "webusb", "adb"],
  type: "module",
  bin: { tg: "dist/tg.js" },
  engines: pkg.engines,
  optionalDependencies: Object.fromEntries(external.filter((n) => pkg.optionalDependencies?.[n]).map((n) => [n, pkg.optionalDependencies[n]])),
  files: ["dist", "site", "LICENSE", "NOTICE", "THIRD-PARTY-NOTICES"],
  publishConfig: { access: "public", provenance: true },
}, null, 2) + "\n");
console.log(`${out}: tinkerglass ${version}`);
