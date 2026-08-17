import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { CoreDnsClient } from "./coredns/client.ts";
import { DnsmasqClient } from "./dnsmasq/client.ts";

async function redirectServer(t) {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(302, { location: "http://192.0.2.1:9/external-control-plane" });
    response.end("redirect destination must not be followed");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests: () => requests };
}

test("CoreDNS control-plane requests refuse redirects", async (t) => {
  const fixture = await redirectServer(t);
  const client = new CoreDnsClient({ baseUrl: fixture.baseUrl, timeout: 200 });
  assert.deepEqual(await client.healthCheck(), { status: "unhealthy" });
  assert.equal(await client.getMetrics(), null);
  await assert.rejects(client.reload(), error => {
    assert.equal(String(error).includes("192.0.2.1"), false);
    return true;
  });
  assert.equal(fixture.requests(), 3);
});

test("dnsmasq control-plane requests refuse redirects without leaking the destination", async (t) => {
  const fixture = await redirectServer(t);
  const client = new DnsmasqClient({ baseUrl: fixture.baseUrl, timeout: 200 });
  for (const result of [await client.getStatus(), await client.getConfig(), await client.healthCheck()]) {
    assert.equal(result.success ?? result.reachable, false);
    assert.equal(JSON.stringify(result).includes("192.0.2.1"), false);
  }
  assert.equal(fixture.requests(), 3);
});

test("backend control-plane fetches set redirect error policy", async (t) => {
  const originalFetch = globalThis.fetch;
  const redirects = [];
  globalThis.fetch = async (_url, options) => {
    redirects.push(options?.redirect);
    return {
      ok: false,
      status: 302,
      statusText: "Found",
      headers: { get() { return null; } },
      async text() { return "redirect"; },
    };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const coreDns = new CoreDnsClient({ baseUrl: "http://127.0.0.1:1" });
  const dnsmasq = new DnsmasqClient({ baseUrl: "http://127.0.0.1:1" });
  await coreDns.healthCheck(); await coreDns.getMetrics(); await coreDns.reload().catch(() => {});
  await dnsmasq.getStatus(); await dnsmasq.getConfig();
  assert.deepEqual(redirects, ["error", "error", "error", "error", "error"]);
});
