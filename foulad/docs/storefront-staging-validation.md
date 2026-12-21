# Storefront gate: owner conditions, cart completion channels and staging validation (PR 365)

Status: the Worker is NOT deployed and `HTML_CACHE` stays unset. Deploying the Worker needs the owner's separate approval after the staging run below is recorded. Core deploys alone first.

## 1. Owner conditions (2026-12-16) mapped to code and tests

| Condition | Satisfied by | Evidence |
| --- | --- | --- |
| Suspension and unpublishing override cached content | The Worker makes one live gate read per page render, independent of `HTML_CACHE` (`apps/storefront/src/publication-gate.ts`); Core answers from live state (`storefront-state.ts`) | `publication-gate.test.mjs`: "a primed cache never overrides the gate", "unpublished: every page render is the store-offline 503 in every cache mode" |
| Checkout, payment, price, inventory and commercial eligibility stay authoritatively validated | Cart completion runs `assertCartMayComplete` and the other guards in the `completeCartWorkflow` validate hook on every completion path (`workflows/hooks/complete-cart-guards.ts`); cached content never feeds checkout | `complete-cart-guards.unit.spec.ts`, `commercial-cart-guard-suspension.unit.spec.ts`, `never-published-completion.unit.spec.ts` |
| Unknown publication or commercial status fails closed | Gate: any unreadable, malformed, unknown or timed-out answer is the store-offline 503. Core: `assertStorePublished` refuses every state but `live`; a failed read throws | `publication-gate.test.mjs` "unknown or unreadable publication state fails closed"; `website-unpublish.unit.spec.ts` "fails closed" |
| Excess concurrency gives controlled failures without exhausting the DB pool | At most 64 concurrent state computations per Core process, 1.5 s limit; both answer 503 `unavailable` (`storefront_state_busy`, `storefront_state_timeout`) and the Worker fails closed | `storefront-state.unit.spec.ts`; local bench rows B5 "gate cost at 1/16/64" and the 64-computation cap (`storefront-state-load.spec.ts`, PR comment of 2026-12-16); staging rows below |
| Shoppers sharing an IP are not disproportionately blocked | The gate and the live tenant read have no per-IP limit; only unsigned reads count toward a ceiling and signed shopper reads are exempt | `storefront.md` "No per-IP limit on live tenant reads"; bench rows "shared-IP reads signed and unsigned"; staging row 3 |
| Staging load test completed before any Worker deployment, recording latency percentiles, error rates, CPU and DB pool use | Section 3 | Filled by the staging run; the Worker deploy is blocked until it is attached to this PR |

## 2. Channels that complete a Store API cart, and what the never-published rule (N5) does to each

Every completion, whatever the entry point, passes the `completeCartWorkflow` validate hook, which calls `assertCartMayComplete` and so `assertCartStoreOnline`. The HTTP routes add the middleware chain in front (`api/middlewares.ts`: `commercialCartGuard` and the others).

| Channel | Entry | Never-published storefront | Evidence |
| --- | --- | --- | --- |
| Public storefront checkout (Worker) | `POST /store/carts/:id/complete` | Refused: generic 403 `business_not_commercially_active` | `never-published-completion.unit.spec.ts` |
| Payment session start | `POST /store/payment-collections/:id/payment-sessions` | Refused (same middleware) | `commercial-cart-guard-suspension.unit.spec.ts` |
| Payment webhook completion | `processPaymentWorkflow` then `completeCartAfterPaymentStep` | Refused for an unpaid cart; a cart whose gateway payment was captured or authorized still completes (no charge without an order) | `never-published-completion.unit.spec.ts` |
| Server-side completion | `completeCartWorkflow` run by Core code | Same hook, same rule | hook wiring: `complete-cart-guards.unit.spec.ts` |
| Vending machine and device sales | `devices.ts` runs `completeCartWorkflow` for a cart with a vend transaction | Exempt by design (a vend transaction exists); unchanged | `website-unpublish.unit.spec.ts`, `never-published-completion.unit.spec.ts` |
| Marketplace cart | Cart in the marketplace's sales channel | Judged by the marketplace's own publication, not the sellers listed | `website-unpublish.unit.spec.ts`, `never-published-completion.unit.spec.ts` |
| Staff-recorded orders and bookings | `orders.create`, booking engine, app and MCP channels | Not Store API carts; not applied, by design | `website-availability.ts` header |
| Test businesses (`qa-` handle, `settings.test_business`) | Any of the above | Exempt, so QA and preview checkout keep working | `website-unpublish.unit.spec.ts` "test businesses keep working unpublished"; `never-published-completion.unit.spec.ts` |

## 3. Staging runbook (to run before any Worker deployment)

Who: the Core engineer runs the load steps against staging; Mac Guardian provides the Railway read access and confirms the environment values (counts and presence only, never secret values); the owner approves the Worker deployment afterwards. No production system is touched.

Preconditions (Mac Guardian confirms, by presence and length only): `SEDRA_STOREFRONT_IP_SECRET` (32+ characters) identical on staging Core and the staging Worker, `NODE_ENV=production`, `APP_JWT_SECRET`/`JWT_SECRET` set, `HTML_CACHE` unset on Core and on the staging Worker. Staging uses synthetic businesses only, QA data, sandbox providers.

Steps (record each result in a table attached to this PR; the numbers below are placeholders to fill, not claims):

1. Idle baseline, 10 minutes: Core CPU, Postgres connections in use, pool wait.
2. Replay a page-view mix (home, products, product, cart, checkout) at 20 and then 50 page views a second across 8 businesses with the gate on. Record `core_ms` and `calls` from the `storefront.request` log, gate p50/p95/p99 seen from the Worker, error rate by status, count of `storefront_state_timeout` and `storefront_state_busy` (expected 0), Core CPU and pool use per page view.
3. Shared address: Workers signing the IP, 200 simulated shoppers on one address checking out; expect no 429 on `/store/sedra/tenant`.
4. Control: the same replay on the previous Worker (no gate) for the per-page-view increase.
5. Staleness checks on staging: unpublish and suspend a synthetic business and confirm the next page request is the store-offline 503; confirm an unpublished or never-published public checkout is refused.

Accept when: gate p95 is well under its 2 s limit, zero timeout or busy answers at expected peak, pool use leaves headroom (no wait), no 429 for the shared address, error rate at baseline.

Rollback: Core is deployed alone first and `GET /store/sedra/storefront-state?stamp=0` must be 200 without `can_transact`. The Worker deploy uses the protected deploy; rollback is the previous Worker version through the Cloudflare rollback (or redeploy of the previous commit). The never-published rule is server side in Core and is reverted by reverting its commit; no data migration is involved.

Not covered by the local bench and therefore decided by this staging run: Core CPU under real traffic, pool use per page view, Worker-to-Core latency.
