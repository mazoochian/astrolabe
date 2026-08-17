import assert from "node:assert/strict";
import test from "node:test";
import { createBackendRegistry } from "../../lib/dns-backends/index.ts";
import { handleSyncOperation } from "./sync-service.ts";

function backend(id, log, zones = [{ id: "zone-1", name: "example.test", status: "Active" }]) {
  const records = new Map([["zone-1", []]]);
  return { id, name: id, type: "sqlite", config: { type: "sqlite", id, name: id, enabled: true, priority: 1 },
    async listZones(userId) { log.push(["listZones", id, userId]); return zones; },
    async getZone(userId, zoneId) { log.push(["getZone", id, userId]); return zones.find(z => z.id === zoneId) ?? null; },
    async createZone(userId, input) { log.push(["createZone", id, userId]); const zone = { id: `${id}-${input.name}`, ...input }; zones.push(zone); return zone; },
    async listRecords(userId, zoneId) { log.push(["listRecords", id, userId]); return records.get(zoneId) ?? []; },
    async getRecord(userId, zoneId, recordId) { log.push(["getRecord", id, userId]); return (records.get(zoneId) ?? []).find(r => r.id === recordId) ?? null; },
    async createRecord(userId, zoneId, input) { log.push(["create", id, userId]); const record = { id: `${id}-r${log.length}`, zoneId, ...input }; records.set(zoneId, [...(records.get(zoneId) ?? []), record]); return record; },
    async updateRecord(userId, zoneId, recordId, input) { log.push(["update", id, userId]); const record = { id: recordId, zoneId, ...input }; records.set(zoneId, [record]); return record; },
    async deleteRecord(userId, zoneId, recordId) { log.push(["delete", id, userId]); records.set(zoneId, (records.get(zoneId) ?? []).filter(r => r.id !== recordId)); return true; },
    async updateZone() {}, async deleteZone() { return false; }, async importRecords() { return []; }, async exportRecords() { return []; }, async testConnection() {}, async getBackendStatus() {}, async reload() {} };
}
function setup() { const log = []; const registry = createBackendRegistry(); registry.register(backend("sqlite-builtin", log)); registry.register(backend("secondary", log)); return { log, registry, resolve: async (id) => { log.push(["resolve", id]); return registry; } }; }
const input = { type: "A", name: "www", content: "192.0.2.10", ttl: "300", proxied: false };

test("requires authentication and valid object input", async () => {
  assert.equal((await handleSyncOperation(null, {})).status, 401);
  assert.equal((await handleSyncOperation({ id: "u" }, null)).status, 400);
});

test("authenticated identity is authoritative during registry bootstrap and sync", async () => {
  const s = setup();
  const response = await handleSyncOperation({ id: "tenant-a" }, { action: "sync", userId: "attacker", sourceBackendId: "sqlite-builtin", targetBackendId: "secondary", dryRun: true }, s);
  assert.equal(response.status, 200);
  assert.deepEqual(s.log[0], ["resolve", "tenant-a"]);
  assert.equal(s.log.some(row => row.includes("attacker")), false);
  assert.equal(s.log.some(row => row.includes("tenant-a")), true);
});

test("write-through create, update and delete use isolated resolved backends", async () => {
  const s = setup(); const deps = { resolve: s.resolve };
  const created = await handleSyncOperation({ id: "tenant" }, { action: "writeThrough", operation: "create", zoneId: "zone-1", secondaryBackendIds: ["secondary"], input }, deps);
  assert.equal(created.status, 200);
  const recordId = created.body.record.id;
  const updated = await handleSyncOperation({ id: "tenant" }, { action: "writeThrough", operation: "update", recordId, zoneId: "zone-1", secondaryBackendIds: ["secondary"], input: { ...input, content: "192.0.2.11" } }, deps);
  assert.equal(updated.status, 200);
  const deleted = await handleSyncOperation({ id: "tenant" }, { action: "writeThrough", operation: "delete", recordId, zoneId: "zone-1", secondaryBackendIds: ["secondary"] }, deps);
  assert.equal(deleted.status, 200);
  assert.equal(s.log.some(row => row[0] === "create"), true); assert.equal(s.log.some(row => row[0] === "update"), true); assert.equal(s.log.some(row => row[0] === "delete"), true);
});

test("invalid DNS input and unknown secondary IDs cause zero mutations", async () => {
  for (const body of [
    { action: "writeThrough", operation: "create", zoneId: "zone-1", secondaryBackendIds: ["secondary"], input: { ...input, content: "not-an-ip" } },
    { action: "writeThrough", operation: "create", zoneId: "zone-1", secondaryBackendIds: ["other-tenant-backend"], input },
  ]) { const s = setup(); assert.equal((await handleSyncOperation({ id: "tenant" }, body, s)).status, 400); assert.equal(s.log.some(row => ["create", "update", "delete"].includes(row[0])), false); }
});

test("primary and duplicate secondary IDs return 400 with zero mutations", async () => {
  for (const secondaryBackendIds of [
    ["sqlite-builtin"],
    ["secondary", "secondary"],
  ]) {
    const s = setup();
    const response = await handleSyncOperation({ id: "tenant" }, {
      action: "writeThrough", operation: "create", zoneId: "zone-1", secondaryBackendIds, input,
    }, s);
    assert.equal(response.status, 400);
    assert.equal(s.log.some(row => ["getZone", "getRecord", "create", "update", "delete"].includes(row[0])), false);
  }
});

test("audits successful and failed sync without request secrets", async () => {
  const s = setup(); const events = [];
  await handleSyncOperation({ id: "tenant" }, { action: "sync", sourceBackendId: "sqlite-builtin", targetBackendId: "secondary" }, { resolve: s.resolve, audit: e => events.push(e) });
  await handleSyncOperation({ id: "tenant" }, { action: "sync", sourceBackendId: "sqlite-builtin", targetBackendId: "secondary" }, { resolve: async () => { throw new Error("connection failed"); }, audit: e => events.push(e) });
  assert.deepEqual(events.map(e => [e.userId, e.action, e.result]), [["tenant", "backend.sync", "success"], ["tenant", "backend.sync", "failure"]]);
  assert.equal(JSON.stringify(events).includes("secret"), false);
});

test("post-primary secondary failure returns sanitized 207 and partial audit without repeating primary", async () => {
  const s = setup(); const events = [];
  const ok = backend("secondary-ok", s.log);
  const failed = backend("secondary-failed", s.log);
  failed.createRecord = async (userId) => { s.log.push(["create-failed", failed.id, userId]); throw new Error("password=secret\nstack trace"); };
  s.registry.register(ok); s.registry.register(failed);
  const response = await handleSyncOperation({ id: "tenant" }, {
    action: "writeThrough", operation: "create", zoneId: "zone-1",
    secondaryBackendIds: [ok.id, failed.id], input,
  }, { resolve: s.resolve, audit: event => events.push(event) });
  assert.equal(response.status, 207);
  assert.equal(response.body.success, false); assert.equal(response.body.partial, true);
  assert.deepEqual(response.body.successfulSecondaryIds, [ok.id]);
  assert.deepEqual(response.body.secondaryFailures, [{ secondaryBackendId: failed.id, code: "SECONDARY_WRITE_FAILED" }]);
  assert.match(response.body.reconciliationId, /^[a-f0-9]{64}$/);
  assert.match(response.body.retryGuidance, /do not retry the primary/i);
  assert.equal(s.log.filter(row => row[0] === "create" && row[1] === "sqlite-builtin").length, 1);
  assert.equal(events.at(-1).result, "partial");
  assert.equal(JSON.stringify({ response, events }).includes("secret"), false);
  assert.equal(JSON.stringify(response).includes("stack trace"), false);
});

test("update and delete also return 207 after exactly one committed primary mutation", async () => {
  for (const operation of ["update", "delete"]) {
    const s = setup(); const primary = s.registry.get("sqlite-builtin"); const secondary = s.registry.get("secondary");
    const original = await primary.createRecord("tenant", "zone-1", input);
    await secondary.createRecord("tenant", "zone-1", input);
    secondary.listRecords = async () => { throw new Error("private filesystem detail"); };
    const before = s.log.length;
    const response = await handleSyncOperation({ id: "tenant" }, {
      action: "writeThrough", operation, recordId: original.id, zoneId: "zone-1",
      secondaryBackendIds: ["secondary"], ...(operation === "update" ? { input: { ...input, ttl: "600" } } : {}),
    }, { resolve: s.resolve });
    assert.equal(response.status, 207);
    assert.equal(response.body.operation, operation);
    assert.match(response.body.reconciliationId, /^[a-f0-9]{64}$/);
    assert.equal(s.log.slice(before).filter(row => row[0] === operation && row[1] === "sqlite-builtin").length, 1);
    assert.equal(JSON.stringify(response).includes("private filesystem detail"), false);
  }
});

test("update returns 207 when creating a missing secondary record fails", async () => {
  const s = setup();
  const primary = s.registry.get("sqlite-builtin");
  const secondary = s.registry.get("secondary");
  const original = await primary.createRecord("tenant", "zone-1", input);
  secondary.createRecord = async (userId) => { s.log.push(["create-failed", secondary.id, userId]); throw new Error("private create detail"); };
  const response = await handleSyncOperation({ id: "tenant" }, {
    action: "writeThrough", operation: "update", recordId: original.id, zoneId: "zone-1",
    secondaryBackendIds: [secondary.id], input: { ...input, content: "192.0.2.12" },
  }, { resolve: s.resolve });
  assert.equal(response.status, 207);
  assert.deepEqual(response.body.successfulSecondaryIds, []);
  assert.deepEqual(response.body.secondaryFailures, [{ secondaryBackendId: secondary.id, code: "SECONDARY_WRITE_FAILED" }]);
  assert.equal(s.log.filter(row => row[0] === "update" && row[1] === "sqlite-builtin").length, 1);
  assert.equal(s.log.filter(row => row[0] === "create-failed" && row[1] === secondary.id).length, 1);
  assert.equal(JSON.stringify(response).includes("private create detail"), false);
});
