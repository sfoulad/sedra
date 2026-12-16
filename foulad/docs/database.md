# Database architecture

PostgreSQL 18 on Railway (Amsterdam), private network only. Medusa owns its
schema (one set of tables per module, migrations shipped with Medusa). Foulad adds:

| Table | Module | Purpose |
| --- | --- | --- |
| `foulad_tenant` | tenant | Business: handle, status, currency, locales, timezone, domains, theme, content, settings |
| `foulad_tenant_member` | tenant | (tenant, actor_type, actor_id) → role; unique |
| `foulad_platform_admin` | tenant | Users allowed to use the core Admin API |
| `foulad_api_client` | tenant | Machine identities: `key_prefix` (unique), `key_hash`, scopes, status, expiry |
| `foulad_audit_log` | agent_governance | Every capability call: actor, tenant, capability, class, status, redacted input, result summary, duration |
| `foulad_approval_request` | agent_governance | Sensitive operations awaiting human decision |
| `foulad_idempotency_record` | agent_governance | (actor, key) → request hash + stored response; unique; 7-day retention job |
| `foulad_job_run` | agent_governance | Background job heartbeats |
| `foulad_device`, `foulad_device_event`, `foulad_vend_transaction` | device | Machines, immutable events (unique nonce per device), vend lifecycle |
| `foulad_erp_business`, `foulad_erp_outbox` | erp | ERP business id and provisioning state per business; durable Core to ERP financial event outbox (ADR 0021) |
| `foulad_tenant_foulad_tenant_*` | links | Tenant ↔ sales_channel / stock_location / product / product_category / customer / promotion / api_key |

Migrations are generated with `npx medusa db:generate <module>` (never hand-written)
and applied by `medusa db:migrate` at container start (idempotent). Links are synced
by the same command.

Transactions: all commerce writes run inside Medusa workflows (compensating
rollback). Foulad writes that span modules (e.g. product + tenant link + inventory
levels) run sequentially after the core workflow succeeds; partial failure leaves
a product without a tenant link, which is invisible to every tenant (fail-closed).
A dedicated Foulad workflow that wraps these steps with compensation is planned.

Connection pool: `DB_POOL_MAX=5` in production (small instance, Railway Postgres).
