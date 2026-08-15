# Astrolabe Backend Integration Plan: CoreDNS & DNSmasq Support

## Executive Summary

This document outlines a comprehensive plan to integrate **CoreDNS** and **DNSmasq** as configurable DNS backends for Astrolabe. Currently, Astrolabe uses a SQLite-based control plane for DNS record management. This plan adds support for external DNS servers to serve as the authoritative source of truth for DNS records, while maintaining Astrolabe's existing UI/UX.

---

## Current Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      Astrolabe Frontend                       │
│  (SolidStart + SolidJS, Tailwind CSS v4, Neomorphic UI)       │
└─────────────────────────┬─────────────────────────────────────┘
                          │ API Routes (/api/dns, /api/zones, etc.)
                          ▼
┌─────────────────────────────────────────────────────────────┐
│                  SolidStart Server (Node.js)                  │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────┐  │
│  │ control-plane   │  │ coredns-metrics │  │   user      │  │
│  │ store (SQLite)  │  │ (Prometheus)    │  │   store     │  │
│  └─────────────────┘  └─────────────────┘  └─────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

---

## Target Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      Astrolabe Frontend                       │
└─────────────────────────┬─────────────────────────────────────┘
                          │ API Routes
                          ▼
┌─────────────────────────────────────────────────────────────┐
│                  SolidStart Server (Node.js)                  │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │              DNS Backend Abstraction Layer               │ │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────┐  │ │
│  │  │   SQLite    │  │  CoreDNS    │  │    DNSmasq      │  │ │
│  │  │  (Built-in) │  │  Backend    │  │    Backend      │  │ │
│  │  └─────────────┘  └─────────────┘  └─────────────────┘  │ │
│  └─────────────────────────────────────────────────────────┘ │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────┐  │
│  │ control-plane   │  │ coredns-metrics │  │   user      │  │
│  │ store (SQLite)  │  │ (Prometheus)    │  │   store     │  │
│  └─────────────────┘  └─────────────────┘  └─────────────┘  │
└─────────────────────────────────────────────────────────────┘
                          │
              ┌───────────┴───────────┐
              ▼                       ▼
      ┌───────────────┐       ┌───────────────┐
      │   CoreDNS     │       │   DNSmasq     │
      │   Instance    │       │   Instance    │
      └───────────────┘       └───────────────┘
```

---

## Phase 1: CoreDNS Backend Support

### 1.1 CoreDNS Configuration Management Options

| Approach | Pros | Cons | Recommendation |
|----------|------|------|----------------|
| **File-based (Corefile) + SIGHUP** | Simple, no extra deps | No atomic updates, race conditions | ✅ Baseline |
| **CoreDNS `reload` plugin (HTTP)** | Atomic reload, REST-like | Requires plugin, config change | ✅ Primary |
| **CoreDNS `grpc` plugin** | Programmatic, strongly typed | Complex, Go-only clients | ⚠️ Advanced |
| **Etcd/Consul backend** | Dynamic, distributed | Extra infrastructure | ⚠️ Enterprise |
| **Custom CoreDNS plugin** | Full control, native API | Go development required | 🔮 Future |

### 1.2 Recommended Approach: Corefile + HTTP Reload API

**CoreDNS Configuration (Corefile):**
```corefile
. {
    # Astrolabe-managed zone
    zone example.com {
        file /etc/coredns/zones/example.com.db
        reload 5s
    }
    
    # Prometheus metrics (already used)
    prometheus :9153
    
    # Reload API for Astrolabe
    reload {
        endpoint :8053
        allow 127.0.0.1/32
    }
    
    log
    errors
}
```

**Zone File Format (example.com.db):**
```dns
$ORIGIN example.com.
$TTL 300
@       IN  SOA ns1.example.com. admin.example.com. 2024010101 7200 3600 1209600 300
@       IN  NS  ns1.example.com.
@       IN  NS  ns2.example.com.
ns1     IN  A   192.0.2.1
ns2     IN  A   192.0.2.2
@       IN  A   198.51.100.24
www     IN  A   198.51.100.24
docs    IN  CNAME astrolabe.pages.dev.
@       IN  MX  10 mx1.mailhost.net.
@       IN  TXT "v=spf1 include:mailhost.net ~all"
api     IN  AAAA 2001:db8::4f21
```

### 1.3 CoreDNS Backend Implementation

**New Files:**
```
src/lib/
├── dns-backends/
│   ├── index.ts                    # Backend registry & factory
│   ├── types.ts                    # Shared backend interfaces
│   ├── coredns/
│   │   ├── index.ts                # CoreDNS backend entry
│   │   ├── config.ts               # Corefile/zone file management
│   │   ├── client.ts               # HTTP client for reload API
│   │   ├── zone-file.ts            # Zone file parser/generator
│   │   └── types.ts                # CoreDNS-specific types
│   └── dnsmasq/
│       ├── index.ts                # DNSmasq backend entry
│       ├── config.ts               # dnsmasq.conf management
│       ├── client.ts               # HTTP/DBus client
│       └── types.ts                # DNSmasq-specific types
```

**Backend Interface:**
```typescript
// src/lib/dns-backends/types.ts
export interface DnsBackend {
  readonly id: string;
  readonly name: string;
  readonly type: 'sqlite' | 'coredns' | 'dnsmasq';
  
  // Zone management
  listZones(userId: string): Promise<Zone[]>;
  getZone(userId: string, zoneId: string): Promise<Zone | null>;
  createZone(userId: string, zone: ZoneInput): Promise<Zone>;
  updateZone(userId: string, zoneId: string, zone: Partial<ZoneInput>): Promise<Zone>;
  deleteZone(userId: string, zoneId: string): Promise<boolean>;
  
  // Record management
  listRecords(userId: string, zoneId: string): Promise<DnsRecord[]>;
  getRecord(userId: string, zoneId: string, recordId: string): Promise<DnsRecord | null>;
  createRecord(userId: string, zoneId: string, record: DnsRecordInput): Promise<DnsRecord>;
  updateRecord(userId: string, zoneId: string, recordId: string, record: DnsRecordInput): Promise<DnsRecord>;
  deleteRecord(userId: string, zoneId: string, recordId: string): Promise<boolean>;
  
  // Bulk operations
  importRecords(userId: string, zoneId: string, records: DnsRecordInput[]): Promise<DnsRecord[]>;
  exportRecords(userId: string, zoneId: string): Promise<DnsRecord[]>;
  
  // Backend-specific
  testConnection(): Promise<BackendHealth>;
  getBackendStatus(): Promise<BackendStatus>;
}

export interface BackendHealth {
  healthy: boolean;
  latencyMs: number;
  version?: string;
  error?: string;
}

export interface BackendStatus {
  backendType: string;
  zonesCount: number;
  recordsCount: number;
  uptime?: string;
  configHash?: string;
}
```

### 1.4 CoreDNS Backend Implementation Details

**Zone File Generator:**
```typescript
// src/lib/dns-backends/coredns/zone-file.ts
export function generateZoneFile(zone: Zone, records: DnsRecord[], options: ZoneFileOptions): string {
  const lines: string[] = [];
  
  // SOA Record
  lines.push(`$ORIGIN ${zone.name}.`);
  lines.push(`$TTL ${options.defaultTtl || 300}`);
  lines.push(`@ IN SOA ${options.nsPrimary} ${options.adminEmail} ${options.serial} ${options.refresh} ${options.retry} ${options.expire} ${options.minimum}`);
  
  // NS Records
  options.nameservers.forEach(ns => {
    lines.push(`@ IN NS ${ns}`);
  });
  
  // DNS Records
  for (const record of records) {
    const name = record.name === '@' ? '@' : record.name;
    lines.push(`${name} IN ${record.type} ${record.content}`);
  }
  
  return lines.join('\n') + '\n';
}

export function parseZoneFile(content: string, zoneName: string): DnsRecord[] {
  // Parse zone file and return DnsRecord[]
}
```

**CoreDNS Client (Reload API):**
```typescript
// src/lib/dns-backends/coredns/client.ts
export class CoreDnsClient {
  constructor(private baseUrl: string, private timeout = 5000) {}
  
  async reload(): Promise<void> {
    const response = await fetch(`${this.baseUrl}/reload`, {
      method: 'POST',
      signal: AbortSignal.timeout(this.timeout),
    });
    if (!response.ok) throw new Error(`CoreDNS reload failed: ${response.status}`);
  }
  
  async healthCheck(): Promise<BackendHealth> {
    const start = Date.now();
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(this.timeout),
      });
      return {
        healthy: response.ok,
        latencyMs: Date.now() - start,
        version: response.headers.get('x-coredns-version') || undefined,
      };
    } catch (error) {
      return { healthy: false, latencyMs: Date.now() - start, error: String(error) };
    }
  }
}
```

### 1.5 CoreDNS Configuration (Environment Variables)

```bash
# CoreDNS Backend Configuration
COREDNS_ENABLED=true
COREDNS_CONFIG_DIR=/etc/coredns
COREDNS_ZONES_DIR=/etc/coredns/zones
COREDNS_RELOAD_URL=http://127.0.0.1:8053
COREDNS_NAMESERVERS=ns1.astrolabe.io,ns2.astrolabe.io
COREDNS_SOA_ADMIN=admin.astrolabe.io
```

---

## Phase 2: DNSmasq Backend Support

### 2.1 DNSmasq Configuration Management Options

| Approach | Pros | Cons | Recommendation |
|----------|------|------|----------------|
| **File-based (dnsmasq.conf) + SIGHUP** | Universal, simple | No atomic updates | ✅ Baseline |
| **DNSmasq HTTP API (v2.86+)** | RESTful, dynamic | Requires newer version | ✅ Primary |
| **DBus API (Linux)** | Native Linux integration | Linux-only, complex | ⚠️ Alternative |
| **Wrapper/Proxy** | Unified API, flexible | Extra component | 🔮 Future |

### 2.2 Recommended Approach: dnsmasq.conf + HTTP API (with SIGHUP fallback)

**DNSmasq Configuration (dnsmasq.conf):**
```conf
# Astrolabe-managed configuration
conf-dir=/etc/dnsmasq.d/,*.conf

# Zone-specific config files (one per zone)
# Generated by Astrolabe in /etc/dnsmasq.d/

# HTTP API (DNSmasq 2.86+)
http-port=8080
http-user=astrolabe
http-password=secure_password_here

# Logging
log-queries
log-facility=/var/log/dnsmasq.log
```

**Zone Config File (/etc/dnsmasq.d/example.com.conf):**
```conf
# Zone: example.com
# Generated by Astrolabe - DO NOT EDIT MANUALLY

# A records
address=/example.com/198.51.100.24
address=/www.example.com/198.51.100.24
address=/api.example.com/2001:db8::4f21

# CNAME records
cname=docs.example.com,astrolabe.pages.dev

# MX records
mx-host=example.com,mx1.mailhost.net,10

# TXT records
txt-record=example.com,"v=spf1 include:mailhost.net ~all"

# NS records (for authoritative mode)
# Note: DNSmasq is primarily a forwarder; authoritative mode is limited
```

### 2.3 DNSmasq Backend Implementation

**DNSmasq Client:**
```typescript
// src/lib/dns-backends/dnsmasq/client.ts
export class DnsmasqClient {
  constructor(
    private baseUrl: string,
    private username?: string,
    private password?: string,
    private timeout = 5000
  ) {}
  
  private async request(endpoint: string, options: RequestInit = {}): Promise<Response> {
    const headers = new Headers(options.headers);
    if (this.username && this.password) {
      headers.set('Authorization', 'Basic ' + btoa(`${this.username}:${this.password}`));
    }
    
    return fetch(`${this.baseUrl}${endpoint}`, {
      ...options,
      headers,
      signal: AbortSignal.timeout(this.timeout),
    });
  }
  
  async reload(): Promise<void> {
    const response = await this.request('/api/v1/reload', { method: 'POST' });
    if (!response.ok) throw new Error(`DNSmasq reload failed: ${response.status}`);
  }
  
  async getConfig(): Promise<string> {
    const response = await this.request('/api/v1/config');
    if (!response.ok) throw new Error(`Failed to get config: ${response.status}`);
    return response.text();
  }
  
  async healthCheck(): Promise<BackendHealth> {
    const start = Date.now();
    try {
      const response = await this.request('/api/v1/status');
      return {
        healthy: response.ok,
        latencyMs: Date.now() - start,
        version: response.headers.get('x-dnsmasq-version') || undefined,
      };
    } catch (error) {
      return { healthy: false, latencyMs: Date.now() - start, error: String(error) };
    }
  }
}
```

### 2.4 DNSmasq Configuration (Environment Variables)

```bash
# DNSmasq Backend Configuration
DNSMASQ_ENABLED=true
DNSMASQ_CONFIG_DIR=/etc/dnsmasq.d
DNSMASQ_MAIN_CONFIG=/etc/dnsmasq.conf
DNSMASQ_API_URL=http://127.0.0.1:8080
DNSMASQ_API_USER=astrolabe
DNSMASQ_API_PASSWORD=secure_password_here
DNSMASQ_RELOAD_CMD=pkill -HUP dnsmasq  # Fallback if API unavailable
```

---

## Phase 3: Backend Abstraction Layer

### 3.1 Backend Registry & Factory

```typescript
// src/lib/dns-backends/index.ts
import { DnsBackend, BackendConfig } from './types';
import { createSqliteBackend } from './sqlite';
import { createCoreDnsBackend } from './coredns';
import { createDnsmasqBackend } from './dnsmasq';

type BackendFactory = (config: BackendConfig) => Promise<DnsBackend>;

const backendFactories: Record<string, BackendFactory> = {
  sqlite: createSqliteBackend,
  coredns: createCoreDnsBackend,
  dnsmasq: createDnsmasqBackend,
};

export async function createBackend(config: BackendConfig): Promise<DnsBackend> {
  const factory = backendFactories[config.type];
  if (!factory) {
    throw new Error(`Unknown backend type: ${config.type}`);
  }
  return factory(config);
}

export function getAvailableBackends(): string[] {
  return Object.keys(backendFactories);
}
```

### 3.2 Configuration Schema

```typescript
// src/lib/dns-backends/types.ts
export interface BackendConfig {
  type: 'sqlite' | 'coredns' | 'dnsmasq';
  id: string;
  name: string;
  enabled: boolean;
  priority: number;  // For fallback ordering
  
  // Type-specific config
  sqlite?: SqliteBackendConfig;
  coredns?: CoreDnsBackendConfig;
  dnsmasq?: DnsmasqBackendConfig;
}

export interface SqliteBackendConfig {
  databasePath: string;
}

export interface CoreDnsBackendConfig {
  configDir: string;
  zonesDir: string;
  reloadUrl: string;
  nameservers: string[];
  soaAdmin: string;
  defaultTtl: number;
}

export interface DnsmasqBackendConfig {
  configDir: string;
  mainConfigPath: string;
  apiUrl?: string;
  apiUser?: string;
  apiPassword?: string;
  reloadCommand?: string;
}
```

### 3.3 Settings API Extension

```typescript
// src/routes/api/settings.ts (extended)
export interface UserSettings {
  // Existing fields...
  defaultTtl: string;
  proxyByDefault: boolean;
  
  // New: DNS Backend Configuration
  dnsBackend: {
    active: 'sqlite' | 'coredns' | 'dnsmasq';
    backends: BackendConfig[];
  };
}
```

---

## Phase 4: UI Integration

### 4.1 Settings Page - DNS Backend Configuration

**New Settings Section:**
```tsx
// In settings.tsx - new section for DNS Backend
<div class="border-t border-border/70 pt-6">
  <h2 class="text-base font-semibold">DNS Backend</h2>
  <p class="mt-1 text-xs text-muted-foreground">
    Configure the authoritative DNS server for your zones.
  </p>
  
  <div class="mt-4 space-y-4">
    {/* Active Backend Selector */}
    <label class="neo-inset flex items-center justify-between px-4 py-3">
      <div>
        <p class="text-sm font-medium">Active Backend</p>
        <p class="text-xs text-muted-foreground">
          {backendDescriptions[activeBackend]}
        </p>
      </div>
      <select
        value={activeBackend}
        onChange={(e) => setActiveBackend(e.currentTarget.value)}
        class="neo-pressable bg-transparent px-3 py-1.5 text-sm outline-none"
      >
        <option value="sqlite">Built-in (SQLite)</option>
        <option value="coredns">CoreDNS</option>
        <option value="dnsmasq">DNSmasq</option>
      </select>
    </label>
    
    {/* Backend-Specific Configuration */}
    <Show when={activeBackend() === 'coredns'}>
      <CoreDnsConfigForm />
    </Show>
    <Show when={activeBackend() === 'dnsmasq'}>
      <DnsmasqConfigForm />
    </Show>
    
    {/* Test Connection Button */}
    <Button variant="outline" onClick={testBackendConnection}>
      Test Connection
    </Button>
  </div>
</div>
```

### 4.2 DNS Page - Backend Status Indicator

```tsx
// In dns.tsx - show backend status
<div class="neo-inset flex items-center gap-3 px-4 py-2.5 mb-4">
  <Server class="size-4 text-muted-foreground" />
  <span class="text-sm">
    Backend: <strong>{backendName}</strong>
    <span class={cn(
      "ml-2 px-2 py-0.5 rounded text-xs",
      backendHealth?.healthy ? "bg-success/10 text-success" : "bg-destructive/10 text-destructive"
    )}>
      {backendHealth?.healthy ? 'Connected' : 'Disconnected'}
    </span>
  </span>
  <Button variant="ghost" size="sm" onClick={refreshBackendHealth}>
    <RefreshCw class="size-3" />
  </Button>
</div>
```

---

## Phase 5: Migration & Sync Strategy

### 5.1 Initial Sync (SQLite → External Backend)

```typescript
// src/lib/dns-backends/migration.ts
export async function syncToBackend(
  sourceBackend: DnsBackend,
  targetBackend: DnsBackend,
  userId: string
): Promise<SyncResult> {
  const zones = await sourceBackend.listZones(userId);
  let totalRecords = 0;
  let errors: string[] = [];
  
  for (const zone of zones) {
    const records = await sourceBackend.listRecords(userId, zone.id);
    try {
      await targetBackend.importRecords(userId, zone.id, records);
      totalRecords += records.length;
    } catch (error) {
      errors.push(`Zone ${zone.name}: ${error}`);
    }
  }
  
  return { zonesSynced: zones.length, recordsSynced: totalRecords, errors };
}
```

### 5.2 Ongoing Sync Strategy

| Strategy | Description | Use Case |
|----------|-------------|----------|
| **Write-through** | Write to both SQLite and external backend | Strong consistency |
| **Write-behind** | Write to SQLite, async sync to backend | Better UX, eventual consistency |
| **External-primary** | External backend is source of truth | Production deployments |

**Recommended: Write-through with SQLite as audit log**
- All writes go to both backends
- SQLite maintains full history for audit
- External backend serves live DNS queries
- Read operations can come from either (configurable)

---

## Phase 6: Testing Strategy

### 6.1 Unit Tests

```typescript
// src/lib/dns-backends/coredns/zone-file.test.ts
describe('CoreDNS Zone File Generator', () => {
  it('generates valid zone file with all record types', () => {
    const zone = { id: '1', name: 'example.com', status: 'Active' };
    const records = [
      { type: 'A', name: '@', content: '192.0.2.1', ttl: '300', proxied: false },
      { type: 'CNAME', name: 'www', content: 'example.com', ttl: '300', proxied: true },
    ];
    
    const output = generateZoneFile(zone, records, defaultOptions);
    
    expect(output).toContain('$ORIGIN example.com.');
    expect(output).toContain('@ IN A 192.0.2.1');
    expect(output).toContain('www IN CNAME example.com');
  });
});
```

### 6.2 Integration Tests

```typescript
// tests/integration/coredns-backend.test.ts
describe('CoreDNS Backend Integration', () => {
  let backend: DnsBackend;
  let corednsProcess: ChildProcess;
  
  beforeAll(async () => {
    // Start test CoreDNS instance
    corednsProcess = spawn('coredns', ['-conf', testCorefile]);
    await waitForPort(8053);
    
    backend = await createBackend({
      type: 'coredns',
      id: 'test-coredns',
      name: 'Test CoreDNS',
      enabled: true,
      priority: 1,
      coredns: testConfig,
    });
  });
  
  it('creates zone and records', async () => {
    const zone = await backend.createZone(userId, { name: 'test.com' });
    const record = await backend.createRecord(userId, zone.id, {
      type: 'A', name: '@', content: '192.0.2.1', ttl: '300', proxied: false
    });
    
    expect(record).toBeDefined();
    
    // Verify zone file was created
    const zoneFile = readFileSync(`/etc/coredns/zones/test.com.db`, 'utf-8');
    expect(zoneFile).toContain('@ IN A 192.0.2.1');
  });
});
```

### 6.3 E2E Tests

```typescript
// tests/e2e/dns-backend-switching.test.ts
test('user can switch DNS backend and manage records', async ({ page }) => {
  // Login and navigate to settings
  await page.goto('/settings');
  
  // Switch to CoreDNS
  await page.selectOption('[data-testid=backend-select]', 'coredns');
  await page.fill('[data-testid=coredns-reload-url]', 'http://localhost:8053');
  await page.click('[data-testid=test-connection]');
  await expect(page.locator('[data-testid=connection-status]')).toContainText('Connected');
  
  // Save settings
  await page.click('[data-testid=save-settings]');
  
  // Navigate to DNS page
  await page.goto('/dns');
  
  // Add a record
  await page.click('[data-testid=add-record]');
  await page.fill('[data-testid=record-name]', 'test');
  await page.fill('[data-testid=record-content]', '192.0.2.100');
  await page.click('[data-testid=save-record]');
  
  // Verify record appears
  await expect(page.locator('[data-testid=record-test]')).toBeVisible();
});
```

---

## Configuration Files

### 6.1 CoreDNS Example Configuration

**docker-compose.yml (for local development):**
```yaml
services:
  coredns:
    image: coredns/coredns:latest
    ports:
      - "53:53/udp"
      - "53:53/tcp"
      - "8053:8053"   # Reload API
      - "9153:9153"   # Prometheus metrics
    volumes:
      - ./coredns/Corefile:/etc/coredns/Corefile
      - ./coredns/zones:/etc/coredns/zones
    command: -conf /etc/coredns/Corefile
    healthcheck:
      test: ["CMD", "coredns", "-health"]
      interval: 10s
      timeout: 5s
      retries: 3
```

**Corefile:**
```corefile
. {
    # Dynamic zones managed by Astrolabe
    zone example.com {
        file /etc/coredns/zones/example.com.db
        reload 5s
    }
    
    # Reload API for Astrolabe integration
    reload {
        endpoint :8053
        allow 127.0.0.1/32
        allow 172.17.0.0/16  # Docker network
    }
    
    # Prometheus metrics
    prometheus :9153
    
    # Logging
    log
    errors
    
    # Health check
    health :8080
    
    # Forward upstream queries
    forward . 1.1.1.1 8.8.8.8
    cache 30
}
```

### 6.2 DNSmasq Example Configuration

**docker-compose.yml:**
```yaml
services:
  dnsmasq:
    image: jpillora/dnsmasq:latest
    ports:
      - "53:53/udp"
      - "53:53/tcp"
      - "8080:8080"   # HTTP API
    volumes:
      - ./dnsmasq/dnsmasq.conf:/etc/dnsmasq.conf
      - ./dnsmasq/dnsmasq.d:/etc/dnsmasq.d
    cap_add:
      - NET_ADMIN
    command: --user=root --no-daemon
```

**dnsmasq.conf:**
```conf
# Main configuration
conf-dir=/etc/dnsmasq.d/,*.conf

# HTTP API (requires dnsmasq 2.86+)
http-port=8080
http-user=astrolabe
http-password=${DNSMASQ_API_PASSWORD}

# Logging
log-queries
log-facility=/var/log/dnsmasq.log

# Upstream DNS
server=1.1.1.1
server=8.8.8.8
cache-size=1000
```

---

## Implementation Timeline

| Phase | Tasks | Estimated Effort |
|-------|-------|------------------|
| **Phase 1: CoreDNS Backend** | Backend abstraction layer, CoreDNS config management, zone file generator, reload client, tests | 3-4 days |
| **Phase 2: DNSmasq Backend** | DNSmasq config management, HTTP/DBus client, zone file generator, SIGHUP fallback, tests | 2-3 days |
| **Phase 3: Settings UI** | Backend selector, configuration forms, connection testing, status indicators | 2 days |
| **Phase 4: Migration & Sync** | SQLite → backend sync, write-through implementation, conflict resolution | 2 days |
| **Phase 5: Testing & Polish** | Unit/integration/E2E tests, documentation, example configs | 2 days |
| **Total** | | **11-13 days** |

---

## Security Considerations

1. **Authentication & Authorization**
   - CoreDNS reload API: Restrict to localhost/Astrolabe IP via `allow` directive
   - DNSmasq HTTP API: Use strong Basic Auth credentials
   - Store credentials in environment variables, never in code

2. **Input Validation**
   - Validate all DNS record inputs (name, content, type, TTL)
   - Sanitize zone file generation to prevent injection
   - Limit zone/record counts per user

3. **Network Security**
   - Run DNS backends on private networks
   - Use TLS for API communication in production
   - Implement rate limiting on reload endpoints

4. **Audit Trail**
   - Log all DNS changes in SQLite (even with external backend)
   - Track which user made each change
   - Implement change history API

---

## Future Enhancements

1. **Multi-backend Support**: Run multiple backends simultaneously with zone-level routing
2. **GitOps Integration**: Sync zone files to Git repository for version control
3. **DNSSEC Support**: Automatic key management and signing
4. **Advanced Load Balancing**: Weighted records, geo-routing, health checks
5. **API Token Scoping**: Per-backend, per-zone API tokens
6. **Webhook Notifications**: Notify external systems on DNS changes

---

## Appendix: Record Type Mapping

| Astrolabe Type | CoreDNS (Zone File) | DNSmasq (dnsmasq.conf) |
|----------------|---------------------|------------------------|
| A | `name IN A ipv4` | `address=/name/ipv4` |
| AAAA | `name IN AAAA ipv6` | `address=/name/ipv6` |
| CNAME | `name IN CNAME target` | `cname=name,target` |
| MX | `name IN MX priority target` | `mx-host=name,target,priority` |
| TXT | `name IN TXT "text"` | `txt-record=name,"text"` |
| NS | `name IN NS target` | Limited support |

---

*Document Version: 1.0*  
*Last Updated: 2026-08-14*  
*Project: Astrolabe*