# Astrolabe

A DNS & edge control-plane dashboard — zones, DNS records, TLS certificates, team access, and settings. Built with [SolidStart](https://start.solidjs.com/) (SolidJS SSR) and Tailwind CSS v4, using a neomorphic design system.

This is a from-scratch SolidJS remake of a React/Loveable prototype ([nebula-domain-guard](https://github.com/mazoochian/nebula-domain-guard)) — same product concept, idiomatic Solid architecture underneath. Authentication, account settings, zones, DNS records, TLS certificates, members, and API-token metadata are persisted in SQLite behind SolidStart server API routes. Traffic analytics use Prometheus when configured and retain the existing demo data as an unconfigured fallback.

## Prerequisites

- Node.js 22.5+ (uses the built-in SQLite module)
- npm

## Setup

```bash
npm install
```

## Development

```bash
npm run dev
```

Starts the dev server at [http://localhost:3000](http://localhost:3000) with hot module reloading.

The demo login defaults to:

```text
Email: nadia@astrolabe.io
Password: astrolabe-demo-2026
```

On first startup, these credentials seed a SQLite user record with a scrypt-hashed
password. Override them with `ASTROLABE_DEMO_EMAIL` and
`ASTROLABE_DEMO_PASSWORD`. Configure the database location with
`ASTROLABE_DATABASE_PATH` (defaults to `data/astrolabe.db`) and always set a
strong, private `ASTROLABE_SESSION_SECRET` in production. Set a separate strong
`ASTROLABE_CONFIG_SECRET` before saving backend credentials; Astrolabe uses it
to encrypt sensitive backend configuration at rest and refuses to persist
secrets when it is missing. Keep both secrets stable across restarts and do not
commit them.

Filesystem-backed DNS adapters use administrator-owned roots. Set the absolute
paths `ASTROLABE_COREDNS_ROOT` and `ASTROLABE_DNSMASQ_ROOT` in production; they
default to `coredns/` and `dnsmasq/` beside the Astrolabe database for local
development. Backend settings such as `configDir`, `zonesDir`, and
`mainConfigPath` are paths relative to a hashed per-user namespace under the
corresponding root. Astrolabe creates the roots and namespaces as needed and
rejects absolute paths, traversal, and symlink escapes.

For CoreDNS, add one stable import to the operator-managed Corefile. With
`ASTROLABE_COREDNS_ROOT=/srv/astrolabe/coredns` and the logical `configDir`
left as `config`, the import is:

```corefile
import /srv/astrolabe/coredns/*/config/*.server
```

In general the glob is
`$ASTROLABE_COREDNS_ROOT/*/<configDir>/*.server`. Astrolabe creates and removes
the generated per-zone `.server` snippets; each snippet loads the corresponding
zone file and polls it for record updates. The administrator root must be an
absolute path without whitespace or Corefile metacharacters. If the configured
control URL is used for explicit reloads after zone additions or removals, the
operator must provide a local or private endpoint that is reachable from the
Astrolabe process. The repository `docker-compose.yml` is only a development
scaffold and is not wired as this complete CoreDNS deployment; full container
mounts, Corefile imports, and control-endpoint networking remain operator
configuration.

To connect dashboard statistics without adding an analytics database to
Astrolabe, enable CoreDNS's `prometheus` plugin and configure Prometheus to
scrape the CoreDNS endpoint (normally `127.0.0.1:9153`). Then set
`PROMETHEUS_URL` to the Prometheus server, for example
`http://127.0.0.1:9090`. Prometheus owns metrics retention; Astrolabe only sends
authenticated, server-generated, zone-scoped PromQL queries to its HTTP API.

> Architecture note: connecting Astrolabe to Prometheus is preferred over
> scraping CoreDNS directly. Prometheus provides the historical retention and
> range queries required by dashboard charts without introducing a second
> database inside the frontend application.

## Production build

```bash
npm run build
npm run start
```

`build` outputs a server bundle to `.output/`; `start` runs that build with a Node server (Nitro `node-server` preset).

## Linting & formatting

```bash
npm test         # Node test runner (session and authentication coverage)
npm run lint     # ESLint (flat config, solid + typescript-eslint rules)
npm run typecheck # TypeScript validation without emitting files
npm run format    # Prettier, writes in place
```

GitHub Actions runs the test, lint, typecheck, and production-build checks for
every pull request and every push to `main`.

## Project structure

```
src/
  app.tsx                Router root: MetaProvider, ThemeProvider, FileRoutes
  entry-client.tsx        Client hydration entry
  entry-server.tsx        SSR document shell
  styles.css               Tailwind v4 theme tokens + neomorphic design utilities
  routes/
    index.tsx              Login screen (/)
    api/
      login.ts               Login and session-check endpoint
      logout.ts              Session termination endpoint
      zones.ts               Authenticated zone listing
      dns.ts                 Authenticated DNS record CRUD
      tls.ts                 Authenticated certificate listing and issuance
      access.ts              Authenticated member and API-token management
      settings.ts            Authenticated profile and preference management
      dashboard.ts           Authenticated Prometheus metrics adapter
    (app).tsx               Shared shell layout (sidebar + content) for the routes below
    (app)/
      dashboard.tsx          Zone overview (/dashboard)
      dns.tsx                 DNS records (/dns)
      tls.tsx                 TLS / SSL certificates (/tls)
      access.tsx              Team members & API tokens (/access)
      settings.tsx            Account & appearance settings (/settings)
  components/
    app-sidebar.tsx         Nav, active zone, theme toggle
    page-header.tsx          Page title/subtitle/action bar
    theme-provider.tsx       Light/dark theme context (single source of truth)
    charts.tsx                Hand-rolled SVG charts (traffic, response mix, latency)
    ui/                      Shared primitives: Button, Card, Input
  lib/
    mock-data.ts             All mock data + types (zones, DNS records, certs, members, tokens)
    session.ts               Server-side credential checks and signed session tokens
    control-plane-store.ts    SQLite zones and DNS records
    domain.ts                 Shared zone and DNS record types
    user-store.ts            SQLite users and scrypt password verification
    utils.ts                  `cn()` class-merging helper
```

Routes under `(app)/` are grouped by [SolidStart's route-group convention](https://docs.solidjs.com/solid-router/reference/data-apis/route-definition) — the `(app)` folder name doesn't appear in the URL, and `(app).tsx` supplies the shared sidebar layout via `props.children`.

## Notes

- Application routes verify the HTTP-only session on the server before rendering.
- Theme preference persists to `localStorage` under the `astrolabe-theme` key.
