import type { Zone, DnsRecord, DnsRecordInput } from "~/lib/domain";

export type BackendType = "sqlite" | "coredns" | "dnsmasq";

export interface BackendHealth {
  healthy: boolean;
  latencyMs: number;
  version?: string;
  error?: string;
  checkedAt: number;
}

export interface BackendStatus {
  backendType: string;
  zonesCount: number;
  recordsCount: number;
  uptime?: string;
  configHash?: string;
  lastReload?: number;
}

export interface ZoneInput {
  name: string;
  status?: Zone["status"];
}

export interface BackendConfig {
  type: BackendType;
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  sqlite?: SqliteBackendConfig;
  coredns?: CoreDnsBackendConfig;
  dnsmasq?: DnsmasqBackendConfig;
}

export interface SqliteBackendConfig {
  databasePath: string;
}

export interface CoreDnsBackendConfig {
  configDir: string;
  zonesDir: string;
  reloadUrl: string;
  nameservers: string[];
  soaAdmin: string;
  defaultTtl: number;
  soaRefresh?: number;
  soaRetry?: number;
  soaExpire?: number;
  soaMinimum?: number;
}

export interface DnsmasqBackendConfig {
  configDir: string;
  mainConfigPath: string;
  apiUrl?: string;
  apiUser?: string;
  apiPassword?: string;
  reloadCommand?: string;
}

export interface DnsBackend {
  readonly id: string;
  readonly name: string;
  readonly type: BackendType;
  readonly config: BackendConfig;

  // Zone management
  listZones(userId: string): Promise<Zone[]>;
  getZone(userId: string, zoneId: string): Promise<Zone | null>;
  createZone(userId: string, zone: ZoneInput): Promise<Zone>;
  updateZone(userId: string, zoneId: string, zone: Partial<ZoneInput>): Promise<Zone>;
  deleteZone(userId: string, zoneId: string): Promise<boolean>;

  // Record management
  listRecords(userId: string, zoneId: string): Promise<DnsRecord[]>;
  getRecord(userId: string, zoneId: string, recordId: string): Promise<DnsRecord | null>;
  createRecord(userId: string, zoneId: string, record: DnsRecordInput): Promise<DnsRecord>;
  updateRecord(userId: string, zoneId: string, recordId: string, record: DnsRecordInput): Promise<DnsRecord>;
  deleteRecord(userId: string, zoneId: string, recordId: string): Promise<boolean>;

  // Bulk operations
  importRecords(userId: string, zoneId: string, records: DnsRecordInput[]): Promise<DnsRecord[]>;
  exportRecords(userId: string, zoneId: string): Promise<DnsRecord[]>;

  // Backend-specific
  testConnection(): Promise<BackendHealth>;
  getBackendStatus(): Promise<BackendStatus>;
  reload(): Promise<void>;
}

export interface SyncResult {
  zonesSynced: number;
  recordsSynced: number;
  errors: string[];
}

export interface BackendRegistry {
  register(backend: DnsBackend): void;
  unregister(backendId: string): void;
  get(backendId: string): DnsBackend | undefined;
  getAll(): DnsBackend[];
  getActive(): DnsBackend | undefined;
  setActive(backendId: string): boolean;
}