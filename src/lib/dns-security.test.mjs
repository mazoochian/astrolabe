import assert from "node:assert/strict";
import test from "node:test";
import { validateZoneName, validateRecordInput, createRateLimiter } from "./dns-security.ts";

test("rejects DNS injection and malformed zone or record values", () => {
  assert.equal(validateZoneName("example.com"), true);
  for (const value of ["example.com\nserver=evil", "../example.com", "-bad.example", "bad..example"]) assert.equal(validateZoneName(value), false);
  assert.equal(validateRecordInput({ type: "A", name: "www", content: "192.0.2.1", ttl: "300", proxied: false }), true);
  assert.equal(validateRecordInput({ type: "A", name: "www\naddress=/evil/1.2.3.4", content: "192.0.2.1", ttl: "300", proxied: false }), false);
  assert.equal(validateRecordInput({ type: "A", name: "www", content: "not-an-ip", ttl: "300", proxied: false }), false);
});

test("rate limiter bounds sensitive operations per tenant", () => {
  const limiter = createRateLimiter({ limit: 2, windowMs: 1_000 });
  assert.equal(limiter.allow("tenant-a", 0), true);
  assert.equal(limiter.allow("tenant-a", 1), true);
  assert.equal(limiter.allow("tenant-a", 2), false);
  assert.equal(limiter.allow("tenant-b", 2), true);
  assert.equal(limiter.allow("tenant-a", 1_001), true);
});

test("rate limiter expires idle buckets and caps attacker-controlled keys", () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 10, maxBuckets: 2 });
  limiter.allow("a", 0); limiter.allow("b", 0); limiter.allow("c", 1);
  assert.equal(limiter.size(), 2);
  limiter.cleanup(11);
  assert.equal(limiter.size(), 0);
});
