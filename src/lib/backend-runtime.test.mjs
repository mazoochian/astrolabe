import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTenantBackendRegistry } from "./backend-runtime.ts";
import { resolveBackendPaths } from "./backend-paths.ts";

test("tenant registry always provisions SQLite and only that tenant's configured adapter", async () => {
  const configs = new Map([
    ["a:coredns", { configDir: "config", zonesDir: "zones", reloadUrl: "http://127.0.0.1:1", nameservers: ["ns1.a.test"], soaAdmin: "hostmaster.a.test", defaultTtl: 300 }],
    ["b:dnsmasq", { configDir: "config", mainConfigPath: "dnsmasq.conf", apiUrl: "http://127.0.0.1:2" }],
  ]);
  const created = [];
  const factory = async (type, config) => { created.push([type, config]); return { id: type === "sqlite" ? "sqlite-builtin" : `${type}-primary`, type }; };
  const store = { getBackendConfig: (userId, type) => configs.get(`${userId}:${type}`) ?? null };
  const root = mkdtempSync(join(tmpdir(), "astrolabe-roots-"));
  const roots = { coredns: join(root, "coredns"), dnsmasq: join(root, "dnsmasq") };
  const a = await createTenantBackendRegistry("a", { store, factory, roots });
  const b = await createTenantBackendRegistry("b", { store, factory, roots });
  assert.deepEqual(a.getAll().map(x => x.id), ["sqlite-builtin", "coredns-primary"]);
  assert.deepEqual(b.getAll().map(x => x.id), ["sqlite-builtin", "dnsmasq-primary"]);
  assert.equal(a.get("dnsmasq-primary"), undefined);
  assert.equal(b.get("coredns-primary"), undefined);
  assert.match(created[1][1].zonesDir, /\/coredns\/[a-f0-9]{64}\/zones$/);
  assert.notEqual(created[1][1].configDir, created[3][1].configDir);
});

test("server path resolution rejects traversal, absolute paths, prefix confusion, and symlink escape", async () => {
  const root = mkdtempSync(join(tmpdir(), "astrolabe-root-"));
  const allowed = join(root, "allowed");
  const outside = join(root, "allowed-evil");
  mkdirSync(allowed); mkdirSync(outside);
  const roots = { coredns: allowed, dnsmasq: join(root, "dnsmasq") };
  const base = { configDir: "config", zonesDir: "zones", reloadUrl: "http://127.0.0.1:1", nameservers: ["ns1.test"], soaAdmin: "hostmaster.test" };
  const factory = async (type) => ({ id: type === "sqlite" ? "sqlite-builtin" : `${type}-primary`, type });
  for (const zonesDir of ["../escape", "/absolute", `${outside}/zones`]) {
    const store = { getBackendConfig: (_u, type) => type === "coredns" ? { ...base, zonesDir } : null };
    await assert.rejects(createTenantBackendRegistry("tenant", { store, factory, roots }), /Invalid backend configuration/);
  }
  const first = { getBackendConfig: (_u, type) => type === "coredns" ? base : null };
  await createTenantBackendRegistry("tenant", { store: first, factory, roots });
  const namespace = (await import("node:fs")).readdirSync(allowed)[0];
  symlinkSync(outside, join(allowed, namespace, "link"));
  const linked = { getBackendConfig: (_u, type) => type === "coredns" ? { ...base, zonesDir: "link/zones" } : null };
  await assert.rejects(createTenantBackendRegistry("tenant", { store: linked, factory, roots }), /Invalid backend configuration/);
});

test("identical logical paths are isolated between tenants", () => {
  const root = mkdtempSync(join(tmpdir(), "astrolabe-isolation-"));
  const roots = { coredns: join(root, "coredns"), dnsmasq: join(root, "dnsmasq") };
  const logical = { configDir: "config", zonesDir: "zones" };
  const first = resolveBackendPaths("coredns", "tenant-a", logical, roots);
  const second = resolveBackendPaths("coredns", "tenant-b", logical, roots);
  assert.notEqual(first.configDir, second.configDir);
  assert.match(first.configDir, /\/[a-f0-9]{64}\/config$/);
  assert.match(second.configDir, /\/[a-f0-9]{64}\/config$/);
});

test("dnsmasq resolved paths reject symlink containment", () => {
  const root = mkdtempSync(join(tmpdir(), "astrolabe-dnsmasq-paths-"));
  const roots = { coredns: join(root, "coredns"), dnsmasq: join(root, "dnsmasq") };
  resolveBackendPaths(
    "dnsmasq",
    "tenant",
    { configDir: "bootstrap-config", mainConfigPath: "bootstrap.conf" },
    roots,
  );
  const namespace = join(roots.dnsmasq, readdirSync(roots.dnsmasq)[0]);
  const actualConfig = join(namespace, "actual-config");
  mkdirSync(actualConfig);
  writeFileSync(join(actualConfig, "dnsmasq.conf"), "");
  symlinkSync(actualConfig, join(namespace, "config-link"));
  symlinkSync(join(actualConfig, "dnsmasq.conf"), join(namespace, "main-link.conf"));

  assert.throws(
    () => resolveBackendPaths(
      "dnsmasq",
      "tenant",
      { configDir: "config-link", mainConfigPath: "main-link.conf" },
      roots,
    ),
    /Invalid backend configuration/,
  );
});
