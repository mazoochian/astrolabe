import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Buffer } from "node:buffer";
import process from "node:process";
import { createUserStore, hashPassword, verifyPassword } from "./user-store.ts";

test("hashes passwords with unique salts and verifies them", () => {
  const first = hashPassword("correct horse battery staple");
  const second = hashPassword("correct horse battery staple");

  assert.notEqual(first, second);
  assert.equal(verifyPassword("correct horse battery staple", first), true);
  assert.equal(verifyPassword("wrong", first), false);
  assert.equal(verifyPassword("anything", "malformed"), false);
});

test("persists and authenticates users in SQLite", () => {
  const store = createUserStore(":memory:");

  try {
    const created = store.createUser({
      email: "Nadia@Astrolabe.io",
      password: "secret-password",
      displayName: "Nadia Farrell",
      role: "Super Administrator",
    });

    assert.equal(store.count(), 1);
    assert.equal(created.email, "nadia@astrolabe.io");
    assert.deepEqual(store.authenticate("NADIA@ASTROLABE.IO", "secret-password"), created);
    assert.equal(store.authenticate(created.email, "wrong"), null);
    assert.deepEqual(store.findById(created.id), created);
    const updated = store.updateUser(created.id, {
      email: "nadia@example.com",
      displayName: "Nadia Updated",
      theme: "light",
      defaultTtl: "5 min",
      proxyByDefault: false,
      dnsBackend: "sqlite",
    });
    assert.equal(updated?.email, "nadia@example.com");
    assert.equal(updated?.theme, "light");
    assert.equal(updated?.defaultTtl, "5 min");
    assert.equal(updated?.proxyByDefault, false);
  } finally {
    store.close();
  }
});

test("encrypts tenant backend secrets at rest and redacts API-shaped reads", () => {
  const path = join(tmpdir(), `astrolabe-user-${process.pid}-${Date.now()}.db`);
  const previous = process.env.ASTROLABE_CONFIG_SECRET;
  process.env.ASTROLABE_CONFIG_SECRET = "test-application-key-with-enough-entropy";
  const store = createUserStore(path);
  const user = store.createUser({ email: "owner@example.test", password: "secret-password", displayName: "Owner", role: "Admin" });
  store.saveBackendConfig(user.id, "dnsmasq", { apiUrl: "http://127.0.0.1:8080", apiPassword: "top-secret" });
  assert.deepEqual(store.getBackendConfig(user.id, "dnsmasq"), { apiUrl: "http://127.0.0.1:8080", apiPassword: "top-secret" });
  assert.deepEqual(store.getBackendConfig(user.id, "dnsmasq", true), { apiUrl: "http://127.0.0.1:8080", apiPassword: "[redacted]" });
  assert.equal(store.getBackendConfig("other-tenant", "dnsmasq"), null);
  store.close();
  assert.equal(readFileSync(path).includes(Buffer.from("top-secret")), false);
  previous === undefined ? delete process.env.ASTROLABE_CONFIG_SECRET : process.env.ASTROLABE_CONFIG_SECRET = previous;
  rmSync(path, { force: true }); rmSync(`${path}-wal`, { force: true }); rmSync(`${path}-shm`, { force: true });
});

test("refuses to persist secret config without an application encryption key", () => {
  const previous = process.env.ASTROLABE_CONFIG_SECRET; delete process.env.ASTROLABE_CONFIG_SECRET;
  const store = createUserStore(":memory:");
  const user = store.createUser({ email: "nokey@example.test", password: "password", displayName: "No Key", role: "Admin" });
  assert.throws(() => store.saveBackendConfig(user.id, "dnsmasq", { apiPassword: "plaintext" }), /ASTROLABE_CONFIG_SECRET/);
  store.close();
  if (previous !== undefined) process.env.ASTROLABE_CONFIG_SECRET = previous;
});
