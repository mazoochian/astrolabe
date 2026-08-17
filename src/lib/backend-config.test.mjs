import assert from "node:assert/strict";
import test from "node:test";
import { mergeRedactedConfig, redactBackendConfig, validateBackendConfig } from "./backend-config.ts";

const core = { configDir: "config", zonesDir: "zones", reloadUrl: "http://127.0.0.1:8080", nameservers: ["ns1.example.com"], soaAdmin: "hostmaster.example.com", defaultTtl: 300 };
const dnsmasq = { configDir: "conf.d", mainConfigPath: "dnsmasq.conf", apiUrl: "http://127.0.0.1:8081", apiUser: "api", apiPassword: "secret" };

test("accepts practical CoreDNS and dnsmasq configs", () => {
  assert.deepEqual(validateBackendConfig("coredns", core), core);
  assert.deepEqual(validateBackendConfig("dnsmasq", dnsmasq), dnsmasq);
});

test("dnsmasq requires its main config to be outside its zone config directory", () => {
  for (const [configDir, mainConfigPath] of [
    ["conf.d", "conf.d/dnsmasq.conf"],
    ["conf.d", "conf.d"],
    ["conf.d", "conf.d/nested/dnsmasq.conf"],
  ]) {
    assert.throws(
      () => validateBackendConfig("dnsmasq", { ...dnsmasq, configDir, mainConfigPath }),
      /Invalid backend configuration/,
    );
  }

  assert.deepEqual(
    validateBackendConfig("dnsmasq", { ...dnsmasq, configDir: "conf.d", mainConfigPath: "dnsmasq.conf" }),
    dnsmasq,
  );
  assert.equal(
    validateBackendConfig("dnsmasq", {
      ...dnsmasq,
      configDir: "conf.d",
      mainConfigPath: "conf.d-backup/dnsmasq.conf",
    }).mainConfigPath,
    "conf.d-backup/dnsmasq.conf",
  );
});

test("strict schemas reject unknown keys, unsafe paths, URLs, commands, types and oversized values", () => {
  for (const [type, value] of [
    ["coredns", { ...core, surprise: true }],
    ["coredns", { ...core, zonesDir: "../zones" }],
    ["coredns", { ...core, zonesDir: "/allowed-evil" }],
    ["coredns", { ...core, reloadUrl: "https://example.com" }],
    ["dnsmasq", { ...dnsmasq, mainConfigPath: "/etc/dnsmasq.conf" }],
    ["dnsmasq", { ...dnsmasq, reloadCommand: "rm -rf /" }],
    ["dnsmasq", { ...dnsmasq, apiPassword: "x".repeat(4097) }],
    ["coredns", { ...core, defaultTtl: "300" }],
  ]) assert.throws(() => validateBackendConfig(type, value), /Invalid backend configuration/);
});

test("redaction never echoes secrets and blank/redacted values preserve stored secrets", () => {
  assert.deepEqual(redactBackendConfig(dnsmasq), { ...dnsmasq, apiPassword: "[redacted]" });
  assert.equal(mergeRedactedConfig(dnsmasq, { ...dnsmasq, apiPassword: "" }).apiPassword, "secret");
  assert.equal(mergeRedactedConfig(dnsmasq, { ...dnsmasq, apiPassword: "[redacted]" }).apiPassword, "secret");
});
