# Architecture

Sedra keeps Medusa as the commerce engine and adds a thin, protocol-neutral
**capability layer** that any authorized AI assistant, integration, device or
human can use. Business logic is never duplicated: every write goes through a
Medusa core workflow.

```mermaid
flowchart LR
  subgraph Clients
    AI[AI assistants<br/>Claude, ChatGPT, local models]
    Shop[Shoppers]
    Staff[Platform + merchant staff]
    ATM[Foulad ATM devices]
    Apps[Mobile apps]
  end
  subgraph Cloudflare["Cloudflare (edge, Workers Paid)"]
    MCP[MCP gateway<br/>OAuth 2.1, rate limit]
    SF1[Foulad Store Worker]
    SF2[Midad Store Worker]
    MEDIA[Media Worker]
    BK[Backup ingest Worker]
    R2[(R2: media, backups)]
    KV[(KV: OAuth grants)]
  end
  subgraph Railway["Railway, Amsterdam (private network)"]
    API[Medusa API + worker<br/>shared mode]
    PG[(PostgreSQL 18)]
    RD[(Redis)]
  end
  AI -- MCP Streamable HTTP --> MCP
  MCP -- Agent API --> API
  Shop --> SF1 & SF2
  SF1 & SF2 -- Store API + publishable key --> API
  Staff -- Medusa Admin + Sedra page --> API
  ATM -- Device API --> API
  Apps -- Store API --> API
  SF1 & SF2 --> MEDIA --> R2
  API -- nightly encrypted dump --> BK --> R2
  MCP --- KV
  API --- PG & RD
```

## Layers

| Layer | What | Where |
| --- | --- | --- |
| Commerce engine | Products, pricing, carts, orders, payments, fulfillment, inventory, promotions, customers | Medusa 2.23.1 modules (unmodified) |
| Foulad modules | `foulad_tenant`, `foulad_agent_governance`, `foulad_device`, `foulad-sandbox` payment providerr | `apps/backend/src/modules` |
| Module links | Tenant ↔ sales channel, stock location, product, category, customer, promotion, publishable key | `apps/backend/src/links` |
| Capability layer | Registry of typed business capabilities + one governed pipeline (authz, tenant, validation, idempotency, dry-run, approval, audit) | `apps/backend/src/lib/foulad` |
| Protocol adapters | REST Agent API + OpenAPI, MCP gateway, admin UI, device API | `src/api/foulad/*`, `apps/mcp-gateway` |
| Channels | Storefront Workers, devices, mobile apps | `apps/storefront`, device API |

## Request flow: AI tool call

```mermaid
sequenceDiagram
  participant C as Claude (any MCP client)
  participant G as MCP gateway (Worker)
  participant A as Agent API (Medusa)
  participant P as Capability pipeline
  participant W as Medusa workflow
  C->>G: tools/call catalog_products_create (OAuth token)
  G->>G: verify token, rate limit, map tool -> capability
  G->>A: POST /sedra/agent/invoke/catalog.products.create (Foulad credential)
  A->>P: actor, tenant, input, idempotency_key
  P->>P: scope? role in tenant? valid input? replay? dry-run? sensitive?
  P->>W: createProductsWorkflow + tenant links + inventory levels
  P->>P: audit log (redacted) + idempotency record
  P-->>C: { ok, data, meta.audit_id, untrusted_content notice }
```

## Principles applied

- **Headless and API-first:** storefronts, devices and AI use public APIs only.
- **MCP-first, MCP-independent:** capabilities are defined once in a neutral registry, and MCP, REST/OpenAPI and future protocols are adapters.
- **Bring your own AI, zero additional spending:** merchants can operate Sedra with their own assistant, and no paid model service is added. Sedra product intelligence may use only the Claude API credits included in the existing subscription, behind a provider interface, with usage accounting, ceilings and automatic suspension before the credits run out ([ADR 0012](adr/0012-ai-inference-zero-additional-spend.md), [ADR 0013](adr/0013-native-ai-execution-and-living-office.md)).
- **Human-governed automation:** sensitive capabilities only create approval requests.
- **Upstream compatible:** no files under `packages/` are modified; see [upstream-sync.md](upstream-sync.md).
- **Cloudflare-first where it fits:** edge frontends, MCP, media, backups. PostgreSQL and Medusa stay on Railway.
- **Portable:** a standard container (Dockerfile) plus Postgres and Redis. Workers can be replaced by any Node host.
