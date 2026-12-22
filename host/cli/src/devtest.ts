// tg dev test: the platform's host tests, natively where all of them can run here
// (Linux with a C compiler), else in the container of host/dev/Dockerfile, which only provides
// the environment (Node, pnpm, gcc, git). Natively elsewhere, the tests that need Linux or a C compiler
// are reported as skipped (host/testing.ts).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Option } from "commander";
import { act, dev, ROOT } from "./registry.ts";

const IMAGE = "tinkerglass-dev";
const STORE = "tinkerglass-dev-pnpm-store";   // volume: pnpm's package store, kept between runs
const BRIDGE_TESTS = "mods/pcdisplay/bridge/tests/run.sh";

const ok = (cmd: string, args: string[], timeout?: number) =>
  spawnSync(cmd, args, { stdio: "ignore", timeout }).status === 0;
const run = (cmd: string, args: string[], shell = false) =>
  spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", shell }).status ?? 1;

/** Linux with a C compiler: every test runs natively. */
export const nativeComplete = () => process.platform === "linux" && ok("cc", ["--version"]);

/** A container runtime whose engine answers (Docker Desktop can hang when its engine is stuck). */
export function containerRuntime(): string | null {
  for (const rt of ["docker", "podman"]) {
    // an engine that answers prints its version; a broken one may exit 0 with an error on stderr.
    // `version --format {{.Server.Version}}` is the same for both (podman's `info` has no .ServerVersion)
    const r = spawnSync(rt, ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 10_000 });
    if (r.status === 0 && /^\d/.test(r.stdout.trim())) return rt;
  }
  return null;
}

/** Why no runtime answers: installed but its engine is stopped or stuck, or none installed. */
export function noRuntimeReason(): string {
  const installed = ["docker", "podman"].filter((rt) => ok(rt, ["--version"], 10_000));
  if (!installed.length) return "neither docker nor podman is installed";
  return `${installed.join(" and ")} installed, but its engine does not answer (no reply within 10 s, or an error): `
    + "start it, or restart it if it seems to run (Docker Desktop: Troubleshoot → Restart, or quit and start it)";
}

function native(): number {
  // npm comes with Node and runs the same script `pnpm test` does; on Windows it is npm.cmd,
  // which only a shell starts
  const code = run("npm run --silent test", [], true);
  if (process.platform !== "linux" || !ok("gcc", ["--version"])) {
    process.stderr.write(`(skipped ${BRIDGE_TESTS}: needs Linux and gcc; tg dev test --container runs it)\n`);
    return code;
  }
  return run("bash", [BRIDGE_TESTS]) || code;
}

function container(): number {
  const rt = containerRuntime();
  if (!rt) throw new Error(`no container for the tests that need Linux and a C compiler: ${noRuntimeReason()}. `
    + "tg dev test --native runs the rest (those are reported as skipped)");
  // pnpm at package.json's version ("pnpm@12.23.0" is also what npm installs)
  const pnpm = String(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).packageManager ?? "pnpm").split("+")[0];
  const built = run(rt, ["build", "--quiet", "--build-arg", `PNPM=${pnpm}`, "--tag", IMAGE, join(ROOT, "host/dev")]);
  if (built !== 0) return built;
  // the checkout read-only; the tests run in a copy, so nothing in it changes and this machine's
  // node_modules never meet the container's
  const script = [
    "mkdir /work && cd /src",
    "tar --exclude=./node_modules --exclude=./out --exclude=./.git -cf - . | tar -xf - -C /work",
    "cd /work && pnpm install --frozen-lockfile --store-dir /pnpm-store --reporter=silent",
    "pnpm test",
    `bash ${BRIDGE_TESTS}`,
  ].join(" && ");
  return run(rt, ["run", "--rm", "--tmpfs", "/tmp:exec,mode=1777", "--volume", `${ROOT}:/src:ro`, "--volume", `${STORE}:/pnpm-store`, IMAGE, "sh", "-c", script]);
}

dev.command("test").description("every host test: natively on Linux with a C compiler, else in the container (host/dev/Dockerfile; docker or podman)")
  .addOption(new Option("--native", "run here regardless (what needs Linux or a C compiler is skipped)").conflicts("container"))
  .addOption(new Option("--container", "run in the container").conflicts("native"))
  .action(act<{ native?: boolean; container?: boolean }>(({ opts }) => {
    if (opts.native) return native();
    if (opts.container || !nativeComplete()) return container();
    return native();
  }));
