import { readFileSync } from "node:fs";
import {
  ATTESTATIONS_WRITE_SCOPE, CACHE_DELETE_SCOPE, createAdminToken, YANKS_WRITE_SCOPE,
  type AdminTokenScope,
} from "../../proxy/src/admin-auth.ts";
import { GITHUB_HOST } from "../../proxy/src/forge.ts";
import proxyContract from "../../../contract/mod-proxy.json" with { type: "json" };
import { Option, InvalidArgumentError, type Command } from "commander";
import { act, allowEmpty, type Out } from "./registry.ts";
import { proxy } from "./mod-proxy.ts";

const KEY_TTL_SECONDS = 60;
const ADMIN_REQUEST_TIMEOUT_MS = 60_000;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const MOD_ID = /^[a-z][a-z0-9_]{1,31}$/;
const DIGEST = /^[0-9a-f]{64}$/;

/** What an admin request names; each command requires the parts it needs. */
interface Target { repo?: string; tag?: string; mod?: string; sha256?: string }

function required(value: string | undefined, key: string): string {
  if (!value) throw new Error(`provide --${key}`);
  return value;
}

function repoPath(o: Target): string {
  const parts = required(o.repo, "repo").split("/");
  if (parts.length !== 2 || parts.some((part) => !SEGMENT.test(part) || part.includes("..")))
    throw new Error("--repo must be owner/repository");
  return `/repos/${GITHUB_HOST}/${parts.map(encodeURIComponent).join("/")}`;
}

function releasePath(o: Target): string {
  return `${repoPath(o)}/-/releases/${encodeURIComponent(required(o.tag, "tag"))}`;
}

function modPath(o: Target): string {
  const mod = required(o.mod, "mod");
  if (!MOD_ID.test(mod)) throw new Error("--mod must be a valid mod ID");
  return `${releasePath(o)}/mods/${encodeURIComponent(mod)}`;
}

function variantPath(o: Target): string {
  const digest = required(o.sha256, "sha256");
  if (!DIGEST.test(digest)) throw new Error("--sha256 must be a lowercase SHA-256 digest");
  return `${modPath(o)}/variants/${digest}`;
}

export function proxyUrl(base: string, path: string): string {
  let url: URL;
  try { url = new URL(base); }
  catch (error) { throw new Error("--url must be an absolute HTTP(S) URL", { cause: error }); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("--url must be an absolute HTTP(S) URL without credentials, query or fragment");
  const prefix = url.pathname.replace(/\/+$/, "");
  const [pathname, query] = path.split("?");
  url.pathname = `${prefix}${pathname}`;
  if (query) url.search = query;
  return url.toString();
}

/** How a command proves itself to the proxy: a key signing a short-lived token, or a token made by `tg mod proxy token`. */
export interface AuthOpts { url?: string; key?: string; token?: string }

export function authOptions(c: Command): Command {
  return c
    .option("--url <url>", "mod proxy to talk to (default: the public proxy)")
    .addOption(new Option("--key <pem>", "admin private key file").conflicts("token"))
    .option("--token <jwt>", "admin token from tg mod proxy token");
}

export function authorization(o: AuthOpts, scope: AdminTokenScope): string {
  if (o.token !== undefined) {
    if (!o.token || /\s/.test(o.token)) throw new Error("--token must be a compact JWT");
    return o.token;
  }
  if (!o.key) throw new Error("provide --key or --token");
  let pem: string;
  try { pem = readFileSync(o.key, "utf8"); }
  catch (error) { throw new Error(`cannot read admin private key ${o.key}`, { cause: error }); }
  return createAdminToken(pem, Date.now(), KEY_TTL_SECONDS, [scope]);
}

function parseBundle(path: string): string {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { throw new Error(`cannot read attestation bundle ${path}`, { cause: error }); }
  try { JSON.parse(text); }
  catch (error) { throw new Error(`attestation bundle ${path} is not valid JSON`, { cause: error }); }
  return text;
}

export async function requestProxy(url: string, method: "POST" | "DELETE", token: string | undefined,
  body: string | undefined, out: Out): Promise<number> {
  const response = await fetch(url, {
    method,
    redirect: "error",
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    signal: AbortSignal.timeout(ADMIN_REQUEST_TIMEOUT_MS),
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  let result: unknown;
  if (text) {
    try { result = JSON.parse(text); }
    catch (error) {
      if (!response.ok) throw new Error(`proxy returned HTTP ${response.status}: ${text}`, { cause: error });
      throw new Error(`proxy returned invalid JSON with HTTP ${response.status}`, { cause: error });
    }
  }
  if (!response.ok) {
    const message = result && typeof result === "object" && !Array.isArray(result) &&
      "error" in result && typeof result.error === "string" ? result.error : text;
    throw new Error(`proxy returned HTTP ${response.status}${message ? `: ${message}` : ""}`);
  }
  out(`${method} ${new URL(url).pathname}: ${response.status}`, {
    ok: true, status: response.status, path: new URL(url).pathname,
    ...(result === undefined ? {} : { result }),
  });
  return 0;
}

type Level = "repo" | "release" | "mod" | "variant";

interface AdminCommand<O> {
  summary: string;
  /** the part of the cache the command names; its options are required */
  level?: Level;
  method: "POST" | "DELETE";
  scope: AdminTokenScope;
  options?(c: Command): Command;
  usage?: string;
  path(o: O & Target): string;
  body?(o: O): string | undefined;
}

function adminCommand<O = object>(group: Command, name: string, command: AdminCommand<O>) {
  const c = authOptions(group.command(name).description(command.summary));
  if (command.usage) c.usage(command.usage);
  const levels: Level[] = ["repo", "release", "mod", "variant"];
  const depth = command.level ? levels.indexOf(command.level) : -1;
  if (depth >= 0) c.requiredOption("--repo <owner/repo>", "GitHub repository of the mod");
  if (depth >= 1) c.requiredOption("--tag <tag>", "release tag");
  if (depth >= 2) c.requiredOption("--mod <id>", "mod ID");
  if (depth >= 3) c.requiredOption("--sha256 <digest>", "archive SHA-256 of the variant");
  command.options?.(c);
  c.action(act<AuthOpts & O & Target>(async ({ opts, out }) => {
    const url = proxyUrl(opts.url ?? proxyContract.public_url, command.path(opts));
    const token = authorization(opts, command.scope);
    return requestProxy(url, command.method, token, command.body?.(opts), out);
  }));
}

const yank = proxy.command("yank").description("yank cached variants");
const attestation = proxy.command("attestation").description("manage cached attestations");
const drop = proxy.command("drop").description("delete cached repositories, releases, mods and variants");

adminCommand<{ reason?: string }>(yank, "add", {
  summary: "yank a cached variant with an optional reason",
  level: "variant", method: "POST", scope: YANKS_WRITE_SCOPE,
  options: (c) => c.addOption(allowEmpty(new Option("--reason <text>", "why the variant is yanked"))),
  path: (o) => `${variantPath(o)}/yank`,
  body: (o) => o.reason !== undefined ? JSON.stringify({ reason: o.reason }) : undefined,
});

adminCommand(yank, "remove", {
  summary: "clear a cached variant's yank",
  level: "variant", method: "DELETE", scope: YANKS_WRITE_SCOPE,
  path: (o) => `${variantPath(o)}/yank`,
});

adminCommand<{ bundle: string }>(attestation, "add", {
  summary: "upload an attestation bundle or bundle array",
  level: "variant", method: "POST", scope: ATTESTATIONS_WRITE_SCOPE,
  options: (c) => c.requiredOption("--bundle <file>", "attestation bundle (JSON)"),
  path: (o) => `${variantPath(o)}/attestations`,
  body: (o) => parseBundle(o.bundle),
});

const LOG_INDEX = /^(0|[1-9]\d{0,15})$/;

adminCommand<{ logIndex?: string }>(attestation, "remove", {
  summary: "remove attestations: a variant's all or one by Rekor log index, or one by log index alone",
  usage: "(--log-index <n> | --repo <owner/repo> --tag <tag> --mod <id> --sha256 <digest> [--log-index <n>]) [options]",
  method: "DELETE", scope: CACHE_DELETE_SCOPE,
  options: (c) => c
    .addOption(new Option("--log-index <n>", "Rekor log index of the attestation").argParser((v) => {
      if (!LOG_INDEX.test(v)) throw new InvalidArgumentError("must be a non-negative integer");
      return v;
    }))
    .option("--repo <owner/repo>", "GitHub repository of the mod")
    .option("--tag <tag>", "release tag")
    .option("--mod <id>", "mod ID")
    .option("--sha256 <digest>", "archive SHA-256 of the variant"),
  path: (o) => {
    if (o.logIndex !== undefined && o.repo === undefined && o.tag === undefined && o.mod === undefined && o.sha256 === undefined) return `/attestations/log/${o.logIndex}`;
    return `${variantPath(o)}/attestations${o.logIndex !== undefined ? `?log-index=${o.logIndex}` : ""}`;
  },
});

adminCommand(drop, "repo", {
  summary: "delete a cached repository and its releases",
  level: "repo", method: "DELETE", scope: CACHE_DELETE_SCOPE,
  path: repoPath,
});

adminCommand(drop, "release", {
  summary: "delete a cached release and its descendants",
  level: "release", method: "DELETE", scope: CACHE_DELETE_SCOPE,
  path: releasePath,
});

adminCommand(drop, "mod", {
  summary: "delete a mod and its variants from a cached release",
  level: "mod", method: "DELETE", scope: CACHE_DELETE_SCOPE,
  path: modPath,
});

adminCommand(drop, "variant", {
  summary: "delete one cached variant",
  level: "variant", method: "DELETE", scope: CACHE_DELETE_SCOPE,
  path: variantPath,
});
