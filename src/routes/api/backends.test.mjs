import assert from "node:assert/strict";
import test from "node:test";
import { getBackendConfigs, saveBackendConfig, testBackendConnection } from "./backends-service.ts";

const config = { configDir: "conf.d", mainConfigPath: "dnsmasq.conf", apiUrl: "http://127.0.0.1:8081", apiUser: "admin", apiPassword: "secret" };
function store(initial = config) { let saved = initial; return { getBackendConfig: (_u, type, redact) => type === "dnsmasq" && saved ? (redact ? { ...saved, apiPassword: "[redacted]" } : saved) : null, saveBackendConfig: (_u, _t, value) => { saved = value; }, value: () => saved }; }

test("lists redacted tenant configs without secrets", () => {
  const response = getBackendConfigs("tenant", store());
  assert.equal(response.backends.find(b => b.type === "dnsmasq").config.apiPassword, "[redacted]");
  assert.equal(JSON.stringify(response).includes('"secret"'), false);
});

test("validates and merges blank secret before saving", () => {
  const s = store(); const events = [];
  const response = saveBackendConfig("tenant", "dnsmasq", { ...config, apiPassword: "" }, s, e => events.push(e));
  assert.equal(response.status, 200); assert.equal(s.value().apiPassword, "secret");
  assert.equal(JSON.stringify(response).includes("secret"), false); assert.equal(JSON.stringify(events).includes("secret"), false);
});

test("connection test calls real adapter and reports healthy and failed results", async () => {
  for (const health of [{ healthy: true, latencyMs: 2, checkedAt: 1 }, { healthy: false, latencyMs: 2, checkedAt: 1, error: "refused" }]) {
    let called = 0; const events = [];
    const response = await testBackendConnection("tenant", "dnsmasq", store(), async () => ({ testConnection: async () => { called++; return health; } }), e => events.push(e), 50);
    assert.equal(called, 1); assert.deepEqual(response.body.health, health); assert.equal(events[0].result, health.healthy ? "success" : "failure");
  }
});

test("connection test is bounded and audits timeout failure", async () => {
  const events = [];
  const response = await testBackendConnection("tenant", "dnsmasq", store(), async () => ({ testConnection: () => new Promise(() => {}) }), e => events.push(e), 5);
  assert.equal(response.status, 503); assert.match(response.body.health.error, /timed out/); assert.equal(events[0].result, "failure");
});
