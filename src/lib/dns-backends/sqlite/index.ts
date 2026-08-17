import type {
  DnsBackend,
  BackendConfig,
  BackendHealth,
  BackendStatus,
} from "../types";
import type { DnsRecord, DnsRecordInput, Zone } from "~/lib/domain";
import { getControlPlaneStore } from "~/lib/control-plane-store";

export async function createSqliteBackend(): Promise<DnsBackend> {
  const store = getControlPlaneStore();

  const config: BackendConfig = {
    type: "sqlite",
    id: "sqlite-builtin",
    name: "Built-in (SQLite)",
    enabled: true,
    priority: 100,
    sqlite: { databasePath: "data/astrolabe.db" },
  };

  return {
    id: config.id,
    name: config.name,
    type: "sqlite",
    config,

    // Zone management
    async listZones(userId: string): Promise<Zone[]> {
      return store.listZones(userId);
    },

    async getZone(userId: string, zoneId: string): Promise<Zone | null> {
      const zones = store.listZones(userId);
      return zones.find((z) => z.id === zoneId) ?? null;
    },

    async createZone(userId, zone): Promise<Zone> {
      return store.createZone(userId, zone);
    },

    async updateZone(userId, zoneId, zone): Promise<Zone> {
      const updated = store.updateZone(userId, zoneId, zone);
      if (!updated) throw new Error("Zone not found");
      return updated;
    },

    async deleteZone(userId, zoneId): Promise<boolean> {
      return store.deleteZone(userId, zoneId);
    },

    // Record management
    async listRecords(userId: string, zoneId: string): Promise<DnsRecord[]> {
      return store.listRecords(userId, zoneId);
    },

    async getRecord(userId: string, zoneId: string, recordId: string): Promise<DnsRecord | null> {
      const records = store.listRecords(userId, zoneId);
      return records.find((r) => r.id === recordId) ?? null;
    },

    async createRecord(userId: string, zoneId: string, input: DnsRecordInput): Promise<DnsRecord> {
      const record = store.createRecord(userId, zoneId, input);
      if (!record) throw new Error("Zone not found");
      return record;
    },

    async updateRecord(userId: string, _zoneId: string, recordId: string, input: DnsRecordInput): Promise<DnsRecord> {
      const record = store.updateRecord(userId, recordId, input);
      if (!record) throw new Error("DNS record not found");
      return record;
    },

    async deleteRecord(userId: string, _zoneId: string, recordId: string): Promise<boolean> {
      return store.deleteRecord(userId, recordId);
    },

    // Bulk operations
    async importRecords(userId: string, zoneId: string, records: DnsRecordInput[]): Promise<DnsRecord[]> {
      const results: DnsRecord[] = [];
      for (const record of records) {
        const created = store.createRecord(userId, zoneId, record);
        if (created) results.push(created);
      }
      return results;
    },

    async exportRecords(userId: string, zoneId: string): Promise<DnsRecord[]> {
      return store.listRecords(userId, zoneId);
    },

    // Backend-specific
    async testConnection(): Promise<BackendHealth> {
      const start = Date.now();
      try {
        // Test by listing zones
        store.listZones("test");
        return {
          healthy: true,
          latencyMs: Date.now() - start,
          version: "1.0.0",
          checkedAt: Date.now(),
        };
      } catch (error) {
        return {
          healthy: false,
          latencyMs: Date.now() - start,
          error: String(error),
          checkedAt: Date.now(),
        };
      }
    },

    async getBackendStatus(): Promise<BackendStatus> {
      // This would need a userId to get actual counts
      return {
        backendType: "sqlite",
        zonesCount: 0,
        recordsCount: 0,
      };
    },

    async reload(): Promise<void> {
      // SQLite doesn't need reload
    },
  };
}
