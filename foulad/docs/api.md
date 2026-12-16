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

`GET /store/sedra/tenant` (additive: `cache_version` is computed only with `?stamp=1`, `null` otherwise; no per-IP limit without it, only a per-publishable-key ceiling of 3000 a minute) · `GET /store/sedra/storefront-state` (additive: the live publication, suspension and commercial state, read by the storefront Worker once per page view whatever the HTML cache flag: `{ state: { state: live|unpublished|never_published, cache_version|null, live_version } }` (public: no lock state, no `can_transact`; `live_version` is an HMAC under a server secret), never cached (`Cache-Control: no-store`), `?stamp=0` skips the stamp (`cache_version` null), 403 for a suspended business, 503 `unavailable` with reason `storefront_state_timeout`, `storefront_state_busy` or `storefront_state_unconfigured` (production without `APP_JWT_SECRET`/`JWT_SECRET`; fail closed), no per-IP limit; also at `/store/foulad/storefront-state`) · `GET /store/sedra/categories` · `GET /store/sedra/search?q=&category_id=` (additive, D16: one page of ids of the business's published products matching `q` in Arabic or English, best first; `limit` 1..200 (default 100), `offset`; `{ product_ids, count, limit, offset, has_more, truncated }`; 429 `rate_limited` above 120 requests a minute per business and address; also at `/store/foulad/search`) ·
`GET /store/sedra/orders` (customer) · `POST /store/sedra/customers/link` (customer) ·
`GET /store/sedra/carts/{id}/checkout-policy` (checkout authentication policy of the cart; read before
collecting checkout details, see [ADR 0016](adr/0016-checkout-authentication-policy.md))

Health: `GET /health` (liveness) · `GET /sedra/health` (database, jobs, memory, version).
