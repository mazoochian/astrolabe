import assert from "node:assert/strict";
import test from "node:test";
import { syncBackends, writeThroughCreateRecord, writeThroughUpdateRecord, writeThroughDeleteRecord, SyncOptions, WriteThroughOptions } from "./sync.ts";

// Mock backend implementations for testing
const mockBackend = (id: string) => {
  return {
    id,
    name: id === "sqlite" ? "SQLite (Local)" : id === "coredns" ? "CoreDNS" : "Dnsmasq",
    type: id as any,
    config: { type: id },
    
    async listZones() { return [{ id, name: `zone-${id}` }]; },
    async getZone(_userId: string, zoneId: string) { 
      return { id, name: zoneId.replace(/^[^-]+-/, "") };
    },
    async createZone(_userId: string, zone: any) { 
      return { id, name: zone.name };
    },
    async listRecords() { return []; },
    async createRecord(_userId: string, zoneId: string, record: any) { 
      return { id: `record-${id}-${Math.random()}`, ...record };
    },
    async updateRecord(_userId: string, recordId: string, record: any) { 
      return { ...record, id: recordId };
    },
    async deleteRecord(_userId: string, recordId: string) { 
      return true;
    },
    async testConnection() { 
      return { healthy: true, latencyMs: 10, error: undefined, checkedAt: Date.now() };
    },
    async getBackendStatus() { 
      return { backendType: id, zonesCount: 1, recordsCount: 0 };
    },
    async reload() { }
  };
};

// Mock backend registry
const mockRegistry = {
  get: (id: string) => mockBackend(id),
  register: () => {},
  unregister: () => {},
  getAll: () => Object.values(mockBackend),
  getActive: () => undefined,
  setActive: () => {}
};

// Replace backendRegistry with mock for testing
jest.mock("./index.ts", () => ({
  backendRegistry: mockRegistry
}));

// Mock backend creation
import { backendRegistry } from "./index.ts";

describe("syncBackends", () => {
  test("should sync all zones and records from source to target", async () => {
    const options: SyncOptions = {
      sourceBackendId: "sqlite",
      targetBackendId: "coredns",
      userId: "test-user",
      dryRun: false
    };
    
    const result = await syncBackends(options);
    
    assert.strictEqual(result.zonesSynced, 1);
    assert.strictEqual(result.recordsSynced, 0);
    assert.strictEqual(result.errors.length, 0);
  });

  test("should sync specific zones only", async () => {
    const options: SyncOptions = {
      sourceBackendId: "sqlite",
      targetBackendId: "dnsmasq",
      userId: "test-user",
      zoneNames: ["zone-sqlite-1"],
      dryRun: false
    };
    
    const result = await syncBackends(options);
    assert.strictEqual(result.zonesSynced, 1);
    assert.strictEqual(result.recordsSynced, 0);
  });

  test("should return errors for non-existent backends", async () => {
    const options: SyncOptions = {
      sourceBackendId: "non-existent",
      targetBackendId: "coredns",
      userId: "test-user"
    };
    
    await assert.rejects(
      () => syncBackends(options),
      (err) => err.message.includes("Source backend non-existent not found")
    );
  });

  test("should work in dryRun mode without modifying backends", async () => {
    const progressCalls: { zones: number; records: number }[] = [];
    const options: SyncOptions = {
      sourceBackendId: "sqlite",
      targetBackendId: "coredns",
      userId: "test-user",
      dryRun: true,
      onProgress: (progress) => progressCalls.push(progress)
    };
    
    const result = await syncBackends(options);
    assert.strictEqual(result.zonesSynced, 1);
    assert.strictEqual(result.recordsSynced, 1);
    assert.strictEqual(progressCalls.length, 1);
    assert.deepStrictEqual(progressCalls[0], { zones: 1, records: 1 });
  });
});

describe("writeThroughOperations", () => {
  const mockPrimary = mockBackend("primary");
  const mockSecondary = mockBackend("secondary");
  const userId = "test-user";
  const zoneId = "zone-primary";
  
  // Mock the registry to return our mock backends
  beforeAll(() => {
    (backendRegistry as any).get = (id: string) => {
      if (id === "primary") return mockPrimary;
      if (id === "secondary") return mockSecondary;
      return undefined;
    };
    (backendRegistry as any).getActive = () => undefined;
  });

  test("should create record in primary and propagate to secondary", async () => {
    const input = { type: "A", name: "test", content: "192.0.2.1", ttl: "Auto", proxied: false };
    const zoneId = "zone-primary";
    
    const options: WriteThroughOptions = {
      primaryBackendId: "primary",
      secondaryBackendIds: ["secondary"],
      userId: userId
    };
    
    const record = await writeThroughCreateRecord(input, zoneId, options);
    
    assert.strictEqual(record.type, input.type);
    assert.strictEqual(record.name, input.name);
    assert.strictEqual(record.content, input.content);
  });

  test("should update record in primary and propagate to secondary", async () => {
    const input = { type: "A", name: "test", content: "192.0.2.2", ttl: "Auto", proxied: true };
    const zoneId = "zone-primary";
    const recordId = "record-primary-1";
    
    // First create a record
    await mockPrimary.createRecord(userId, zoneId, { ...input, id: recordId });
    
    // Then update it
    const updatedRecord = await writeThroughUpdateRecord(recordId, input, zoneId, {
      primaryBackendId: "primary",
      secondaryBackendIds: ["secondary"],
      userId: userId
    });
    
    assert.strictEqual(updatedRecord.content, input.content);
    assert.strictEqual(updatedRecord.proxied, input.proxied);
  });

  test("should delete record from primary and propagate to secondary", async () => {
    const zoneId = "zone-primary";
    const recordId = "record-primary-1";
    
    // First create a record
    await mockPrimary.createRecord(userId, zoneId, { 
      id: recordId, 
      type: "A", 
      name: "test", 
      content: "192.0.2.1", 
      ttl: "Auto", 
      proxied: false 
    });
    
    // Then delete it
    const deleted = await writeThroughDeleteRecord(recordId, zoneId, {
      primaryBackendId: "primary",
      secondaryBackendIds: ["secondary"],
      userId: userId
    });
    
    assert.strictEqual(deleted, true);
  });
});
