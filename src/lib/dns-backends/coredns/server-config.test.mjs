import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreDnsBackend } from "./index.ts";
import { generateCoreDnsServerSnippet } from "./server-config.ts";

describe("CoreDNS server snippet generator", () => {
  test("generates a zone-scoped file block with automatic file reload", () => {
    assert.equal(
      generateCoreDnsServerSnippet("example.com", "/srv/astrolabe/tenant/zones/example.com.db"),
      `example.com {
  file /srv/astrolabe/tenant/zones/example.com.db example.com {
    reload 2s
  }
}
`,
    );
  });

  test("rejects invalid zones and paths that cannot be safely represented", () => {
    for (const [zone, path] of [
      ["example.com\n.:53 { forward . 1.1.1.1 }", "/srv/zones/example.com.db"],
      ["example.com", "relative/example.com.db"],
      ["example.com", "/srv/space root/example.com.db"],
      ["example.com", "/srv/zones/example.com.db\n} import /tmp/evil {"],
    ]) {
      assert.throws(() => generateCoreDnsServerSnippet(zone, path), /Invalid CoreDNS/);
    }
  });
});

describe("CoreDNS server snippet lifecycle", () => {
  let rootDir;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
    rootDir = undefined;
  });

  function backend() {
    rootDir = mkdtempSync(join(tmpdir(), "astrolabe-coredns-snippets-"));
    globalThis.fetch = async () => ({ ok: true });
    return createCoreDnsBackend({
      configDir: join(rootDir, "config"),
      zonesDir: join(rootDir, "zones"),
      reloadUrl: "http://coredns.test",
      nameservers: ["ns1.example.test."],
      soaAdmin: "admin.example.test.",
      defaultTtl: 300,
    });
  }

  test("create writes the zone file and deterministic server snippet", async () => {
    const adapter = backend();
    await adapter.createZone("user-1", { name: "example.com" });

    const zonePath = join(rootDir, "zones", "example.com.db");
    const snippetPath = join(rootDir, "config", "example.com.server");
    assert.equal(existsSync(zonePath), true);
    assert.equal(existsSync(snippetPath), true);
    assert.equal(
      readFileSync(snippetPath, "utf8"),
      generateCoreDnsServerSnippet("example.com", zonePath),
    );
  });

  test("rename creates new files and removes old files", async () => {
    const adapter = backend();
    const zone = await adapter.createZone("user-1", { name: "old.example" });
    await adapter.updateZone("user-1", zone.id, { name: "new.example" });

    for (const relative of ["zones/new.example.db", "config/new.example.server"]) {
      assert.equal(existsSync(join(rootDir, relative)), true);
    }
    for (const relative of ["zones/old.example.db", "config/old.example.server"]) {
      assert.equal(existsSync(join(rootDir, relative)), false);
    }
  });

  test("delete removes the zone file and server snippet", async () => {
    const adapter = backend();
    const zone = await adapter.createZone("user-1", { name: "example.com" });
    assert.equal(await adapter.deleteZone("user-1", zone.id), true);

    assert.equal(existsSync(join(rootDir, "zones", "example.com.db")), false);
    assert.equal(existsSync(join(rootDir, "config", "example.com.server")), false);
  });

  test("rejects an absolute backend path containing whitespace", () => {
    rootDir = mkdtempSync(join(tmpdir(), "astrolabe coredns snippets-"));
    assert.throws(
      () => createCoreDnsBackend({
        configDir: join(rootDir, "config"),
        zonesDir: join(rootDir, "zones"),
        reloadUrl: "http://coredns.test",
        nameservers: ["ns1.example.test."],
        soaAdmin: "admin.example.test.",
        defaultTtl: 300,
      }),
      /Invalid CoreDNS/,
    );
  });
});
