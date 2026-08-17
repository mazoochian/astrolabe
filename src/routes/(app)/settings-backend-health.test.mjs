import assert from "node:assert/strict";
import test from "node:test";

import { parseBackendHealthResponse } from "./settings-backend-health.ts";

const { Response } = globalThis;

test("parses an unhealthy backend health payload from a 503 response", async () => {
  const response = new Response(JSON.stringify({ health: { healthy: false, error: "CoreDNS refused the connection" } }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });

  assert.equal(await parseBackendHealthResponse(response), "CoreDNS refused the connection");
});

test("parses a healthy backend health payload from a 200 response", async () => {
  const response = new Response(JSON.stringify({ health: { healthy: true } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

  assert.equal(await parseBackendHealthResponse(response), "Healthy");
});

test("rejects malformed JSON and responses without backend health", async () => {
  const malformed = new Response("not JSON", { status: 503 });
  const missingHealth = new Response(JSON.stringify({ error: "Unavailable" }), { status: 503 });

  await assert.rejects(parseBackendHealthResponse(malformed), /Invalid backend health response/);
  await assert.rejects(parseBackendHealthResponse(missingHealth), /Invalid backend health response/);
});
