import assert from "node:assert/strict";
import test from "node:test";
import { createBackend } from "../../lib/dns-backends/index.js";
import { syncBackends } from "../../lib/dns-backends/sync.js";

/**
 * Integration test for syncBackends
 */
test("syncBackends migrates zones and records from SQLite to CoreDNS", async () => {
  // Build backend configs manually
  const sqliteConfig = {
    type: "sqlite",
    id: "test-sqlite",
    name: "Test SQLite",
    enabled: true,
    priority: 10,
    sqlite: { databasePath: "data/test-astrolabe.db" },
  };

  const corednsConfig = {
    type: "coredns",
    id: "test-coredns",
    name: "Test CoreDNS",
    enabled: true,
    priority: 20,
    coredns: {
      configDir: "/tmp/coredns-config",
      zonesDir: "/tmp/coredns-zones",
      reloadUrl: "http://localhost:8181/reload",
      nameservers: ["127.0.0.1"],
      soaAdmin: "admin.test.com",
      defaultTtl: 300,
    },
  };

  // Create backends
  const sqliteBackend = await createBackend(sqliteConfig);
  const corednsBackend = await createBackend(corednsConfig);

  // Pre‑populate SQLite with a zone and records
  const userId = "test-user";
  const zoneId = "example.com";

  // Ensure the zone exists
  await sqliteBackend.createZone(userId, { name: zoneId, status: "Active" });

  // Add some records
  await sqliteBackend.createRecord(userId, zoneId, {
    type: "A",
    name: "www",
    content: "192.0.2.1",
    ttl: "Auto",
    proxied: true,
  });
  await sqliteBackend.createRecord(userId, zoneId, {
    type: "TXT",
    name: "@",
    content: "v=spf1 include:example.com ~all",
    ttl: "Auto",
    proxied: false,
  });

  // Prepare sync options
  const options = {
    sourceBackendId: "test-sqlite",
    targetBackendId: "test-coredns",
    userId: userId,
    zoneNames: [zoneId],
    dryRun: false,
  };

  // Run the sync
  const result = await syncBackends(options);
  console.log("Sync result:", result);

  // Assertions
  assert.strictEqual(result.zonesSynced, 1, "Exactly one zone should be synced");
  assert.strictEqual(result.recordsSynced, 2, "Exactly two records should be synced");
  assert.strictEqual(result.errors.length, 0, "No errors should occur");

  // Verify the zone exists in CoreDNS
  const corednsZones = await corednsBackend.listZones(userId);
  assert.strictEqual(corednsZones.length, 1, "CoreDNS should now have one zone");
  assert.strictEqual(corednsZones[0].name, zoneId, "CoreDNS zone name should match");

  // Verify the records exist in CoreDNS
  const corednsRecords = await corednsBackend.listRecords(userId, zoneId);
  assert.strictEqual(corednsRecords.length, 2, "CoreDNS should have received two records");
  const wwwRecord = corednsRecords.find((r) => r.name === "www");
  const txtRecord = corednsRecords.find((r) => r.name === "@");
  assert.strictEqual(wwwRecord.type, "A", "WWW record should be of type A");
  assert.strictEqual(txtRecord.type, "TXT", "TXT record should be of type TXT");
});

test("syncBackends works with dryRun mode", async () => {
  // Build backend configs
  const sqliteConfig = {
    type: "sqlite",
    id: "test-sqlite",
    name: "Test SQLite",
    enabled: true,
    priority: 10,
    sqlite: { databasePath: "data/test-astrolabe.db" },
  };

  const corednsConfig = {
    type: "coredns",
    id: "test-coredns",
    name: "Test CoreDNS",
    enabled: true,
    priority: 20,
    coredns: {
      configDir: "/tmp/coredns-config",
      zonesDir: "/tmp/coredns-zones",
      reloadUrl: "http://localhost:8181/reload",
      nameservers: ["127.0.0.1"],
      soaAdmin: "admin.test.com",
      defaultTtl: 300,
    },
  };

  const sqliteBackend = await createBackend(sqliteConfig);
  const corednsBackend = await createBackend(corednsConfig);

  const options = {
    sourceBackendId: "test-sqlite",
    targetBackendId: "test-coredns",
    userId: "dry-user",
    zoneNames: ["dry-zone"],
    dryRun: true,
  };

  const result = await syncBackends(options);
  // Dry run should not produce errors
  assert.strictEqual(result.errors.length, 0, "Dry run should not produce errors");
});
