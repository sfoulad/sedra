# API documentation

> **Public developer docs:** https://developers.sedra.one (repo `sfoulad/sedra-developers-by-foulad`).
> Only operations in that repo's `specs/allowlist.json` are published. When you add or change a capability
> or a public route here, its daily `sync-specs` workflow opens a PR there; new operations stay unpublished
> until a reviewer adds them to the allowlist. Keep changes backward compatible or add a changelog entry there.


| API | Base | Auth | Reference |
| --- | --- | --- | --- |
| Sedra Agent API | `/sedra/agent` | `Bearer sdr_ai_…` / `sdr_int_…` | [OpenAPI 3.1 (live)](https://api.sedra.one/sedra/openapi), [tool catalog](mcp-tool-catalog.md) |
| Foulad admin API | `/admin/foulad` | Medusa admin session/JWT | Below |
| Foulad store API | `/store/foulad` | Publishable key (+ customer JWT where noted) | Below |
| Device API | `/sedra/devices` | Device token + timestamp + nonce | [devices.md](devices.md) |
| Medusa Store / Admin API | `/store`, `/admin` | Medusa | https://docs.medusajs.com/api/store, https://docs.medusajs.com/api/admin (Admin: platform admins only) |
| MCP | gateway `/mcp` | OAuth 2.1 or Bearer credential | [mcp.md](mcp.md) |

## Agent invoke envelope

`POST /sedra/agent/invoke/{capability}`
```json
{ "tenant": "foulad-store", "input": { }, "idempotency_key": "…", "dry_run": false, "reason": "…" }
```
Response:
```json
{ "ok": true, "status": "success|dry_run|pending_approval|replayed|error", "capability": "…",
  "tenant_id": "ten_…", "data": { }, "approval_id": "apr_…",
  "error": { "code": "tenant_forbidden", "message": "…", "details": { } },
  "meta": { "audit_id": "aud_…", "request_id": "req_…", "untrusted_content": true } }
```
HTTP: 200 success/dry-run/replay, 202 pending approval, 400 invalid, 401, 403 forbidden/tenant_forbidden/not_a_member, 404, 409 conflict/idempotency, 429.

### Request reason and the reason kept with a record (additive, 2026-12-27)

`reason` at the top of the envelope is the request reason: why an assistant proposes a sensitive change, stored on the approval
request and shown to the person who decides. Some capabilities also take their own reason inside `input` (a cancellation
reason, a reversal reason, ...), which is kept with the record. They are separate fields and neither fills the other.

The MCP gateway keeps `tenant`, `idempotency_key`, `dry_run` and `reason` for itself, so a capability whose input key has one of
those names declares an alias, published in the capability descriptor as `input_aliases` (`{ "cancellation_reason": "reason" }`).
Core renames the alias to the key before validation, on every channel (agent, app, MCP, approvals, office recommendations). The
key itself stays accepted wherever it was accepted; sending both with different values is refused (400 `invalid_input`,
`details.reason: input_alias_conflict`). The MCP tool offers the alias only. A key that the gateway carries itself
(`finance.opening_receivables.import` `dry_run`) is published as `gateway_inputs`. A test (`mcp-gateway-input-contract`) checks
every capability offered over MCP against this rule, so a new capability cannot declare a reserved key without a mapping.

**Merchant View.** App requests may send `X-Sedra-Context: merchant` (or `?context=merchant`). Authorization then uses only the caller's membership in the business (role and vendor seat): platform-admin powers are dropped, a caller without a membership gets 403 `not_a_member`, `/experience` returns the membership role with `context: "merchant"`, and audit rows record the channel as `app.merchant`.

## Foulad admin routes

| Method & path | Who | Purpose |
| --- | --- | --- |
| `GET /admin/foulad/overview` | any admin user | Businesses visible to the user, sales, stock, approvals, devices, audit, jobs, health |
| `GET/POST /admin/foulad/tenants` | GET: members; POST: platform admin | List / provision a business |
| `GET/POST /admin/foulad/api-clients`, `POST …/:id/revoke` | tenant owners | Issue/revoke AI and integration credentials |
| `GET /admin/foulad/approvals`, `POST …/:id/decide` | managers+ | Review and decide sensitive operations |
| `GET /admin/foulad/audit` | managers+ | Audit log |
| `POST /admin/foulad/invoke/:capability` | admin users | Humans use the same capabilities |
| `POST /admin/foulad/devices` | tenant owner | Register a machine (token shown once) |
| `POST /admin/foulad/backups/run` | platform admin | On-demand encrypted backup |

## Foulad store routes

`GET /store/sedra/tenant` · `GET /store/sedra/categories` · `GET /store/sedra/search?q=&category_id=` (additive, D16: one page of ids of the business's published products matching `q` in Arabic or English, best first; `limit` 1..200 (default 100), `offset`; `{ product_ids, count, limit, offset, has_more, truncated }`; 429 `rate_limited` above 120 requests a minute per business and address; also at `/store/foulad/search`) ·
`GET /store/sedra/orders` (customer) · `POST /store/sedra/customers/link` (customer) ·
`GET /store/sedra/carts/{id}/checkout-policy` (checkout authentication policy of the cart; read before
collecting checkout details, see [ADR 0016](adr/0016-checkout-authentication-policy.md))

Health: `GET /health` (liveness) · `GET /sedra/health` (database, jobs, memory, version).
