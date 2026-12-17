# Sedra (سيدرا)

Sedra is an AI-operable, multi-brand business and commerce platform built on
[Medusa](https://github.com/medusajs/medusa) (MIT). This repository is a genuine
fork of `medusajs/medusa`. Upstream code is untouched; everything Sedra-specific
lives under `foulad/` and `.github/workflows/foulad-*.yml`.

> Status: **development / demonstration**. It is deployed and tested, but it is not
> production-ready. See [docs/production-readiness.md](docs/production-readiness.md).

## Live development environment

| Component | URL | Hosting |
| --- | --- | --- |
| Commerce API + Medusa Admin | https://api.sedra.one (admin at `/app`) | Railway, Amsterdam |
| Agent API (OpenAPI 3.1, released operations only) | https://api.sedra.one/sedra/openapi | Railway |
| MCP gateway | https://mcp.sedra.one (also /mcp for existing connections) | Cloudflare Workers |
| Foulad Store (demo, English) | https://foulad.sedra.one | Cloudflare Workers |
| Midad Store (demo, Arabic) | https://midad.sedra.one | Cloudflare Workers |
| Foulad Market (demo marketplace) | https://market.sedra.one | Cloudflare Workers |
| Media (R2) | https://media.sedra.one | Cloudflare Workers + R2 |

All data is demonstration data. Payments use the Foulad sandbox provider (no real money).

## Layout

```
foulad/
  apps/backend        Medusa 2.23.1 application + Foulad modules (Railway)
  apps/mcp-gateway    Remote MCP server, OAuth 2.1 (Cloudflare Workers)
  apps/storefront     Multi-brand storefront foundation (Cloudflare Workers)
  apps/media          Read-only R2 media delivery (Cloudflare Workers)
  apps/backup-ingest  Write-only encrypted backup sink (Cloudflare Workers + R2)
  tools/e2e           Black-box acceptance suite (48 checks)
  tools/backup        Backup decryption and restore
  tools/media         Demo artwork generator
  infra/              Local development dependencies (Docker Compose)
  docs/               Architecture, security, runbooks, ADRs, reports
```

## Quick start (local)

```bash
docker compose -f foulad/infra/docker-compose.dev.yml up -d
cd foulad/apps/backend && npm ci && npx medusa db:migrate && npm run seed:demo && npm run dev
```

Then see [docs/local-development.md](docs/local-development.md).

## Documentation

- [Architecture](docs/architecture.md) · [Tenant isolation](docs/tenant-isolation.md) · [Security model](docs/security.md)
- [AI administration and MCP](docs/mcp.md) · [MCP tool catalog](docs/mcp-tool-catalog.md) · [Agentic commerce standards](docs/agentic-commerce.md)
- [Storefront and themes](docs/storefront.md) · [Payments](docs/payments.md) · [Authentication](docs/identity.md)
- [iOS app API](docs/app-api.md) · [iOS integration guide](docs/ios-integration.md) · [Marketplace](docs/marketplace.md)
- [Devices / Foulad ATM](docs/devices.md) · [Mobile apps and FluxStore](docs/mobile.md) · [Business OS modules](docs/business-os.md)
- [Database](docs/database.md) · [Environment variables](docs/environment.md) · [API](docs/api.md)
- [Deployment](docs/deployment.md) · [Operational runbook](docs/runbook.md) · [Upstream sync](docs/upstream-sync.md)
- [Railway free features & observability](docs/railway-observability.md) · [Cost report](docs/cost-report.md) · [Performance benchmarks](docs/performance.md) · [Test results](docs/test-results.md) · [Production capability registry](docs/capability-matrix.md)
- [Naming (Sedra)](docs/naming.md) · [Production readiness](docs/production-readiness.md) · [Known limitations](docs/limitations.md) · [ADRs](docs/adr/)

## License

Sedra code under `foulad/` is MIT. This is a fork of Medusa: the upstream `/LICENSE` (MIT,
Copyright (c) 2021 Medusajs) and `/ENTERPRISE-LICENSE.md` are kept unmodified, and
[`NOTICE`](NOTICE) records the attribution. Upstream Medusa is MIT except the Enterprise
Edition materials listed in `/ENTERPRISE-LICENSE.md` (RBAC, OIDC auth, audit
modules), which Sedra **does not use or derive from**.
