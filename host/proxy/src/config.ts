import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { device } from "../../core/src/contract.ts";
import { isDiscordWebhookUrl } from "./notify.ts";
import { canonicalIp } from "./rate-limit.ts";

export interface ProxyConfig {
  refreshSeconds: number;
  maxArchiveBytes: number;
  adminPublicKey?: string;
  requestsPerMinute: number;
  trustedProxies: string[];
  discordWebhookUrl?: string;
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function noUnknown(value: Record<string, unknown>, keys: string[], where: string) {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`unknown ${where} key ${key}`);
}

export function defaultDir(env: Record<string, string | undefined>): string {
  const xdg = env.XDG_CACHE_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), ".cache");
  return join(base, "tinkerglass", "mods");
}

export function readConfigFile(file: string): unknown {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { throw new Error(`cannot read proxy config ${file}`); }
  try { return JSON.parse(text); } catch { throw new Error(`proxy config ${file} is not valid JSON`); }
}

function readAdminKeyFile(file: string): string {
  try { return readFileSync(file, "utf8"); }
  catch { throw new Error(`cannot read TG_PROXY_ADMIN_PUBLIC_KEY_FILE ${file}`); }
}

export function parseConfig(value: unknown, env: Record<string, string | undefined> = {}): ProxyConfig {
  if (value === undefined) value = {};
  if (!object(value)) throw new Error("proxy config must be a JSON object");
  noUnknown(value, ["refreshSeconds", "maxArchiveBytes", "adminPublicKey", "requestsPerMinute", "trustedProxies", "discordWebhookUrl"], "config");
  if (env.TG_PROXY_UPLOAD_TOKEN !== undefined)
    throw new Error("TG_PROXY_UPLOAD_TOKEN is no longer supported; configure TG_PROXY_ADMIN_PUBLIC_KEY");
  const refreshSeconds = value.refreshSeconds === undefined ? 3600 : value.refreshSeconds;
  if (typeof refreshSeconds !== "number" || !Number.isSafeInteger(refreshSeconds) || refreshSeconds < 0 || refreshSeconds > 2147483)
    throw new Error("config refreshSeconds must be an integer from 0 to 2147483");
  const maxArchiveBytes = value.maxArchiveBytes === undefined ? device.limits.ram_bytes : value.maxArchiveBytes;
  if (typeof maxArchiveBytes !== "number" || !Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes <= 0 ||
      maxArchiveBytes > device.limits.ram_bytes)
    throw new Error(`config maxArchiveBytes must be 1..${device.limits.ram_bytes}`);
  if (env.TG_PROXY_ADMIN_PUBLIC_KEY !== undefined && env.TG_PROXY_ADMIN_PUBLIC_KEY_FILE !== undefined)
    throw new Error("set only one of TG_PROXY_ADMIN_PUBLIC_KEY and TG_PROXY_ADMIN_PUBLIC_KEY_FILE");
  const envAdminPublicKey = env.TG_PROXY_ADMIN_PUBLIC_KEY_FILE !== undefined
    ? readAdminKeyFile(env.TG_PROXY_ADMIN_PUBLIC_KEY_FILE)
    : env.TG_PROXY_ADMIN_PUBLIC_KEY;
  const adminPublicKey = value.adminPublicKey !== undefined ? value.adminPublicKey : envAdminPublicKey;
  if (adminPublicKey !== undefined && (typeof adminPublicKey !== "string" || !adminPublicKey.trim()))
    throw new Error("config adminPublicKey must be a nonempty Ed25519 public key PEM");
  const requestsPerMinute = value.requestsPerMinute === undefined ? 5 : value.requestsPerMinute;
  if (typeof requestsPerMinute !== "number" || !Number.isSafeInteger(requestsPerMinute) || requestsPerMinute < 1)
    throw new Error("config requestsPerMinute must be a positive integer");
  const proxies = value.trustedProxies === undefined ? [] : value.trustedProxies;
  if (!Array.isArray(proxies)) throw new Error("config trustedProxies must be an array of IP addresses");
  const trustedProxies = proxies.map((address: unknown) => {
    const ip = typeof address === "string" ? canonicalIp(address) : undefined;
    if (!ip) throw new Error("config trustedProxies must contain only IP addresses");
    return ip;
  });
  const discordWebhookUrl = value.discordWebhookUrl !== undefined ? value.discordWebhookUrl : env.TG_PROXY_DISCORD_WEBHOOK_URL;
  if (discordWebhookUrl !== undefined && (typeof discordWebhookUrl !== "string" || !isDiscordWebhookUrl(discordWebhookUrl)))
    throw new Error("discordWebhookUrl must be a https://discord.com/api/webhooks/<id>/<token> URL");
  return {
    refreshSeconds, maxArchiveBytes, requestsPerMinute, trustedProxies,
    ...(adminPublicKey !== undefined ? { adminPublicKey } : {}),
    ...(discordWebhookUrl !== undefined ? { discordWebhookUrl } : {}),
  };
}
