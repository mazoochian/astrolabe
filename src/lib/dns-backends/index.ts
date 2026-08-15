import type {
  DnsBackend,
  BackendConfig,
  BackendRegistry,
  BackendType,
} from "./types";

type BackendFactory = (config: BackendConfig) => Promise<DnsBackend>;

const backendFactories: Record<BackendType, BackendFactory> = {
  sqlite: async () => {
    const { createSqliteBackend } = await import("./sqlite");
    return createSqliteBackend();
  },
  coredns: async (config) => {
    const { createCoreDnsBackend } = await import("./coredns");
    return createCoreDnsBackend(config);
  },
  dnsmasq: async (config) => {
    const { createDnsmasqBackend } = await import("./dnsmasq");
    return createDnsmasqBackend(config);
  },
};

class BackendRegistryImpl implements BackendRegistry {
  private backends = new Map<string, DnsBackend>();
  private activeBackendId: string | null = null;

  register(backend: DnsBackend): void {
    this.backends.set(backend.id, backend);
  }

  unregister(backendId: string): void {
    this.backends.delete(backendId);
    if (this.activeBackendId === backendId) {
      this.activeBackendId = null;
    }
  }

  get(backendId: string): DnsBackend | undefined {
    return this.backends.get(backendId);
  }

  getAll(): DnsBackend[] {
    return Array.from(this.backends.values());
  }

  getActive(): DnsBackend | undefined {
    if (!this.activeBackendId) return undefined;
    return this.backends.get(this.activeBackendId);
  }

  setActive(backendId: string): boolean {
    if (!this.backends.has(backendId)) return false;
    this.activeBackendId = backendId;
    return true;
  }
}

export const backendRegistry = new BackendRegistryImpl();

export async function createBackend(config: BackendConfig): Promise<DnsBackend> {
  const factory = backendFactories[config.type];
  if (!factory) {
    throw new Error(`Unknown backend type: ${config.type}`);
  }
  const backend = await factory(config);
  backendRegistry.register(backend);
  return backend;
}

export function getAvailableBackendTypes(): BackendType[] {
  return Object.keys(backendFactories) as BackendType[];
}

export function getBackendFactory(type: BackendType): BackendFactory | undefined {
  return backendFactories[type];
}export * from './sync';
