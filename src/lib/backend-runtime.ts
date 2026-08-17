import { createBackendRegistry, createBackendForRegistry } from "./dns-backends/index.ts";
import type { BackendConfig, BackendRegistry, BackendType, DnsBackend } from "./dns-backends/types.ts";
import { getUserStore } from "./user-store.ts";
import { validateBackendConfig } from "./backend-config.ts";
import { resolveBackendPaths, type BackendRoots } from "./backend-paths.ts";

type Store = Pick<ReturnType<typeof getUserStore>, "getBackendConfig">;
type Factory = (type: BackendType, config: Record<string, unknown>) => Promise<DnsBackend>;

export async function createTenantBackendRegistry(userId: string, dependencies: { store?: Store; factory?: Factory; roots?: BackendRoots } = {}): Promise<BackendRegistry> {
  const registry = createBackendRegistry();
  const factory = dependencies.factory ?? (async (type, raw) => createBackendForRegistry(toConfig(type, raw), registry));
  registry.register(await factory("sqlite", {}));
  const store = dependencies.store ?? getUserStore();
  for (const type of ["coredns", "dnsmasq"] as const) {
    const stored = store.getBackendConfig(userId, type);
    const config = stored ? resolveBackendPaths(type, userId, validateBackendConfig(type, stored), dependencies.roots) : null;
    if (config) registry.register(await factory(type, config));
  }
  return registry;
}

function toConfig(type: BackendType, raw: Record<string, unknown>): BackendConfig {
  const id = type === "sqlite" ? "sqlite-builtin" : `${type}-primary`;
  const label = type === "coredns" ? "CoreDNS" : type === "dnsmasq" ? "DNSmasq" : "Built-in (SQLite)";
  return { type, id, name: label, enabled: true, priority: type === "sqlite" ? 100 : 10, ...(type === "coredns" ? { coredns: raw as unknown as BackendConfig["coredns"] } : type === "dnsmasq" ? { dnsmasq: raw as unknown as BackendConfig["dnsmasq"] } : {}) };
}
