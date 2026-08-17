import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type BackendRoots = { coredns: string; dnsmasq: string };

export function getBackendRoots(): BackendRoots {
  const databasePath = resolve(process.env.ASTROLABE_DATABASE_PATH ?? "data/astrolabe.db");
  const dataDirectory = dirname(databasePath);
  return {
    coredns: configuredRoot("ASTROLABE_COREDNS_ROOT", join(dataDirectory, "coredns")),
    dnsmasq: configuredRoot("ASTROLABE_DNSMASQ_ROOT", join(dataDirectory, "dnsmasq")),
  };
}

export function resolveBackendPaths(type: "coredns" | "dnsmasq", userId: string, logical: Record<string, unknown>, roots: BackendRoots = getBackendRoots()): Record<string, unknown> {
  const root = roots[type];
  if (!isAbsolute(root)) throw new Error(`Administrator ${type} root must be absolute.`);
  mkdirSync(root, { recursive: true });
  const canonicalRoot = realpathSync(root);
  const namespace = join(canonicalRoot, createHash("sha256").update(userId).digest("hex"));
  mkdirSync(namespace, { recursive: true });
  const canonicalNamespace = realpathSync(namespace);
  const keys = type === "coredns" ? ["configDir", "zonesDir"] : ["configDir", "mainConfigPath"];
  const resolved = { ...logical };
  for (const key of keys) resolved[key] = resolveLogicalTarget(canonicalNamespace, String(logical[key]));
  if (type === "dnsmasq") {
    assertOutside(String(resolved.configDir), String(resolved.mainConfigPath));
  }
  return resolved;
}

function configuredRoot(name: string, fallback: string): string {
  const value = process.env[name] ?? fallback;
  if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path.`);
  return resolve(value);
}

function resolveLogicalTarget(namespace: string, logical: string): string {
  if (!logical || isAbsolute(logical)) throw new Error("Invalid backend configuration.");
  const target = resolve(namespace, logical);
  assertBeneath(namespace, target);
  let existing = target;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error("Invalid backend configuration.");
    tail.unshift(existing.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    existing = parent;
  }
  const canonicalTarget = join(realpathSync(existing), ...tail);
  assertBeneath(namespace, canonicalTarget);
  return canonicalTarget;
}

function assertBeneath(parent: string, child: string): void {
  const path = relative(parent, child);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) throw new Error("Invalid backend configuration.");
}

function assertOutside(parent: string, child: string): void {
  const path = relative(parent, child);
  if (!path || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))) {
    throw new Error("Invalid backend configuration.");
  }
}
