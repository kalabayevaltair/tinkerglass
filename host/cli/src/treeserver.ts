// The control protocol server tg's reads run on the goggles (status, config, network, logs,
// doctor; adblink.ts): this tree's. With an NDK it is built, and remembered with a key of what it
// is built from, so an unchanged tree builds nothing; without one it comes from the CI bundle of
// HEAD (downloaded once per commit).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serverOf, type Server } from "../../core/src/adblink.ts";
import { readBundle } from "../../core/src/bundle.ts";
import { targetPlatform } from "../../core/src/contract.ts";
import { build, buildVersion, findNdk } from "./build.ts";
import { headCiBundle } from "./ci.ts";

export interface TreeServer { server: Server; version: string }

const sha256 = (d: Uint8Array) => createHash("sha256").update(d).digest("hex");

/** What the server is built from: every file under device/ and contract/ (tracked, or new and not
 *  ignored), the build version (it is in the binary) and the NDK. */
export function serverKey(root: string, ndk: string): string {
  const files = execFileSync("git", ["-C", root, "ls-files", "-z", "-co", "--exclude-standard", "--", "device", "contract"])
    .toString().split("\0").filter(Boolean).sort();
  const h = createHash("sha256").update(`${buildVersion(root)}\0${ndk}\0`);
  for (const f of files) {
    const p = join(root, f);
    if (!existsSync(p)) continue;   // deleted, not yet staged
    h.update(`${f}\0`).update(readFileSync(p)).update("\0");
  }
  return h.digest("hex");
}

function writeWhole(path: string, data: string | Uint8Array) {
  writeFileSync(`${path}.${process.pid}.tmp`, data);
  renameSync(`${path}.${process.pid}.tmp`, path);
}

/** The built server for `key`, from `<out>/cache/server<name>` or made by `make` (and remembered there;
 *  one entry, the latest). The binary is checked against its recorded sha256: a half-written or
 *  damaged one is made again. */
export async function cachedServer(out: string, key: string, make: () => Promise<TreeServer>, name = ""): Promise<TreeServer & { cached: boolean }> {
  const dir = join(out, `cache/server${name}`), meta = join(dir, "server.json"), bin = join(dir, "tinkerglass_link");
  try {
    const m = JSON.parse(readFileSync(meta, "utf8")) as { key: string; version: string; sha256: string };
    const data = new Uint8Array(readFileSync(bin));
    if (m.key === key && sha256(data) === m.sha256) return { server: { data, sha256: m.sha256 }, version: m.version, cached: true };
  } catch { /* none yet */ }
  const made = await make();
  mkdirSync(dir, { recursive: true });
  writeWhole(bin, made.server.data);
  writeWhole(meta, JSON.stringify({ key, version: made.version, sha256: made.server.sha256 }));
  return { ...made, cached: false };
}

const fromZip = async (zip: string): Promise<TreeServer> => {
  const bundle = await readBundle(new Uint8Array(readFileSync(zip)), "local");
  return { server: serverOf(bundle), version: bundle.meta.version };
};

/** For the goggles of `platform`: each model has its own build. */
export async function treeServer(root: string, log: (s: string) => void = () => {}, platform = targetPlatform()): Promise<TreeServer> {
  const out = join(root, "out"), ndk = findNdk();
  if (!ndk) {
    const dirty = execFileSync("git", ["-C", root, "status", "--porcelain", "--", "device", "contract"]).toString().trim();
    const { zip, sha } = headCiBundle(root, out, platform);
    if (dirty) log(`note: no Android NDK, so the goggles run the server of ${sha.slice(0, 8)}'s CI bundle, without your changes under device/ or contract/`);
    return fromZip(zip);
  }
  // its own output folder: another command's build of this tree writes out/'s bundle meanwhile;
  // core only: a broken local mod must not cost the reads their server
  return cachedServer(out, serverKey(root, ndk), async () =>
    fromZip(join(root, (await build(root, { platform, out: join(out, `cache/server-build-${platform}`), coreOnly: true })).zip)), `-${platform}`);
}
