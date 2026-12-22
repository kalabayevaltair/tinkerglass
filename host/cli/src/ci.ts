// The bundle CI built for a commit (gh), for whatever needs the goggles' code without an NDK:
// tg web, --pr, and the server of tg's reads.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { device, KNOWN_PLATFORMS, platformName, targetPlatform } from "../../core/src/contract.ts";

/** Download the "bundle" artifact of the successful CI run for a commit (into a temp dir); the zip in
 *  it for these goggles. */
export function ciBundle(sha: string, repo: string[] = [], platform = targetPlatform()): string {
  const runs = JSON.parse(execFileSync("gh", ["run", "list", ...repo, "--commit", sha, "--workflow", "ci.yml",
    "--json", "databaseId,conclusion"]).toString()) as { databaseId: number; conclusion: string }[];
  const run = runs.find((r) => r.conclusion === "success");
  if (!run) throw new Error(`no successful CI run for ${sha.slice(0, 8)} (pushed? CI done?)`);
  const dir = mkdtempSync(join(tmpdir(), "tg-ci-"));
  try {
    execFileSync("gh", ["run", "download", String(run.databaseId), ...repo, "-n", "bundle", "-D", dir]);
    const other = KNOWN_PLATFORMS.filter((id) => id !== device.platform), platformOf = (f: string) => other.find((id) => f.endsWith(`-${id}.zip`)) ?? device.platform;
    const zip = readdirSync(dir).find((f) => f.endsWith(".zip") && platformOf(f) === platform);
    if (!zip) throw new Error(`the CI run has no bundle artifact for ${platformName(platform)}`);
    return join(dir, zip);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** The CI bundle of the tree's HEAD, downloaded once per commit and platform into `<out>/cache/ci`
 *  (only the latest commit's are kept). */
export function headCiBundle(root: string, out = join(root, "out"), platform = targetPlatform()): { zip: string; sha: string } {
  const sha = execFileSync("git", ["-C", root, "rev-parse", "HEAD"]).toString().trim();
  const dir = join(out, "cache/ci"), zip = join(dir, `${sha}-${platform}.zip`);
  if (existsSync(zip)) return { zip, sha };
  const got = ciBundle(sha, [], platform);
  try {
    mkdirSync(dir, { recursive: true });
    // other commits' files only: another command of this commit may be copying or reading its own
    for (const f of readdirSync(dir)) if (!f.startsWith(sha)) rmSync(join(dir, f), { force: true });
    copyFileSync(got, `${zip}.${process.pid}.tmp`);
    renameSync(`${zip}.${process.pid}.tmp`, zip);
  } finally {
    rmSync(join(got, ".."), { recursive: true, force: true });
  }
  return { zip, sha };
}
