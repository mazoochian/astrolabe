import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import type { Zone, DnsRecord, DnsRecordInput } from "../../domain.ts";
import type { DnsmasqBackendConfig, BackendHealth, BackendStatus, ZoneInput, DnsBackend } from "../types.ts";
import {
  generateDnsmasqZoneConfig,
  generateDnsmasqMainConfig,
  parseDnsmasqConfig,
  recordsFromDnsmasqParsed,
} from "./config.ts";
import { createDnsmasqClient } from "./client.ts";
import { validateZoneName } from "../../dns-security.ts";

export function createDnsmasqBackend(config: DnsmasqBackendConfig): DnsBackend {
  const client = createDnsmasqClient({
    apiUrl: config.apiUrl,
    apiUser: config.apiUser,
    apiPassword: config.apiPassword,
    reloadCommand: config.reloadCommand,
  });

  const configDir = config.configDir;
  const mainConfigPath = config.mainConfigPath;

  // Ensure directories exist
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dirname(mainConfigPath), { recursive: true });

  // In-memory zone index
  const zoneIndex = new Map<string, { id: string; name: string; status: Zone["status"] }>();

  function scanZones(): void {
    zoneIndex.clear();
    if (!existsSync(configDir)) return;

    const files = readdirSync(configDir).filter((f) => f.endsWith(".conf"));
    for (const file of files) {
      const zoneName = file.replace(/\.conf$/, "");
      zoneIndex.set(zoneName, {
        id: `dnsmasq-${zoneName}`,
        name: zoneName,
        status: "Active",
      });
    }
  }

  // Initial scan
  scanZones();

  function getZoneConfigPath(zoneName: string): string {
    return join(configDir, `${zoneName}.conf`);
  }

  async function writeZoneConfig(zone: Zone, records: DnsRecord[]): Promise<void> {
    const filePath = getZoneConfigPath(zone.name);
    const content = generateDnsmasqZoneConfig(zone, records);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, "utf-8");
  }

  async function readZoneConfig(zoneName: string): Promise<DnsRecord[]> {
    const filePath = getZoneConfigPath(zoneName);
    if (!existsSync(filePath)) return [];

    const content = readFileSync(filePath, "utf-8");
    const parsed = parseDnsmasqConfig(content);
    return recordsFromDnsmasqParsed(parsed, zoneName, `dnsmasq-${zoneName}`);
  }

  async function deleteZoneConfig(zoneName: string): Promise<void> {
    const filePath = getZoneConfigPath(zoneName);
    if (existsSync(filePath)) {
      rmSync(filePath);
    }
  }

  async function writeMainConfig(): Promise<void> {
    const content = generateDnsmasqMainConfig(configDir);
    writeFileSync(mainConfigPath, content, "utf-8");
  }

  return {
    id: "dnsmasq-primary",
    name: "DNSmasq",
    type: "dnsmasq" as const,
    config: {
      type: "dnsmasq",
      id: "dnsmasq-primary",
      name: "DNSmasq",
      enabled: true,
      priority: 20,
      dnsmasq: config,
    },

    // Zone management
    async listZones(): Promise<Zone[]> {
      scanZones();
      return Array.from(zoneIndex.values());
    },

    async getZone(userId: string, zoneId: string): Promise<Zone | null> {
      scanZones();
      for (const [name, zone] of zoneIndex) {
        if (zone.id === zoneId || name === zoneId) return zone;
      }
      return null;
    },

    async createZone(userId: string, zoneInput: ZoneInput): Promise<Zone> {
      const zoneName = zoneInput.name.endsWith(".") ? zoneInput.name.slice(0, -1) : zoneInput.name;
      if (!validateZoneName(zoneName)) throw new Error("Invalid zone name");

      if (zoneIndex.has(zoneName)) {
        throw new Error(`Zone ${zoneName} already exists`);
      }

      const zone: Zone = {
        id: `dnsmasq-${zoneName}`,
        name: zoneName,
        status: zoneInput.status ?? "Active",
      };

      await writeZoneConfig(zone, []);
      await writeMainConfig();
      zoneIndex.set(zoneName, zone);

      await client.reload();

      return zone;
    },

    async updateZone(userId: string, zoneId: string, zoneInput: Partial<ZoneInput>): Promise<Zone> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) throw new Error("Zone not found");

      if (zoneInput.name && zoneInput.name !== zone.name) {
        const newZoneName = zoneInput.name.endsWith(".") ? zoneInput.name.slice(0, -1) : zoneInput.name;
        if (!validateZoneName(newZoneName)) throw new Error("Invalid zone name");
        const newZone: Zone = {
          ...zone,
          id: `dnsmasq-${newZoneName}`,
          name: newZoneName,
        };

        const records = await readZoneConfig(zone.name);
        await writeZoneConfig(newZone, records);
        await deleteZoneConfig(zone.name);
        await writeMainConfig();

        zoneIndex.delete(zone.name);
        zoneIndex.set(newZoneName, newZone);
        await client.reload();

        return newZone;
      }

      if (zoneInput.status) {
        zone.status = zoneInput.status;
      }

      return zone;
    },

    async deleteZone(userId: string, zoneId: string): Promise<boolean> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) return false;

      await deleteZoneConfig(zone.name);
      await writeMainConfig();
      zoneIndex.delete(zone.name);
      await client.reload();

      return true;
    },

    // Record management
    async listRecords(userId: string, zoneId: string): Promise<DnsRecord[]> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) return [];

      return readZoneConfig(zone.name);
    },

    async getRecord(userId: string, zoneId: string, recordId: string): Promise<DnsRecord | null> {
      const records = await this.listRecords(userId, zoneId);
      return records.find((r) => r.id === recordId) ?? null;
    },

    async createRecord(userId: string, zoneId: string, input: DnsRecordInput): Promise<DnsRecord> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) throw new Error("Zone not found");

      const records = await readZoneConfig(zone.name);

      // Check for duplicate
      const duplicate = records.find(
        (r) => r.name === input.name && r.type === input.type && r.content === input.content
      );
      if (duplicate) {
        throw new Error("Record already exists");
      }

      const newRecord: DnsRecord = {
        id: `dnsmasq-${zone.name}-${Date.now()}`,
        zoneId: zone.id,
        ...input,
      };

      records.push(newRecord);
      await writeZoneConfig(zone, records);
      await client.reload();

      return newRecord;
    },

    async updateRecord(
      userId: string,
      zoneId: string,
      recordId: string,
      input: DnsRecordInput
    ): Promise<DnsRecord> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) throw new Error("Zone not found");

      const records = await readZoneConfig(zone.name);
      const index = records.findIndex((r) => r.id === recordId);
      if (index === -1) throw new Error("Record not found");

      const updatedRecord: DnsRecord = {
        ...records[index],
        ...input,
      };

      records[index] = updatedRecord;
      await writeZoneConfig(zone, records);
      await client.reload();

      return updatedRecord;
    },

    async deleteRecord(userId: string, zoneId: string, recordId: string): Promise<boolean> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) return false;

      const records = await readZoneConfig(zone.name);
      const filtered = records.filter((r) => r.id !== recordId);

      if (filtered.length === records.length) return false;

      await writeZoneConfig(zone, filtered);
      await client.reload();

      return true;
    },

    // Bulk operations
    async importRecords(userId: string, zoneId: string, records: DnsRecordInput[]): Promise<DnsRecord[]> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) throw new Error("Zone not found");

      const existingRecords = await readZoneConfig(zone.name);
      const newRecords: DnsRecord[] = [];

      for (const input of records) {
        const duplicate = existingRecords.find(
          (r) => r.name === input.name && r.type === input.type && r.content === input.content
        );
        if (duplicate) continue;

        const newRecord: DnsRecord = {
          id: `dnsmasq-${zone.name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          zoneId: zone.id,
          ...input,
        };
        existingRecords.push(newRecord);
        newRecords.push(newRecord);
      }

      if (newRecords.length > 0) {
        await writeZoneConfig(zone, existingRecords);
        await client.reload();
      }

      return newRecords;
    },

    async exportRecords(userId: string, zoneId: string): Promise<DnsRecord[]> {
      return this.listRecords(userId, zoneId);
    },

    // Backend-specific
    async testConnection(): Promise<BackendHealth> {
      const start = Date.now();
      try {
        const result = await client.testConnection();
        return {
          healthy: result.reachable,
          latencyMs: result.latencyMs,
          error: result.error,
          checkedAt: Date.now(),
        };
      } catch (error) {
        return {
          healthy: false,
          latencyMs: Date.now() - start,
          error: error instanceof Error ? error.message : String(error),
          checkedAt: Date.now(),
        };
      }
    },

    async getBackendStatus(): Promise<BackendStatus> {
      scanZones();
      let totalRecords = 0;

      for (const zone of zoneIndex.values()) {
        const records = await readZoneConfig(zone.name);
        totalRecords += records.length;
      }

      const health = await client.healthCheck();

      return {
        backendType: "dnsmasq",
        zonesCount: zoneIndex.size,
        recordsCount: totalRecords,
        uptime: health.method === "api" ? "running" : undefined,
        lastReload: Date.now(),
      };
    },

    async reload(): Promise<void> {
      await client.reload();
    },
  };
}
