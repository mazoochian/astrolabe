import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import type { Zone, DnsRecord, DnsRecordInput } from "../../domain.ts";
import type { CoreDnsBackendConfig, BackendHealth, BackendStatus, ZoneInput, DnsBackend } from "../types.ts";
import { generateZoneFile, parseZoneFile, type ZoneFileOptions } from "./zone-file.ts";
import { CoreDnsClient, createCoreDnsClient } from "./client.ts";
import { validateZoneName } from "../../dns-security.ts";
import { assertCoreDnsFilesystemPath, generateCoreDnsServerSnippet } from "./server-config.ts";

export interface CoreDnsBackendDeps {
  config: CoreDnsBackendConfig;
  client?: CoreDnsClient;
}

function getZoneFilePath(zonesDir: string, zoneName: string): string {
  const safeName = zoneName.endsWith(".") ? zoneName.slice(0, -1) : zoneName;
  return join(zonesDir, `${safeName}.db`);
}

function getServerConfigPath(configDir: string, zoneName: string): string {
  const safeName = zoneName.endsWith(".") ? zoneName.slice(0, -1) : zoneName;
  return join(configDir, `${safeName}.server`);
}

function getZoneIdFromFile(fileName: string): string {
  // Extract zone name from filename (e.g., "example.com.db" -> "example.com")
  return fileName.replace(/\.db$/, "");
}

function getRecordId(zoneName: string, record: { name: string; type: string; content: string; comment?: string }): string {
  const persistedId = record.comment?.startsWith("astrolabe-id:")
    ? record.comment.slice("astrolabe-id:".length)
    : undefined;
  if (persistedId) return persistedId;

  const identity = JSON.stringify([zoneName.toLowerCase(), record.name.toLowerCase(), record.type, record.content]);
  return `coredns-${zoneName}-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
}

export function createCoreDnsBackend(config: CoreDnsBackendConfig): DnsBackend {
  const client = createCoreDnsClient({ reloadUrl: config.reloadUrl });
  const zonesDir = config.zonesDir;
  const configDir = config.configDir;

  assertCoreDnsFilesystemPath(zonesDir);
  assertCoreDnsFilesystemPath(configDir);

  // Ensure directories exist
  mkdirSync(zonesDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const zoneFileOptions: ZoneFileOptions = {
    defaultTtl: config.defaultTtl,
    nameservers: config.nameservers,
    soaAdmin: config.soaAdmin,
    soaRefresh: config.soaRefresh,
    soaRetry: config.soaRetry,
    soaExpire: config.soaExpire,
    soaMinimum: config.soaMinimum,
  };

  // In-memory zone index (in production, this could be persisted)
  const zoneIndex = new Map<string, { id: string; name: string; status: Zone["status"] }>();

  function scanZones(): void {
    zoneIndex.clear();
    if (!existsSync(zonesDir)) return;

    const files = readdirSync(zonesDir).filter((f) => f.endsWith(".db"));
    for (const file of files) {
      const zoneName = getZoneIdFromFile(file);
      zoneIndex.set(zoneName, {
        id: `coredns-${zoneName}`,
        name: zoneName,
        status: "Active",
      });
    }
  }

  // Initial scan
  scanZones();

  async function writeZoneFile(zone: Zone, records: DnsRecord[]): Promise<void> {
    const filePath = getZoneFilePath(zonesDir, zone.name);
    const content = generateZoneFile(zone, records, zoneFileOptions);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, "utf-8");
  }

  async function writeServerConfig(zoneName: string): Promise<void> {
    const filePath = getServerConfigPath(configDir, zoneName);
    const content = generateCoreDnsServerSnippet(zoneName, getZoneFilePath(zonesDir, zoneName));
    writeFileSync(filePath, content, "utf-8");
  }

  async function readZoneFile(zoneName: string): Promise<DnsRecord[]> {
    const filePath = getZoneFilePath(zonesDir, zoneName);
    if (!existsSync(filePath)) return [];

    const content = readFileSync(filePath, "utf-8");
    const parsed = parseZoneFile(content, zoneName);
    return parsed.records.flatMap((r): DnsRecord[] => {
      if (!(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"] as string[]).includes(r.type)) return [];
      return [{ id: getRecordId(zoneName, r), zoneId: `coredns-${zoneName}`,
        type: r.type as DnsRecord["type"], name: r.name, content: r.content,
        ttl: r.ttl ? String(r.ttl) : "Auto", proxied: false }];
    });
  }

  async function deleteZoneFile(zoneName: string): Promise<void> {
    const filePath = getZoneFilePath(zonesDir, zoneName);
    if (existsSync(filePath)) {
      rmSync(filePath);
    }
  }

  async function deleteServerConfig(zoneName: string): Promise<void> {
    const filePath = getServerConfigPath(configDir, zoneName);
    if (existsSync(filePath)) {
      rmSync(filePath);
    }
  }

  return {
    id: "coredns-primary",
    name: "CoreDNS",
    type: "coredns" as const,
    config: {
      type: "coredns",
      id: "coredns-primary",
      name: "CoreDNS",
      enabled: true,
      priority: 10,
      coredns: config,
    },

    // Zone management
    async listZones(): Promise<Zone[]> {
      scanZones();
      return Array.from(zoneIndex.values());
    },

    async getZone(userId: string, zoneId: string): Promise<Zone | null> {
      scanZones();
      // zoneId could be the internal ID or the zone name
      for (const [name, zone] of zoneIndex) {
        if (zone.id === zoneId || name === zoneId) return zone;
      }
      return null;
    },

    async createZone(userId: string, zoneInput: ZoneInput): Promise<Zone> {
      const zoneName = zoneInput.name.endsWith(".") ? zoneInput.name.slice(0, -1) : zoneInput.name;
      if (!validateZoneName(zoneName)) throw new Error("Invalid zone name");

      // Check if zone already exists
      if (zoneIndex.has(zoneName)) {
        throw new Error(`Zone ${zoneName} already exists`);
      }

      // Create empty zone file with just SOA and NS records
      const zone: Zone = {
        id: `coredns-${zoneName}`,
        name: zoneName,
        status: zoneInput.status ?? "Active",
      };

      await writeZoneFile(zone, []);
      await writeServerConfig(zone.name);
      zoneIndex.set(zoneName, zone);

      // Trigger CoreDNS reload
      await client.reload();

      return zone;
    },

    async updateZone(userId: string, zoneId: string, zoneInput: Partial<ZoneInput>): Promise<Zone> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) throw new Error("Zone not found");

      if (zoneInput.name && zoneInput.name !== zone.name) {
        // Rename zone - create new, delete old
        const newZoneName = zoneInput.name.endsWith(".") ? zoneInput.name.slice(0, -1) : zoneInput.name;
        if (!validateZoneName(newZoneName)) throw new Error("Invalid zone name");
        const newZone: Zone = {
          ...zone,
          id: `coredns-${newZoneName}`,
          name: newZoneName,
        };

        const records = await readZoneFile(zone.name);
        await writeZoneFile(newZone, records);
        await writeServerConfig(newZone.name);
        await deleteZoneFile(zone.name);
        await deleteServerConfig(zone.name);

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

      await deleteZoneFile(zone.name);
      await deleteServerConfig(zone.name);
      zoneIndex.delete(zone.name);
      await client.reload();

      return true;
    },

    // Record management
    async listRecords(userId: string, zoneId: string): Promise<DnsRecord[]> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) return [];

      return readZoneFile(zone.name);
    },

    async getRecord(userId: string, zoneId: string, recordId: string): Promise<DnsRecord | null> {
      const records = await this.listRecords(userId, zoneId);
      return records.find((r) => r.id === recordId) ?? null;
    },

    async createRecord(userId: string, zoneId: string, input: DnsRecordInput): Promise<DnsRecord> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) throw new Error("Zone not found");

      const records = await readZoneFile(zone.name);

      // Check for duplicate
      const duplicate = records.find(
        (r) => r.name === input.name && r.type === input.type && r.content === input.content
      );
      if (duplicate) {
        throw new Error("Record already exists");
      }

      const newRecord: DnsRecord = {
        id: `coredns-${zone.name}-${Date.now()}`,
        zoneId: zone.id,
        ...input,
      };

      records.push(newRecord);
      await writeZoneFile(zone, records);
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

      const records = await readZoneFile(zone.name);
      const index = records.findIndex((r) => r.id === recordId);
      if (index === -1) throw new Error("Record not found");

      const updatedRecord: DnsRecord = {
        ...records[index],
        ...input,
      };

      records[index] = updatedRecord;
      await writeZoneFile(zone, records);
      await client.reload();

      return updatedRecord;
    },

    async deleteRecord(userId: string, zoneId: string, recordId: string): Promise<boolean> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) return false;

      const records = await readZoneFile(zone.name);
      const filtered = records.filter((r) => r.id !== recordId);

      if (filtered.length === records.length) return false;

      await writeZoneFile(zone, filtered);
      await client.reload();

      return true;
    },

    // Bulk operations
    async importRecords(userId: string, zoneId: string, records: DnsRecordInput[]): Promise<DnsRecord[]> {
      const zone = await this.getZone(userId, zoneId);
      if (!zone) throw new Error("Zone not found");

      const existingRecords = await readZoneFile(zone.name);
      const newRecords: DnsRecord[] = [];

      for (const input of records) {
        // Check for duplicates
        const duplicate = existingRecords.find(
          (r) => r.name === input.name && r.type === input.type && r.content === input.content
        );
        if (duplicate) continue;

        const newRecord: DnsRecord = {
          id: `coredns-${zone.name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          zoneId: zone.id,
          ...input,
        };
        existingRecords.push(newRecord);
        newRecords.push(newRecord);
      }

      if (newRecords.length > 0) {
        await writeZoneFile(zone, existingRecords);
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
        const records = await readZoneFile(zone.name);
        totalRecords += records.length;
      }

      const health = await client.healthCheck();

      return {
        backendType: "coredns",
        zonesCount: zoneIndex.size,
        recordsCount: totalRecords,
        uptime: health.uptime,
        lastReload: Date.now(),
      };
    },

    async reload(): Promise<void> {
      await client.reload();
    },
  };
}
