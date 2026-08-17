import assert from "node:assert/strict";
import test from "node:test";
import { backendRegistry } from "./index.ts";
import {
  WriteThroughPartialError,
  syncBackends,
  writeThroughCreateRecord,
  writeThroughDeleteRecord,
  writeThroughUpdateRecord,
} from "./sync.ts";

function backend(id, zones = [], records = new Map()) {
  return {
    id, name: id, type: "sqlite", config: { type: "sqlite", id, name: id, enabled: true, priority: 1 },
    async listZones() { return zones; },
    async getZone(_userId, zoneId) { return zones.find((zone) => zone.id === zoneId) ?? null; },
    async createZone(_userId, input) { const zone = { id: `${id}-${input.name}`, status: "Active", ...input }; zones.push(zone); return zone; },
    async listRecords(_userId, zoneId) { return records.get(zoneId) ?? []; },
    async createRecord(_userId, zoneId, input) { const record = { id: `${id}-record-${Date.now()}`, zoneId, ...input }; records.set(zoneId, [...(records.get(zoneId) ?? []), record]); return record; },
    async getRecord(_userId, zoneId, recordId) { return (records.get(zoneId) ?? []).find((record) => record.id === recordId) ?? null; },
    async updateRecord(_userId, zoneId, recordId, input) {
      const existing = records.get(zoneId) ?? [];
      const index = existing.findIndex((record) => record.id === recordId);
      if (index < 0) throw new Error(`Record ${recordId} not found`);
      const record = { ...existing[index], ...input };
      records.set(zoneId, existing.map((item, itemIndex) => itemIndex === index ? record : item));
      return record;
    },
    async deleteRecord(_userId, zoneId, recordId) {
      const existing = records.get(zoneId) ?? [];
      const remaining = existing.filter((record) => record.id !== recordId);
      records.set(zoneId, remaining);
      return remaining.length !== existing.length;
    }, async updateZone() { throw new Error("unused"); },
    async deleteZone() { return false; }, async importRecords() { return []; }, async exportRecords() { return []; },
    async testConnection() { return { healthy: true, latencyMs: 0, checkedAt: Date.now() }; },
    async getBackendStatus() { return { backendType: "sqlite", zonesCount: zones.length, recordsCount: 0 }; }, async reload() {},
  };
}

test("syncBackends rejects a missing source backend", async () => {
  await assert.rejects(
    syncBackends({ sourceBackendId: "missing", targetBackendId: "also-missing", userId: "user" }),
    /Source backend missing not found/,
  );
});

test("syncBackends copies one zone and its record", async (t) => {
  const sourceZone = { id: "source-zone", name: "example.test", status: "Active" };
  const input = { type: "A", name: "www", content: "192.0.2.1", ttl: "300", proxied: false };
  const source = backend("source", [sourceZone], new Map([[sourceZone.id, [{ id: "r1", zoneId: sourceZone.id, ...input }]]]));
  const target = backend("target");
  backendRegistry.register(source); backendRegistry.register(target);
  t.after(() => { backendRegistry.unregister(source.id); backendRegistry.unregister(target.id); });

  const result = await syncBackends({ sourceBackendId: source.id, targetBackendId: target.id, userId: "user" });
  assert.deepEqual(result, { zonesSynced: 1, recordsSynced: 1, errors: [] });
  assert.equal((await target.listZones("user"))[0].name, sourceZone.name);
});

test("dry run reports planned zone and record counts without writes", async (t) => {
  const zone = { id: "source-zone", name: "dry.example", status: "Active" };
  const record = { id: "r1", zoneId: zone.id, type: "A", name: "www", content: "192.0.2.2", ttl: "300", proxied: false };
  const source = backend("dry-source", [zone], new Map([[zone.id, [record]]]));
  const target = backend("dry-target");
  backendRegistry.register(source); backendRegistry.register(target);
  t.after(() => { backendRegistry.unregister(source.id); backendRegistry.unregister(target.id); });
  const result = await syncBackends({ sourceBackendId: source.id, targetBackendId: target.id, userId: "user", dryRun: true });
  assert.deepEqual(result, { zonesSynced: 1, recordsSynced: 1, errors: [] });
  assert.equal((await target.listZones("user")).length, 0);
});

test("sync adds a missing value to a multi-value A RRset and then converges", async (t) => {
  const sourceZone = { id: "source-conflict", name: "conflict.example", status: "Active" };
  const targetZone = { id: "target-conflict", name: "conflict.example", status: "Active" };
  const existing = { id: "s1", zoneId: sourceZone.id, type: "A", name: "www", content: "192.0.2.1", ttl: "300", proxied: false };
  const missing = { ...existing, id: "s2", content: "192.0.2.2" };
  const targetRecord = { ...existing, id: "t1", zoneId: targetZone.id };
  const source = backend("conflict-source", [sourceZone], new Map([[sourceZone.id, [existing, missing]]]));
  const targetRecords = new Map([[targetZone.id, [targetRecord]]]);
  const target = backend("conflict-target", [targetZone], targetRecords);
  backendRegistry.register(source); backendRegistry.register(target);
  t.after(() => { backendRegistry.unregister(source.id); backendRegistry.unregister(target.id); });
  const result = await syncBackends({ sourceBackendId: source.id, targetBackendId: target.id, userId: "user" });
  assert.deepEqual(result, { zonesSynced: 1, recordsSynced: 1, errors: [] });
  assert.deepEqual(targetRecords.get(targetZone.id).map(record => record.content), ["192.0.2.1", "192.0.2.2"]);
  assert.deepEqual(await syncBackends({ sourceBackendId: source.id, targetBackendId: target.id, userId: "user" }), { zonesSynced: 1, recordsSynced: 0, errors: [] });
  assert.equal(targetRecords.get(targetZone.id).length, 2);
});

test("sync preserves a real conflict for singleton CNAME records", async (t) => {
  const sourceZone = { id: "source-cname", name: "cname.example", status: "Active" };
  const targetZone = { id: "target-cname", name: sourceZone.name, status: "Active" };
  const sourceRecord = { id: "s1", zoneId: sourceZone.id, type: "CNAME", name: "www", content: "new.example.", ttl: "300", proxied: false };
  const targetRecord = { ...sourceRecord, id: "t1", zoneId: targetZone.id, content: "old.example." };
  const source = backend("cname-source", [sourceZone], new Map([[sourceZone.id, [sourceRecord]]]));
  const targetRecords = new Map([[targetZone.id, [targetRecord]]]);
  const target = backend("cname-target", [targetZone], targetRecords);
  backendRegistry.register(source); backendRegistry.register(target);
  t.after(() => { backendRegistry.unregister(source.id); backendRegistry.unregister(target.id); });
  const result = await syncBackends({ sourceBackendId: source.id, targetBackendId: target.id, userId: "user" });
  assert.equal(result.recordsSynced, 0);
  assert.match(result.errors[0], /Conflict/);
  assert.deepEqual(targetRecords.get(targetZone.id), [targetRecord]);
});

test("write-through rejects missing secondary backends before mutating primary", async (t) => {
  const zone = { id: "primary-zone", name: "write.example", status: "Active" };
  const records = new Map();
  const primary = backend("write-primary", [zone], records);
  backendRegistry.register(primary);
  t.after(() => backendRegistry.unregister(primary.id));
  await assert.rejects(writeThroughCreateRecord(
    { type: "A", name: "www", content: "192.0.2.5", ttl: "300", proxied: false }, zone.id,
    { primaryBackendId: primary.id, secondaryBackendIds: ["missing-secondary"], userId: "user" },
  ), /Secondary backend missing-secondary not found/);
  assert.equal((records.get(zone.id) ?? []).length, 0);
});

test("write-through helpers reject primary and duplicate secondary IDs before any mutation", async (t) => {
  const zone = { id: "validation-zone", name: "validation.example", status: "Active" };
  const original = { id: "validation-record", zoneId: zone.id, type: "A", name: "www", content: "192.0.2.5", ttl: "300", proxied: false };
  const primaryRecords = new Map([[zone.id, [original]]]);
  const secondaryRecords = new Map([[zone.id, [original]]]);
  const primary = backend("validation-primary", [zone], primaryRecords);
  const secondary = backend("validation-secondary", [{ ...zone }], secondaryRecords);
  for (const item of [primary, secondary]) backendRegistry.register(item);
  t.after(() => { for (const item of [primary, secondary]) backendRegistry.unregister(item.id); });

  const input = { type: "A", name: "api", content: "192.0.2.6", ttl: "300", proxied: false };
  for (const secondaryBackendIds of [[primary.id], [secondary.id, secondary.id]]) {
    for (const invoke of [
      () => writeThroughCreateRecord(input, zone.id, { primaryBackendId: primary.id, secondaryBackendIds, userId: "user" }),
      () => writeThroughUpdateRecord(original.id, input, zone.id, { primaryBackendId: primary.id, secondaryBackendIds, userId: "user" }),
      () => writeThroughDeleteRecord(original.id, zone.id, { primaryBackendId: primary.id, secondaryBackendIds, userId: "user" }),
    ]) {
      await assert.rejects(invoke, /secondary backend IDs/i);
      assert.deepEqual(primaryRecords.get(zone.id), [original]);
      assert.deepEqual(secondaryRecords.get(zone.id), [original]);
    }
  }
});

test("write-through create, update, and delete use the primary zone's canonical name", async (t) => {
  const primaryZone = { id: "6a2556e3-7f81-4e85-b191-cc75118f4a73", name: "uuid.example", status: "Active" };
  const secondaryZone = { id: "coredns-uuid.example", name: "uuid.example", status: "Active" };
  const primaryRecords = new Map();
  const secondaryRecords = new Map();
  const primary = backend("uuid-primary", [primaryZone], primaryRecords);
  const secondary = backend("named-secondary", [secondaryZone], secondaryRecords);
  backendRegistry.register(primary); backendRegistry.register(secondary);
  t.after(() => { backendRegistry.unregister(primary.id); backendRegistry.unregister(secondary.id); });

  const input = { type: "A", name: "www", content: "192.0.2.10", ttl: "300", proxied: false };
  const created = await writeThroughCreateRecord(input, primaryZone.id, {
    primaryBackendId: primary.id, secondaryBackendIds: [secondary.id], userId: "user",
  });
  assert.equal(secondaryRecords.get(secondaryZone.id)?.[0].content, input.content);

  const updatedInput = { ...input, content: "192.0.2.11" };
  await writeThroughUpdateRecord(created.id, updatedInput, primaryZone.id, {
    primaryBackendId: primary.id, secondaryBackendIds: [secondary.id], userId: "user",
  });
  assert.equal(secondaryRecords.get(secondaryZone.id)?.[0].content, updatedInput.content);

  assert.equal(await writeThroughDeleteRecord(created.id, primaryZone.id, {
    primaryBackendId: primary.id, secondaryBackendIds: [secondary.id], userId: "user",
  }), true);
  assert.deepEqual(secondaryRecords.get(secondaryZone.id), []);
});

test("write-through update creates a missing secondary record exactly once", async (t) => {
  const primaryZone = { id: "primary-update-zone", name: "update.example", status: "Active" };
  const secondaryZone = { id: "secondary-update-zone", name: primaryZone.name, status: "Active" };
  const original = { id: "primary-record", zoneId: primaryZone.id, type: "A", name: "www", content: "192.0.2.40", ttl: "300", proxied: false };
  const primary = backend("update-primary", [primaryZone], new Map([[primaryZone.id, [original]]]));
  const secondaryRecords = new Map([[secondaryZone.id, []]]);
  const secondary = backend("update-secondary", [secondaryZone], secondaryRecords);
  let creates = 0;
  const createRecord = secondary.createRecord;
  secondary.createRecord = async (...args) => { creates++; return createRecord(...args); };
  backendRegistry.register(primary); backendRegistry.register(secondary);
  t.after(() => { backendRegistry.unregister(primary.id); backendRegistry.unregister(secondary.id); });

  const updated = { ...original, content: "192.0.2.41" };
  await writeThroughUpdateRecord(original.id, updated, primaryZone.id, {
    primaryBackendId: primary.id, secondaryBackendIds: [secondary.id], userId: "user",
  });
  assert.equal(creates, 1);
  assert.deepEqual(secondaryRecords.get(secondaryZone.id).map(record => record.content), [updated.content]);
});

test("write-through create creates a missing secondary zone, while update and delete report absence", async (t) => {
  const primaryZone = { id: "2a38e704-ab12-41de-aa9c-8bda72828e91", name: "missing.example", status: "Active" };
  const primaryRecords = new Map();
  const primary = backend("missing-primary", [primaryZone], primaryRecords);
  const secondary = backend("missing-secondary");
  backendRegistry.register(primary); backendRegistry.register(secondary);
  t.after(() => { backendRegistry.unregister(primary.id); backendRegistry.unregister(secondary.id); });
  const input = { type: "A", name: "www", content: "192.0.2.20", ttl: "300", proxied: false };

  const created = await writeThroughCreateRecord(input, primaryZone.id, {
    primaryBackendId: primary.id, secondaryBackendIds: [secondary.id], userId: "user",
  });
  assert.equal((await secondary.listZones("user"))[0].name, primaryZone.name);

  secondary.listZones = async () => [];
  const reportsMissingZone = (error) => error instanceof WriteThroughPartialError
    && error.failures.some((failure) => failure.secondaryBackendId === secondary.id);
  await assert.rejects(writeThroughUpdateRecord(created.id, { ...input, ttl: "600" }, primaryZone.id, {
    primaryBackendId: primary.id, secondaryBackendIds: [secondary.id], userId: "user",
  }), reportsMissingZone);
  await assert.rejects(writeThroughDeleteRecord(created.id, primaryZone.id, {
    primaryBackendId: primary.id, secondaryBackendIds: [secondary.id], userId: "user",
  }), reportsMissingZone);
});

test("write-through reports typed partial success with successful and failed secondary IDs", async (t) => {
  const zone = { id: "partial-zone", name: "partial.example", status: "Active" };
  const primaryRecords = new Map();
  const primary = backend("partial-primary", [zone], primaryRecords);
  const successful = backend("secondary-ok");
  const failed = backend("secondary-failed");
  failed.createRecord = async () => { throw new Error("secret stack detail"); };
  for (const item of [primary, successful, failed]) backendRegistry.register(item);
  t.after(() => { for (const item of [primary, successful, failed]) backendRegistry.unregister(item.id); });
  const input = { type: "A", name: "www", content: "192.0.2.30", ttl: "300", proxied: false };
  await assert.rejects(
    writeThroughCreateRecord(input, zone.id, { primaryBackendId: primary.id, secondaryBackendIds: [successful.id, failed.id], userId: "user" }),
    (error) => {
      assert.ok(error instanceof WriteThroughPartialError);
      assert.equal(error.operation, "create");
      assert.equal(error.primaryResult.content, input.content);
      assert.deepEqual(error.successfulSecondaryIds, [successful.id]);
      assert.deepEqual(error.failures, [{ secondaryBackendId: failed.id, code: "SECONDARY_WRITE_FAILED" }]);
      assert.match(error.reconciliationId, /^[a-f0-9]{64}$/);
      assert.match(error.retryGuidance, /do not retry the primary/i);
      return true;
    },
  );
  assert.equal(primaryRecords.get(zone.id).length, 1);
});
