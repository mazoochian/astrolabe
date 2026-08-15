import { randomUUID } from "node:crypto";
import type {
  DnsBackend,
  BackendConfig,
  BackendHealth,
  BackendStatus,
  Zone,
  ZoneInput,
  DnsRecord,
  DnsRecordInput,
} from "./types";
import { getControlPlaneStore } from "~/lib/control-plane-store";
import { dnsRecordTypes } from "~/lib/domain";

function toZone(row: { id: string; name: string; status: Zone["status"] }): Zone {
  return { id: row.id, name: row.name, status: row.status };
}

function toRecord(row: {
  id: string;
  zone_id: string;
  type: DnsRecord["type"];
  name: string;
  content: string;
  ttl: string;
  proxied: number;
}): DnsRecord {
  return {
    id: row.id,
    zoneId: row.zone_id,
    type: row.type,
    name: row.name,
    content: row.content,
    ttl: row.ttl,
    proxied: row.proxied === 1,
  };
}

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
    listZones(userId: string): Zone[] {
      return store.listZones(userId);
    },

    getZone(userId: string, zoneId: string): Zone | null {
      const zones = store.listZones(userId);
      return zones.find((z) => z.id === zoneId) ?? null;
    },

    createZone(userId: string, zone: ZoneInput): Zone {
      // SQLite backend doesn't support creating zones directly via control-plane-store
      // This would need to be added to control-plane-store
      throw new Error("Zone creation not supported in SQLite backend yet");
    },

    updateZone(userId: string, zoneId: string, zone: Partial<ZoneInput>): Zone {
      throw new Error("Zone update not supported in SQLite backend yet");
    },

    deleteZone(userId: string, zoneId: string): boolean {
      throw new Error("Zone deletion not supported in SQLite backend yet");
    },

    // Record management
    listRecords(userId: string, zoneId: string): DnsRecord[] {
      return store.listRecords(userId, zoneId);
    },

    getRecord(userId: string, zoneId: string, recordId: string): DnsRecord | null {
      const records = store.listRecords(userId, zoneId);
      return records.find((r) => r.id === recordId) ?? null;
    },

    createRecord(userId: string, zoneId: string, input: DnsRecordInput): DnsRecord {
      const record = store.createRecord(userId, zoneId, input);
      if (!record) throw new Error("Zone not found");
      return record;
    },

    updateRecord(userId: string, zoneId: string, recordId: string, input: DnsRecordInput): DnsRecord {
      const record = store.updateRecord(userId, recordId, input);
      if (!record) throw new Error("DNS record not found");
      return record;
    },

    deleteRecord(userId: string, zoneId: string, recordId: string): boolean {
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