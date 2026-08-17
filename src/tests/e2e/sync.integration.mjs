import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createDnsmasqBackend } from "../../lib/dns-backends/dnsmasq/index.ts";

test("DNSmasq filesystem adapter round-trips records without a daemon", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "astrolabe-dnsmasq-"));
  const server = createServer((_request, response) => { response.setHeader("content-type", "application/json"); response.end("{}"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  const adapter = createDnsmasqBackend({ configDir: join(root, "zones"), mainConfigPath: join(root, "dnsmasq.conf"), apiUrl: `http://127.0.0.1:${address.port}` });
  const zone = await adapter.createZone("user", { name: "example.test" });
  await adapter.createRecord("user", zone.id, { type: "TXT", name: "@", content: "hello", ttl: "300", proxied: false });
  const records = await adapter.listRecords("user", zone.id);
  assert.equal(records.length, 1);
  assert.equal(records[0].content, "hello");
});
