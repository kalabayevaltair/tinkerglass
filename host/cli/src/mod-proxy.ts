import { readFileSync } from "node:fs";
import {
  createAdminToken, ATTESTATIONS_WRITE_SCOPE, ADMIN_TOKEN_SCOPES, ADMIN_TOKEN_TTL_SECONDS, type AdminTokenScope,
} from "../../proxy/src/admin-auth.ts";
import { serveProxy } from "../../proxy/src/server.ts";
import { InvalidArgumentError, Option } from "commander";
import { proxyDirOptions, proxyOptions, type ProxyOpts } from "./proxy-options.ts";
import { act, int, mod } from "./registry.ts";

function scopes(value: string, previous: AdminTokenScope[] = []): AdminTokenScope[] {
  return [...previous, ...value.split(",").map((scope) => {
    const supported = ADMIN_TOKEN_SCOPES.find((candidate) => candidate === scope);
    if (!supported) throw new InvalidArgumentError(`unsupported admin scope ${scope}`);
    return supported;
  })];
}

export const proxy = mod.command("proxy").description("run the mod marketplace proxy; cache announced GitHub mods and refresh stars periodically")
  .option("--host <host>", "address to listen on", "127.0.0.1");
proxyDirOptions(proxy, { port: true });
proxy.action(act<ProxyOpts & { host: string }>(async ({ opts, out }) => {
  const running = await serveProxy({ ...proxyOptions(opts), host: opts.host });
  out(`mod proxy at ${running.url}/repos; Ctrl-C to stop`, { ok: true, url: running.url });
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await running.close();
}));

proxy.command("token").description("create an Ed25519 JWT for mod proxy admin operations (maximum lifetime 1 hour)")
  .requiredOption("--key <pem>", "admin private key file")
  .addOption(new Option("--expires-in <seconds>", `token lifetime (default ${ADMIN_TOKEN_TTL_SECONDS})`).argParser(int(1)))
  .addOption(new Option("--scope <scopes>", `comma-separated scopes: ${ADMIN_TOKEN_SCOPES.join(", ")} (default ${ATTESTATIONS_WRITE_SCOPE})`).argParser(scopes))
  .action(act<{ key: string; expiresIn?: number; scope?: AdminTokenScope[] }>(({ opts, out }) => {
    const lifetime = opts.expiresIn ?? ADMIN_TOKEN_TTL_SECONDS;
    const scope = opts.scope ?? [ATTESTATIONS_WRITE_SCOPE];
    let privateKey: string;
    try { privateKey = readFileSync(opts.key, "utf8"); }
    catch (error) { throw new Error(`cannot read admin private key ${opts.key}`, { cause: error }); }
    const token = createAdminToken(privateKey, Date.now(), lifetime, scope);
    out(token, { ok: true, token, expiresIn: lifetime, scope: scope.join(" ") });
  }));
