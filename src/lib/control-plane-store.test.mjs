import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createControlPlaneStore } from "./control-plane-store.ts";

test("seeds zones and DNS records once per user", () => {
  const store = createControlPlaneStore(":memory:");

  try {
    const zones = store.listZones("user-1");
    assert.deepEqual(
      zones.map(({ name, status }) => ({ name, status })),
      [
        { name: "astrolabe.io", status: "Active" },
        { name: "orbit-labs.dev", status: "Active" },
        { name: "sextant.app", status: "Pending" },
      ],
    );
    assert.equal(store.listZones("user-1").length, 3);
    assert.equal(store.listRecords("user-1", zones[0].id).length, 6);
    assert.equal(store.listRecords("user-2", zones[0].id).length, 0);
  } finally {
    store.close();
  }
});

test("creates, updates, and deletes records within the owning user's zone", () => {
  const store = createControlPlaneStore(":memory:");

  try {
    const zone = store.listZones("owner")[0];
    const created = store.createRecord("owner", zone.id, {
      type: "A",
      name: "status",
      content: "203.0.113.42",
      ttl: "Auto",
      proxied: true,
    });

    assert.ok(created);
    assert.equal(store.createRecord("other-user", zone.id, created), null);
    assert.equal(
      store.updateRecord("other-user", created.id, { ...created, content: "203.0.113.43" }),
      null,
    );

    const updated = store.updateRecord("owner", created.id, {
      ...created,
      content: "203.0.113.43",
    });
    assert.equal(updated?.content, "203.0.113.43");
    assert.equal(store.deleteRecord("other-user", created.id), false);
    assert.equal(store.deleteRecord("owner", created.id), true);
    assert.equal(store.deleteRecord("owner", created.id), false);
  } finally {
    store.close();
  }
});

test("creates and deletes zones only for their owning tenant", () => {
  const store = createControlPlaneStore(":memory:");
  const zone = store.createZone("tenant-a", { name: "private.example", status: "Active" });
  assert.equal(store.listZones("tenant-a").some((item) => item.id === zone.id), true);
  assert.equal(store.deleteZone("tenant-b", zone.id), false);
  assert.equal(store.deleteZone("tenant-a", zone.id), true);
  store.close();
});

test("deleteZone removes dependents from an existing schema without cascade", () => {
  const directory = mkdtempSync(join(tmpdir(), "astrolabe-legacy-delete-"));
  const databasePath = join(directory, "control-plane.db");
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE zones (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, name));
    CREATE TABLE dns_records (id TEXT PRIMARY KEY, zone_id TEXT NOT NULL REFERENCES zones(id), type TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, ttl TEXT NOT NULL, proxied INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE certificates (id TEXT PRIMARY KEY, zone_id TEXT NOT NULL REFERENCES zones(id), hosts TEXT NOT NULL, authority TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, expires TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO zones (id, user_id, name, status) VALUES ('owned-zone', 'tenant-a', 'legacy.example', 'Active'), ('other-zone', 'tenant-b', 'other.example', 'Active');
    INSERT INTO dns_records (id, zone_id, type, name, content, ttl, proxied) VALUES ('owned-record', 'owned-zone', 'A', 'www', '192.0.2.1', '300', 0), ('other-record', 'other-zone', 'A', 'www', '192.0.2.2', '300', 0);
    INSERT INTO certificates (id, zone_id, hosts, authority, type, status, expires) VALUES ('owned-cert', 'owned-zone', 'legacy.example', 'Test CA', 'Universal', 'Active', 'Never'), ('other-cert', 'other-zone', 'other.example', 'Test CA', 'Universal', 'Active', 'Never');
  `);
  database.close();

  const store = createControlPlaneStore(databasePath);
  try {
    assert.equal(store.deleteZone("tenant-b", "owned-zone"), false);
    assert.equal(store.deleteZone("tenant-a", "owned-zone"), true);
  } finally {
    store.close();
  }

  const check = new DatabaseSync(databasePath);
  try {
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM dns_records WHERE zone_id = 'owned-zone'").get().count, 0);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM certificates WHERE zone_id = 'owned-zone'").get().count, 0);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM dns_records WHERE zone_id = 'other-zone'").get().count, 1);
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM certificates WHERE zone_id = 'other-zone'").get().count, 1);
  } finally {
    check.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("records and reads audit history only for the authenticated tenant", () => {
  const store = createControlPlaneStore(":memory:");
  store.recordAudit({ userId: "tenant-a", actorId: "actor-a", action: "dns.create", resource: "record:r1", result: "success" });
  assert.equal(store.listAudit("tenant-a").length, 1);
  assert.equal(store.listAudit("tenant-b").length, 0);
  store.close();
});

test("enforces zone validation and tenant limits exactly at their boundaries", () => {
  const store = createControlPlaneStore(":memory:");
  assert.throws(() => store.createZone("limits", { name: "../unsafe" }), /Invalid zone name/);
  const initial = store.listZones("limits").length;
  for (let index = initial; index < 100; index++) store.createZone("limits", { name: `z${index}.example` });
  assert.equal(store.listZones("limits").length, 100);
  assert.throws(() => store.createZone("limits", { name: "overflow.example" }), /Zone limit/);
});

test("createZone seeds a new user before enforcing the 100-zone limit", () => {
  const store = createControlPlaneStore(":memory:");
  try {
    for (let index = 0; index < 97; index++) {
      store.createZone("create-first", { name: `created-${index}.example` });
    }
    assert.equal(store.listZones("create-first").length, 100);
    assert.throws(
      () => store.createZone("create-first", { name: "overflow.example" }),
      /Zone limit/,
    );
    assert.equal(store.listZones("create-first").length, 100);
  } finally {
    store.close();
  }
});

test("enforces the 1000-record boundary", () => {
  const store = createControlPlaneStore(":memory:"); const zone = store.listZones("records")[0];
  const initial = store.listRecords("records", zone.id).length;
  for (let index = initial; index < 1000; index++) store.createRecord("records", zone.id, { type: "A", name: `r${index}`, content: "192.0.2.1", ttl: "300", proxied: false });
  assert.equal(store.listRecords("records", zone.id).length, 1000);
  assert.throws(() => store.createRecord("records", zone.id, { type: "A", name: "overflow", content: "192.0.2.1", ttl: "300", proxied: false }), /Record limit/);
  store.close();
});

test("seeds and issues certificates only within the owning user's zone", () => {
  const store = createControlPlaneStore(":memory:");

  try {
    const zone = store.listZones("owner")[0];
    assert.equal(store.listCertificates("owner", zone.id).length, 3);
    assert.equal(store.listCertificates("other-user", zone.id).length, 0);

    const certificate = store.createCertificate("owner", zone.id, "shop.astrolabe.io");
    assert.ok(certificate);
    assert.equal(certificate.status, "Issuing");
    assert.equal(store.createCertificate("other-user", zone.id, "forbidden.astrolabe.io"), null);
    assert.equal(store.listCertificates("owner", zone.id).length, 4);
  } finally {
    store.close();
  }
});

test("manages members and tokens without crossing account boundaries", () => {
  const store = createControlPlaneStore(":memory:");
  try {
    assert.equal(store.listMembers("owner").length, 4);
    assert.equal(store.listTokens("owner").length, 3);
    const member = store.createMember("owner", "new@example.com", "DNS Editor", "astrolabe.io");
    const token = store.createToken("owner");
    assert.equal(store.deleteMember("other", member.id), false);
    assert.equal(store.deleteToken("other", token.id), false);
    assert.equal(store.deleteMember("owner", member.id), true);
    assert.equal(store.deleteToken("owner", token.id), true);
    assert.equal(store.listMembers("owner").length, 4);
    assert.equal(store.listTokens("owner").length, 3);
  } finally {
    store.close();
  }
});
