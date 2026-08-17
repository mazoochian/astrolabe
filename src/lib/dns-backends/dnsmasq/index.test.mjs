import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDnsmasqBackend } from "./index.ts";

test("scanZones does not expose a sibling main config as a zone", async () => {
  const root = mkdtempSync(join(tmpdir(), "astrolabe-dnsmasq-scan-"));
  try {
    const configDir = join(root, "conf.d");
    const mainConfigPath = join(root, "dnsmasq.conf");
    mkdirSync(configDir);
    writeFileSync(mainConfigPath, "conf-dir=conf.d,*.conf\n");
    writeFileSync(join(configDir, "example.test.conf"), "# Zone: example.test\n");

    const backend = createDnsmasqBackend({ configDir, mainConfigPath });
    assert.deepEqual(
      (await backend.listZones("tenant")).map((zone) => zone.name),
      ["example.test"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
