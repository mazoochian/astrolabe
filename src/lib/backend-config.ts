import { isIP } from "node:net";
import { isAbsolute, normalize, relative, sep } from "node:path";

const REDACTED = "[redacted]";
const secretKeys = new Set(["apiPassword"]);

function fail(): never { throw new Error("Invalid backend configuration."); }
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) fail(); return value as Record<string, unknown>; }
function strict(value: Record<string, unknown>, keys: string[]) { if (Object.keys(value).some((key) => !keys.includes(key))) fail(); }
function text(value: unknown, max = 2048): string { if (typeof value !== "string" || !value || value.length > max || /[\0\r\n]/.test(value)) fail(); return value; }
function optionalText(value: unknown, max = 2048): string | undefined { return value === undefined || value === "" ? undefined : text(value, max); }
function path(value: unknown): string {
  const result = text(value, 1024);
  if (isAbsolute(result) || normalize(result) !== result || result === "." || result.split(/[\\/]/).includes("..") || result.includes(sep === "/" ? "\\" : "/")) fail();
  return result;
}
function beneathOrEqual(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}
function localUrl(value: unknown): string {
  const result = text(value, 2048); let url: URL;
  try { url = new URL(result); } catch { fail(); }
  if (!["http:", "https:"].includes(url.protocol)) fail();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const ip = isIP(host);
  const safe = host === "localhost" || host.endsWith(".localhost") ||
    (ip === 4 && (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host))) ||
    (ip === 6 && (host === "::1" || /^f[cd]/i.test(host)));
  if (!safe || url.username || url.password) fail();
  return result;
}

export function validateBackendConfig(type: string, input: unknown): Record<string, unknown> {
  const value = object(input);
  if (type === "coredns") {
    const keys = ["configDir", "zonesDir", "reloadUrl", "nameservers", "soaAdmin", "defaultTtl", "soaRefresh", "soaRetry", "soaExpire", "soaMinimum"];
    strict(value, keys);
    if (!Array.isArray(value.nameservers) || value.nameservers.length < 1 || value.nameservers.length > 8) fail();
    const numbers = ["defaultTtl", "soaRefresh", "soaRetry", "soaExpire", "soaMinimum"];
    for (const key of numbers) if (value[key] !== undefined && (!Number.isInteger(value[key]) || Number(value[key]) < 1 || Number(value[key]) > 2_147_483_647)) fail();
    return { ...value, configDir: path(value.configDir), zonesDir: path(value.zonesDir), reloadUrl: localUrl(value.reloadUrl), nameservers: value.nameservers.map((item) => text(item, 253)), soaAdmin: text(value.soaAdmin, 253) };
  }
  if (type === "dnsmasq") {
    strict(value, ["configDir", "mainConfigPath", "apiUrl", "apiUser", "apiPassword"]);
    const configDir = path(value.configDir);
    const mainConfigPath = path(value.mainConfigPath);
    if (beneathOrEqual(configDir, mainConfigPath)) fail();
    return { ...value, configDir, mainConfigPath, apiUrl: value.apiUrl === undefined || value.apiUrl === "" ? undefined : localUrl(value.apiUrl), apiUser: optionalText(value.apiUser, 256), apiPassword: optionalText(value.apiPassword, 4096) };
  }
  fail();
}

export function redactBackendConfig(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [key, secretKeys.has(key) && value ? REDACTED : value]));
}

export function mergeRedactedConfig(stored: Record<string, unknown> | null, incoming: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...incoming };
  for (const key of secretKeys) if ((merged[key] === "" || merged[key] === REDACTED) && stored?.[key]) merged[key] = stored[key];
  return merged;
}

export function isSecretConfigKey(key: string): boolean { return secretKeys.has(key); }
