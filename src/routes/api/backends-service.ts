import { mergeRedactedConfig, redactBackendConfig, validateBackendConfig } from "../../lib/backend-config.ts";
import { resolveBackendPaths } from "../../lib/backend-paths.ts";
import { createBackendForRegistry, createBackendRegistry } from "../../lib/dns-backends/index.ts";
import type { BackendHealth, BackendType, CoreDnsBackendConfig, DnsBackend, DnsmasqBackendConfig } from "../../lib/dns-backends/types.ts";
import type { getUserStore } from "../../lib/user-store.ts";

export const backendTypes = ["coredns", "dnsmasq"] as const;
type Store = Pick<ReturnType<typeof getUserStore>, "getBackendConfig" | "saveBackendConfig">;
type Audit = (event: { userId: string; actorId: string; action: string; resource: string; result: string }) => void;
type Result = { status: number; body: Record<string, unknown> };

export function getBackendConfigs(userId: string, store: Pick<Store, "getBackendConfig">) {
  return { backends: backendTypes.map((type) => { const config = store.getBackendConfig(userId, type, true); return { type, config, configured: Boolean(config) }; }) };
}

export function saveBackendConfig(userId: string, type: string, incoming: unknown, store: Store, audit: Audit): Result {
  if (!backendTypes.includes(type as typeof backendTypes[number])) return { status: 400, body: { error: "Invalid backend type." } };
  try {
    const raw = incoming && typeof incoming === "object" && !Array.isArray(incoming) ? incoming as Record<string, unknown> : {};
    const merged = mergeRedactedConfig(store.getBackendConfig(userId, type), raw);
    const config = validateBackendConfig(type, merged);
    store.saveBackendConfig(userId, type, config);
    audit({ userId, actorId: userId, action: "backend.config.update", resource: `backend:${type}`, result: "success" });
    return { status: 200, body: { type, config: redactBackendConfig(config) } };
  } catch (error) {
    audit({ userId, actorId: userId, action: "backend.config.update", resource: `backend:${type}`, result: "failure" });
    return { status: 400, body: { error: error instanceof Error ? error.message : "Invalid backend configuration." } };
  }
}

export async function testBackendConnection(userId: string, type: string, store: Pick<Store, "getBackendConfig">, factory: (type: BackendType, config: Record<string, unknown>) => Promise<Pick<DnsBackend, "testConnection">> = defaultFactory, audit: Audit = () => {}, timeoutMs = 5_000): Promise<Result> {
  const config = backendTypes.includes(type as typeof backendTypes[number]) ? store.getBackendConfig(userId, type) : null;
  if (!config) { audit({ userId, actorId: userId, action: "backend.connection.test", resource: `backend:${type || "invalid"}`, result: "failure" }); return { status: 400, body: { error: "Backend is not configured." } }; }
  try {
    const backend = await factory(type as BackendType, resolveBackendPaths(type as "coredns" | "dnsmasq", userId, validateBackendConfig(type, config)));
    const health = await bounded(backend.testConnection(), timeoutMs);
    audit({ userId, actorId: userId, action: "backend.connection.test", resource: `backend:${type}`, result: health.healthy ? "success" : "failure" });
    return { status: health.healthy ? 200 : 503, body: { health } };
  } catch (error) {
    const health: BackendHealth = { healthy: false, latencyMs: timeoutMs, checkedAt: Date.now(), error: error instanceof Error ? error.message : String(error) };
    audit({ userId, actorId: userId, action: "backend.connection.test", resource: `backend:${type}`, result: "failure" });
    return { status: 503, body: { health } };
  }
}

async function defaultFactory(type: BackendType, raw: Record<string, unknown>): Promise<DnsBackend> {
  const registry = createBackendRegistry(); const id = `${type}-primary`;
  return createBackendForRegistry({ type, id, name: type === "coredns" ? "CoreDNS" : "DNSmasq", enabled: true, priority: 10, ...(type === "coredns" ? { coredns: raw as unknown as CoreDnsBackendConfig } : { dnsmasq: raw as unknown as DnsmasqBackendConfig }) }, registry);
}
function bounded<T>(promise: Promise<T>, timeoutMs: number): Promise<T> { return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`Connection test timed out after ${timeoutMs}ms`)), timeoutMs); promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); }); }); }
