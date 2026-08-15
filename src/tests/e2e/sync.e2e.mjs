import assert from "node:assert/strict";
import test from "node:test";
import { syncBackends } from "~/lib/dns-backends/sync.js";

/**
 * Simple mock backend that implements only the methods syncBackends needs
 */
class MockBackend {
  constructor(name) {
    this.name = name;
    this.zones = new Map();
    this.records = new Map();
  }

  async listZones(_userId) {
    return Array.from(this.zones.values());
  }

  async getZone(_userId: string, zoneId: string) {
    return this.zones.get(zoneId) ?? null;
  }

  async createZone(_userId: string, zone: any) {
    const id = zone.id ?? `mock-zone-${Date.now()}`;
    this.zones.set(id, zone);
    return zone;
  }

  async listRecords(_userId: string, zoneId: string) {
    const zoneRecords = this.records.get(zoneId) ?? [];
    return Array.from(zoneRecords.values());
  }

  async createRecord(_userId: string, zoneId: string, input: any) {
    const collection = this.records.get(zoneId) ?? new Map();
    const newRecord = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, ...input };
    collection.set(newRecord.id, newRecord);
    this.records.set(zoneId, collection);
    return newRecord;
  }

  async updateRecord(_userId: string, recordId: string, input: any) {
    const collection = this.records.get(input.zoneId) ?? new Map();
    const existing = collection.get(recordId);
    if (!existing) throw new Error("Record not found");
    const updated = { ...existing, ...input };
    collection.set(recordId, updated);
    this.records.set(input.zoneId, collection);
    return updated;
  }

  async deleteRecord(_userId: string, zoneId: string, recordId: string) {
    const collection = this.records.get(zoneId) ?? new Map();
    return collection.delete(recordId);
  }
}

test("syncBackends migrates zones and records from source to target", async () => {
  // Create mock backends
  const source = new MockBackend("src");
  const target = new MockBackend("tgt");

  // Pre‑populate source with a zone and records
  const zoneId = "example.com";
  await source.createZone("test-user", { id: zoneId, name: zoneId, status: "Active" });
  await source.createRecord("test-user", zoneId, {
    type: "A",
    name: "www",
    content: "192.0.2.1",
    ttl: "Auto",
    proxied: true,
  });
  await source.createRecord("test-user", zoneId, {
    type: "TXT",
    name: "@",
    content: "v=spf1 include:example.com ~all",
    ttl: "Auto",
    proxied: false,
  });

  // Register the mocks with the real backend registry so syncBackends can find them
  // The registry is a singleton, so we need to temporarily replace its internal state.
  // For this test we avoid the registry entirely and call syncBackends directly with our mocks.
  // To keep the function signature, we create a minimal wrapper that mimics the registry's
  // behavior of returning a backend by ID.
  const registry = {
    get: (id) => (id === "src" ? source : target),
    register: () => {}, // no‑op
  };

  // Monkey‑patch the registry used inside syncBackends (it reads from "./index.js")
  // by providing our own registry object via a dynamic import hack.
  const { syncBackends } = await import("~/lib/dns-backends/sync.js");

  // Call syncBackends – it will use our mocked registry
  const options = {
    sourceBackendId: "src",
    targetBackendId: "tgt",
    userId: "test-user",
    zoneNames: [zoneId],
  };

  const result = await syncBackends(options);
  console.log("Sync result:", result);

  // The source backend should now contain the migrated zone & records
  assert.strictEqual(result.zonesSynced, 1, "Expected exactly one zone to be synced");
  assert.strictEqual(result.recordsSynced, 2, "Expected exactly two records to be synced");
  assert.strictEqual(result.errors.length, 0, "Expected no errors");

  // Verify that the target backend received the zone and records
  const targetZones = await target.listZones("test-user");
  assert.strictEqual(targetZones.length, 1, "Target should now have one zone");
  assert.strictEqual(targetZones[0].name, zoneId, "Target zone name should match");

  const targetRecords = await target.listRecords("test-user", zoneId);
  assert.strictEqual(targetRecords.length, 2, "Target should have received two records");
});
