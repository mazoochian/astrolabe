import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreDnsBackend } from "./index.ts";
import {
  generateZoneFile,
  parseZoneFile,
  recordsFromParsed,
} from "./zone-file.ts";

const defaultOptions = {
  defaultTtl: 300,
  nameservers: ["ns1.example.com.", "ns2.example.com."],
  soaAdmin: "admin.example.com.",
  soaRefresh: 7200,
  soaRetry: 3600,
  soaExpire: 1209600,
  soaMinimum: 300,
};

const testZone = { id: "1", name: "example.com", status: "Active" };

const testRecords = [
  { id: "1", zoneId: "1", type: "A", name: "@", content: "192.0.2.1", ttl: "300", proxied: false },
  { id: "2", zoneId: "1", type: "A", name: "www", content: "192.0.2.2", ttl: "300", proxied: true },
  { id: "3", zoneId: "1", type: "AAAA", name: "@", content: "2001:db8::1", ttl: "300", proxied: false },
  { id: "4", zoneId: "1", type: "CNAME", name: "docs", content: "example.pages.dev", ttl: "300", proxied: true },
  { id: "5", zoneId: "1", type: "MX", name: "@", content: "10 mail.example.com", ttl: "300", proxied: false },
  { id: "6", zoneId: "1", type: "TXT", name: "@", content: "v=spf1 include:example.com ~all", ttl: "300", proxied: false },
  { id: "7", zoneId: "1", type: "NS", name: "sub", content: "ns1.sub.example.com", ttl: "300", proxied: false },
];

describe("CoreDNS filesystem adapter", () => {
  test("uses the created record ID for get, update, and delete", async (t) => {
    const rootDir = mkdtempSync(join(tmpdir(), "astrolabe-coredns-"));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true });
    t.after(() => {
      globalThis.fetch = originalFetch;
      rmSync(rootDir, { recursive: true, force: true });
    });

    const backend = createCoreDnsBackend({
      configDir: join(rootDir, "config"),
      zonesDir: join(rootDir, "zones"),
      reloadUrl: "http://coredns.test",
      ...defaultOptions,
    });
    const zone = await backend.createZone("user-1", { name: "example.com" });
    const created = await backend.createRecord("user-1", zone.id, {
      type: "A",
      name: "www",
      content: "192.0.2.10",
      ttl: "300",
      proxied: false,
    });

    const fetched = await backend.getRecord("user-1", zone.id, created.id);
    assert.equal(fetched?.id, created.id);

    const updated = await backend.updateRecord("user-1", zone.id, created.id, {
      type: "A",
      name: "www",
      content: "192.0.2.11",
      ttl: "300",
      proxied: false,
    });
    assert.equal(updated.id, created.id);
    assert.equal(updated.content, "192.0.2.11");

    assert.equal(await backend.deleteRecord("user-1", zone.id, created.id), true);
    assert.equal(await backend.getRecord("user-1", zone.id, created.id), null);
  });
});

describe("CoreDNS Zone File Generator", () => {
  test("generates valid zone file with all record types", () => {
    const output = generateZoneFile(testZone, testRecords, defaultOptions);

    // Check header
    assert.ok(output.includes("$ORIGIN example.com."));
    assert.ok(output.includes("$TTL 300"));
    assert.ok(output.includes("IN SOA ns1.example.com. admin.example.com."));

    // Check NS records
    assert.ok(output.includes("@ IN NS ns1.example.com."));
    assert.ok(output.includes("@ IN NS ns2.example.com."));

    // Check A records
    assert.ok(output.includes("@ IN A 192.0.2.1"));
    assert.ok(output.includes("www IN A 192.0.2.2"));

    // Check AAAA record
    assert.ok(output.includes("@ IN AAAA 2001:db8::1"));

    // Check CNAME record (should have trailing dot)
    assert.ok(output.includes("docs IN CNAME example.pages.dev."));

    // Check MX record
    assert.ok(output.includes("@ IN MX 10 mail.example.com"));

    // Check TXT record (should be quoted)
    assert.ok(output.includes('@ IN TXT "v=spf1 include:example.com ~all"'));

    // Check NS record for subdomain
    assert.ok(output.includes("sub IN NS ns1.sub.example.com."));
  });

  test("generates valid serial number in YYYYMMDDNN format", () => {
    const output = generateZoneFile(testZone, testRecords, defaultOptions);
    const soaMatch = output.match(/IN SOA\s+\S+\s+\S+\s+(\d+)/);
    assert.ok(soaMatch);

    const serial = parseInt(soaMatch[1], 10);
    const today = new Date();
    const expectedPrefix = `${today.getUTCFullYear()}${String(today.getUTCMonth() + 1).padStart(2, "0")}${String(today.getUTCDate()).padStart(2, "0")}`;
    assert.ok(serial.toString().startsWith(expectedPrefix));
  });

  test("handles @ name correctly for apex records", () => {
    const output = generateZoneFile(testZone, testRecords, defaultOptions);
    // Apex records should use @
    assert.ok(output.includes("@ IN A 192.0.2.1"));
    assert.ok(output.includes("@ IN AAAA 2001:db8::1"));
    assert.ok(output.includes("@ IN MX 10 mail.example.com"));
  });
});

describe("CoreDNS Zone File Parser", () => {
  test("parses a generated zone file correctly", () => {
    const generated = generateZoneFile(testZone, testRecords, defaultOptions);
    const parsed = parseZoneFile(generated, "example.com");

    assert.equal(parsed.origin, "example.com.");
    assert.equal(parsed.ttl, 300);
    assert.equal(parsed.soa.mname, "ns1.example.com.");
    assert.equal(parsed.soa.rname, "admin.example.com.");

    // Check records are parsed
    const aRecords = parsed.records.filter((r) => r.type === "A");
    assert.equal(aRecords.length, 2);

    const cnameRecords = parsed.records.filter((r) => r.type === "CNAME");
    assert.equal(cnameRecords.length, 1);
    assert.equal(cnameRecords[0].name, "docs.example.com.");
    assert.equal(cnameRecords[0].content, "example.pages.dev.");

    const mxRecords = parsed.records.filter((r) => r.type === "MX");
    assert.equal(mxRecords.length, 1);
    assert.equal(mxRecords[0].content, "10 mail.example.com");
  });

  test("converts parsed records back to DnsRecord format", () => {
    const generated = generateZoneFile(testZone, testRecords, defaultOptions);
    const parsed = parseZoneFile(generated, "example.com");
    const records = recordsFromParsed(parsed, "1");

    assert.ok(records.length > 0);

    // Check that names are converted back to relative form
    const aRecord = records.find((r) => r.name === "@" && r.type === "A");
    assert.ok(aRecord);
    assert.equal(aRecord.content, "192.0.2.1");

    const wwwRecord = records.find((r) => r.name === "www" && r.type === "A");
    assert.ok(wwwRecord);
    assert.equal(wwwRecord.content, "192.0.2.2");

    const cnameRecord = records.find((r) => r.name === "docs" && r.type === "CNAME");
    assert.ok(cnameRecord);
    assert.equal(cnameRecord.content, "example.pages.dev.");
  });

  test("handles TTL parsing with units", () => {
    const zoneContent = `
$ORIGIN example.com.
$TTL 1h
@ IN SOA ns1.example.com. admin.example.com. 2024010101 7200 3600 1209600 300
@ IN A 192.0.2.1
www 5m IN A 192.0.2.2
`;
    const parsed = parseZoneFile(zoneContent, "example.com");

    assert.equal(parsed.ttl, 3600); // 1h = 3600s

    const wwwRecord = parsed.records.find((r) => r.name === "www.example.com." && r.type === "A");
    assert.ok(wwwRecord);
    assert.equal(wwwRecord.ttl, 300); // 5m = 300s
  });

  test("handles quoted TXT records", () => {
    const zoneContent = `
$ORIGIN example.com.
$TTL 300
@ IN SOA ns1.example.com. admin.example.com. 2024010101 7200 3600 1209600 300
@ IN TXT "v=spf1 include:example.com ~all"
@ IN TXT "google-site-verification=abc123"
`;
    const parsed = parseZoneFile(zoneContent, "example.com");

    const txtRecords = parsed.records.filter((r) => r.type === "TXT");
    assert.equal(txtRecords.length, 2);
    assert.equal(txtRecords[0].content, "v=spf1 include:example.com ~all");
    assert.equal(txtRecords[1].content, "google-site-verification=abc123");
  });

  test("handles multi-line SOA records", () => {
    const zoneContent = `
$ORIGIN example.com.
$TTL 300
@ IN SOA ns1.example.com. admin.example.com. (
    2024010101 ; serial
    7200       ; refresh
    3600       ; retry
    1209600    ; expire
    300        ; minimum
)
@ IN A 192.0.2.1
`;
    const parsed = parseZoneFile(zoneContent, "example.com");

    assert.equal(parsed.soa.serial, 2024010101);
    assert.equal(parsed.soa.refresh, 7200);
    assert.equal(parsed.soa.retry, 3600);
    assert.equal(parsed.soa.expire, 1209600);
    assert.equal(parsed.soa.minimum, 300);
  });
});
