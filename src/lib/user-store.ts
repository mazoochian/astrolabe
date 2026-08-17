import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_DEMO_CREDENTIALS = {
  email: "nadia@astrolabe.io",
  password: "astrolabe-demo-2026",
} as const;

export type User = {
  id: string;
  email: string;
  displayName: string;
  role: string;
  theme: "light" | "dark";
  defaultTtl: string;
  proxyByDefault: boolean;
  dnsBackend: "sqlite" | "coredns" | "dnsmasq";
};

type UserRow = {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  role: string;
  theme: "light" | "dark";
  default_ttl: string;
  proxy_by_default: number;
  dns_backend: string;
};

const SCRYPT_KEY_LENGTH = 64;
const SECRET_KEYS = new Set(["apiPassword"]);

function configKey(): Buffer {
  const secret = process.env.ASTROLABE_CONFIG_SECRET;
  if (!secret) throw new Error("ASTROLABE_CONFIG_SECRET is required to store backend secrets");
  return createHash("sha256").update(secret).digest();
}

function encryptSecret(value: string): string {
  const nonce = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", configKey(), nonce);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `enc:v1:${nonce.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${ciphertext.toString("base64")}`;
}

function decryptSecret(value: string): string {
  if (!value.startsWith("enc:v1:")) return value;
  const [, , nonce, tag, ciphertext] = value.split(":");
  const decipher = createDecipheriv("aes-256-gcm", configKey(), Buffer.from(nonce, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, SCRYPT_KEY_LENGTH).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, encoded: string): boolean {
  const [algorithm, salt, expectedHex] = encoded.split("$");
  if (algorithm !== "scrypt" || !salt || !expectedHex) return false;

  try {
    const expected = Buffer.from(expectedHex, "hex");
    const actual = scryptSync(password, salt, expected.length);
    return expected.length === SCRYPT_KEY_LENGTH && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function createUserStore(databasePath: string = defaultDatabasePath()) {
  if (databasePath !== ":memory:") {
    mkdirSync(dirname(databasePath), { recursive: true });
  }

  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      theme TEXT NOT NULL DEFAULT 'dark',
      default_ttl TEXT NOT NULL DEFAULT 'Auto',
      proxy_by_default INTEGER NOT NULL DEFAULT 1,
      dns_backend TEXT NOT NULL DEFAULT 'sqlite',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS backend_configs (
      user_id TEXT NOT NULL,
      backend_type TEXT NOT NULL,
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, backend_type)
    );
  `);

  const columns = new Set(
    (database.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  if (!columns.has("theme"))
    database.exec("ALTER TABLE users ADD COLUMN theme TEXT NOT NULL DEFAULT 'dark'");
  if (!columns.has("default_ttl"))
    database.exec("ALTER TABLE users ADD COLUMN default_ttl TEXT NOT NULL DEFAULT 'Auto'");
  if (!columns.has("proxy_by_default"))
    database.exec("ALTER TABLE users ADD COLUMN proxy_by_default INTEGER NOT NULL DEFAULT 1");
  if (!columns.has("dns_backend"))
    database.exec("ALTER TABLE users ADD COLUMN dns_backend TEXT NOT NULL DEFAULT 'sqlite'");

  const toUser = (row: UserRow): User => ({
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    theme: row.theme,
    defaultTtl: row.default_ttl,
    proxyByDefault: row.proxy_by_default === 1,
    dnsBackend: (row.dns_backend as "sqlite" | "coredns" | "dnsmasq") || "sqlite",
  });

  return {
    createUser(input: {
      email: string;
      password: string;
      displayName: string;
      role: string;
    }): User {
      const user = {
        id: randomUUID(),
        email: input.email.trim().toLowerCase(),
        displayName: input.displayName.trim(),
        role: input.role,
        theme: "dark" as const,
        defaultTtl: "Auto",
        proxyByDefault: true,
        dnsBackend: "sqlite" as const,
      };
      database
        .prepare(
          `INSERT INTO users (id, email, password_hash, display_name, role)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(user.id, user.email, hashPassword(input.password), user.displayName, user.role);
      return user;
    },

    findById(id: string): User | null {
      const row = database.prepare("SELECT * FROM users WHERE id = ?").get(id) as
        UserRow | undefined;
      return row ? toUser(row) : null;
    },

    authenticate(email: string, password: string): User | null {
      const row = database.prepare("SELECT * FROM users WHERE email = ?").get(email.trim()) as
        UserRow | undefined;
      if (!row || !verifyPassword(password, row.password_hash)) return null;
      return toUser(row);
    },

    updateUser(
      id: string,
      input: {
        email: string;
        displayName: string;
        theme: "light" | "dark";
        defaultTtl: string;
        proxyByDefault: boolean;
        dnsBackend: "sqlite" | "coredns" | "dnsmasq";
      },
    ): User | null {
      const result = database
        .prepare(
          `UPDATE users SET email = ?, display_name = ?, theme = ?, default_ttl = ?, proxy_by_default = ?, dns_backend = ?
           WHERE id = ?`,
        )
        .run(
          input.email.trim().toLowerCase(),
          input.displayName.trim(),
          input.theme,
          input.defaultTtl,
          Number(input.proxyByDefault),
          input.dnsBackend,
          id,
        );
      return result.changes ? this.findById(id) : null;
    },

    saveBackendConfig(userId: string, backendType: string, config: Record<string, unknown>): void {
      if (!this.findById(userId)) throw new Error("Account not found");
      const stored = Object.fromEntries(Object.entries(config).map(([key, value]) => [key, SECRET_KEYS.has(key) && typeof value === "string" && value ? encryptSecret(value) : value]));
      database.prepare(`INSERT INTO backend_configs (user_id, backend_type, config_json)
        VALUES (?, ?, ?) ON CONFLICT(user_id, backend_type) DO UPDATE SET config_json = excluded.config_json, updated_at = CURRENT_TIMESTAMP`)
        .run(userId, backendType, JSON.stringify(stored));
    },

    getBackendConfig(userId: string, backendType: string, redact = false): Record<string, unknown> | null {
      const row = database.prepare("SELECT config_json FROM backend_configs WHERE user_id = ? AND backend_type = ?")
        .get(userId, backendType) as { config_json: string } | undefined;
      if (!row) return null;
      const parsed = JSON.parse(row.config_json) as Record<string, unknown>;
      const config = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, SECRET_KEYS.has(key) && typeof value === "string" ? decryptSecret(value) : value]));
      if (!redact) return config;
      return Object.fromEntries(Object.entries(config).map(([key, value]) =>
        [/password/i, /secret/i, /token/i, /apiKey/i].some((pattern) => pattern.test(key)) && value ? [key, "[redacted]"] : [key, value]));
    },

    count(): number {
      const row = database.prepare("SELECT COUNT(*) AS count FROM users").get() as {
        count: number;
      };
      return row.count;
    },

    close(): void {
      database.close();
    },
  };
}

let store: ReturnType<typeof createUserStore> | undefined;

export function getUserStore(): ReturnType<typeof createUserStore> {
  if (!store) {
    store = createUserStore();
    if (store.count() === 0) {
      store.createUser({
        email: process.env.ASTROLABE_DEMO_EMAIL ?? DEFAULT_DEMO_CREDENTIALS.email,
        password: process.env.ASTROLABE_DEMO_PASSWORD ?? DEFAULT_DEMO_CREDENTIALS.password,
        displayName: "Nadia Farrell",
        role: "Super Administrator",
      });
    }
  }
  return store;
}

function defaultDatabasePath(): string {
  return resolve(process.env.ASTROLABE_DATABASE_PATH ?? "data/astrolabe.db");
}
