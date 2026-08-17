import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createCoreDnsBackend } from "../../lib/dns-backends/coredns/index.ts";

test("CoreDNS filesystem adapter persists a zone and record", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "astrolabe-coredns-"));
  const server = createServer((_request, response) => { response.statusCode = 200; response.end("ok"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  const adapter = createCoreDnsBackend({ configDir: root, zonesDir: join(root, "zones"), reloadUrl: `http://127.0.0.1:${address.port}`, nameservers: ["ns1.example.test."], soaAdmin: "admin.example.test.", defaultTtl: 300 });
  const zone = await adapter.createZone("user", { name: "example.test" });
  await adapter.createRecord("user", zone.id, { type: "A", name: "www", content: "192.0.2.1", ttl: "300", proxied: false });
  const content = await readFile(join(root, "zones", "example.test.db"), "utf8");
  assert.match(content, /www IN A 192\.0\.2\.1/);
});
