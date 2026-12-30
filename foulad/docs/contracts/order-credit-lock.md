# Order credit lock

Status: implemented, no activation flag (it is a correctness fix; all production activation flags stay OFF). Owner directive 2026-12-22:
close the remaining concurrent-credit race with one per-order financial lock shared by every credit path.

Code: `foulad/apps/backend/src/lib/foulad/order-credit-lock.ts` (`withOrderCreditLock`, `orderCreditKey`, `orderCreditKeys`).
Tests: `__tests__/order-credit-lock.unit.spec.ts` (helper) and `integration-tests/http/order-credit-concurrency.spec.ts` (real PostgreSQL).

## Two different caps

| Cap | Where it is read | Unit |
| --- | --- | --- |
| Money cap | per payment: captured minus refunded (`refundFitsRemaining`, exact minor units), pending external reservations (`external-refunds.ts`) | a payment |
| Invoice credit cap | per order: stored credit events of the order in the ERP outbox (`priorCreditedRefunds`, `creditHeld`, `creditWithinInvoice`: standalone refunds with `invoice_ref` + returns + a cancellation against the invoice total) | an order |

The money cap was already serialised per payment (`refund-lock.ts`, advisory key `sedra:refund:<payment id>`). The invoice credit cap
was read from the outbox and then written with no lock at all, so two credits of one order (two refunds of two payments, or a refund and a
cancellation or return) could each read the other's absence, each pass, and together credit more than the invoice. The tenant was never part
of any lock key.

## Mechanism

`pg_advisory_xact_lock(hashtextextended('sedra:order-credit:<tenant id>:<order id>', 0))`: transaction-scoped, cross-process (every backend
instance shares the database), released at commit or rollback (a crashed holder leaves nothing behind). Built on `withRefundLock`: one
dedicated connection and one holder slot per call, a 4 s bounded wait that ends in the retryable 409 `refund_in_progress` (nothing was
changed), at most `DB_POOL_MAX - 3` holders per process. The tenant id is in the key and the key is built in one function.

Lock order (fixed, so there is no deadlock): the order keys sorted by string, then the extra keys (`sedra:refund:<payment id>`, booking keys,
the payment key is also the capture lock) in the order given, all in ONE call on one connection. Reservation refunds (booking keys only) never take an order key. A call made while
the same async chain already holds a key joins it (no second connection waiting for the first). With a knex transaction as first argument
the keys are taken on that transaction (used by the release of held events).

The cap is re-read inside the lock and the write happens before the lock is released (the credit event is committed by its own statement
before `withOrderCreditLock` returns), so the next holder sees it.

## Credit paths: old lock and new lock

| Path | Code | Old lock | New lock |
| --- | --- | --- | --- |
| Gateway refund (approval) | `orders.refund`, `capabilities/orders.ts` -> `refundPaymentWorkflow` -> payment-gateways provider | `sedra:refund:<payment>` (advisory) | order credit lock, then the payment key |
| Offline refund of an order payment | `recordRefund`, `offline-payments.ts` | `sedra:refund:<payment>` | order credit lock, then the payment key |
| Offline refund of a reservation | `recordRefund` (booking) | `sedra:refund:booking:<id>` + process-local | unchanged (no order invoice) |
| Offline payment reversal | `reversePayment` (order) | `sedra:refund:<payment>` | order credit lock, then the payment key |
| External refund record (reserves) | `recordExternalRefund`, `external-refunds.ts` | `withLock("order:<id>")` of `offline-payments.ts`: a process-local promise map (NOT Redis, NOT `onboarding/kv`), no advisory lock, no per-payment lock | the same local lock, then the order credit lock; the provider lookup runs BEFORE the lock |
| External refund confirm/verify (creates the Medusa refund) | `confirmExternalRefund` / `apply` | same process-local lock only | same local lock, then the order credit lock |
| Order cancellation by a person | `orders.cancel`, `capabilities/orders-manage.ts` -> `cancelOrderWorkflow` (Medusa refunds what is captured) | none | order credit lock around the check and the cancel |
| Vending dispense failure cancel | `reportDispenseFailure`, `devices.ts` -> `cancelOrderWorkflow` | none | order credit lock |
| ERP credit event: `payment.refunded` | `emitPaymentRefunded` (subscriber and catch-up sweep) | none | order credit lock around the whole read-cap-and-enqueue loop |
| ERP credit event: `order.returned` | `emitOrderReturned` | none | order credit lock around `creditHeld` and the enqueue |
| ERP credit event: `order.cancelled` | `emitOrderCancelled` | none | order credit lock around `creditHeld` and the enqueue |
| Held-event release | `releaseHeldEvents` execute (`release-held.ts`) | rows `FOR UPDATE` | order credit locks of the bound rows' orders (sorted, on the release transaction) BEFORE the row locks, then the plan again |
| Customer return/cancel requests | `customer-requests.ts` (`orders.customer_requests.*`) | n/a | not a credit path: a request only changes the request's status; the credit follows through `orders.refund`, `orders.cancel` or a Medusa return, which are covered |
| Merchant confirmation of a customer return's receipt | `return-receipt.ts` (`orders.returns.confirm_receipt`, permission `orders.returns.receive`, people only) | order key (`orderCreditKey(tenant, order)`), the whole receipt (Medusa's begin, receive, dismiss and confirm workflows, the ledger entry) inside one hold | one receipt per return: a second receipt of received lines is `409 already_received` and creates no stock movement or credit; the credit note follows through `order.return_received` and `emitOrderReturned`, whose cap (`credit_exceeds_invoice`) is unchanged and runs under the same key |
| Reconciliation | `finance.reconciliation` | read only | read only |

Not covered (no order invoice, or outside this application's code): reservation (booking) refunds and cancellations (their own
`sedra:refund:booking:<id>` keys), subscription refunds (platform invoices, not an order), a credit made in a provider's own portal or by a
direct database write (recorded through `external-refunds.ts`, which takes the lock). Medusa's own order routes are covered since the
section "Medusa's own order mutation routes" below.

## Where two operations could each pass the cap (before)

1. `emitPaymentRefunded` for two refunds of one order: each read `priorCreditedRefunds` (outbox rows with `invoice_ref`) before either
   wrote its row; both enqueued as standalone credit notes. Same for the refund against `emitOrderCancelled`/`emitOrderReturned`:
   `isStandaloneRefund` and `creditHeld` read the outbox, then `enqueueErpEvent` wrote.
2. `recordExternalRefund` (reservation) and `apply` (refund workflow) were serialised only by a process-local map: two backend instances
   could both pass `refundable()`; the confirm also took no per-payment lock, so the sub-0.001 band Medusa's own guard lets through was open
   against `orders.refund` and offline refunds of the same payment.
3. `orders.cancel` checked "captured and unrefunded" and then cancelled (Medusa refunds the remainder) with no lock against `orders.refund`.

Held-event release (checked, not forced): held rows with an event (`erp_not_deployed`, kept payload with `invoice_ref`) are counted by the
cap queries while held (status is not `failed_permanent`/`skipped`), and the release only flips `held` to `pending`, so on main the release
alone does not raise the credited total. The lock still matters there because the release plan and writes now cannot interleave with an
emitter's check-and-write of the same order, and it is the place PMO's revalidation (PR 394) must run under.

## Credit-note hold release: the assessment inside the protected transaction

One lock order, one lock type. The release of an `erp_credit_note_open` hold (`releaseHeldEvents` execute) takes, on the release transaction:

1. the order credit lock(s) of the bound rows' orders (sorted; the only advisory lock);
2. the bound rows `FOR UPDATE`, by id;
3. ALL related `payment.refunded` rows of the order, locked `FOR SHARE` in id order (no row limit; the order the multi-row updaters of the outbox use), then
   read for the assessment on the same transaction (`relatedRefunds` with `trx`, `credit-note-hold.ts`). The wait for a writer that holds one of them has ONE
   deadline for the whole release (`REFUND_LOCK_WAIT_MS` from the first such wait, all orders together), on top of the order lock wait of the same length, so a
   release waits at most about 8 s in total and holds the order locks for that time at worst; a timeout or a deadlock is the retryable `refund_in_progress`
   and nothing was written. `retry_failed` (`requeueDeadLetters`), a multi-row updater, maps its own 40P01 to the same retryable error.

The assessment is judged again immediately before the writes, and the guarded UPDATE that moves the hold to `pending` repeats it in the statement
(`creditNoteReleaseGuard`: no related refund pending, sent, held or failed_permanent, and one applied after the hold opened). Guarantees and limits:

- A writer that moves an existing related refund without the order lock (delivery worker, retry, reconciliation requeue `applied -> pending`) waits at step 3
  until the release commits and is serialised after it.
- A related refund INSERTED by a writer that holds no lock cannot be waited for (FOR SHARE does not block an INSERT). One committed before the guarded UPDATE's
  snapshot voids the release (`release_set_changed`, all or none). KNOWN LIMIT: one committed after that snapshot and before the release commits is not seen;
  in commit order it lands BEFORE the release, so the hold is `pending` next to a `pending` related refund. The consequence is bounded and self-correcting: delivery
  holds the refund back while the cancellation is pending, ERP answers `credit_note_open` again, the cancellation is held again as a new episode and needs a new approval;
  no money moves and nothing is duplicated. It is not reachable from production code: every production inserter of a `payment.refunded` outbox row takes the order
  credit lock (`emitPaymentRefunded`, the external-refund record and confirm paths, offline refunds and reversals, the payment webhook locks, `supersede`), and the lock
  excludes it entirely. It is pinned by the test labelled "[known limit]" in `erp-credit-note-release-consistency.spec.ts`, so a change of this window is noticed.
  Closing it for a non-compliant inserter would need a lock those inserters do not take (a second lock mechanism) or a schema trigger; neither is done.
- A writer holding a related row while asking for the order lock (the inverse of this order; no production path does it) forms a real cycle: Postgres aborts
  one side (`40P01`); the release maps its own abort to `refund_in_progress`.
- Dependency, original and procurement-dependency reads of the plan stay on the pool and are not a lock-protected decision; the consequence is bounded
  because delivery waits for every dependency to be `applied` (`claimDue`).

## What did not change

Event payload bytes, the release plan digest and its `event_ids` binding, `depends_on` ordering, tenant filters, error reasons
(`exceeds_refundable`, `refund_exceeds_remaining`, `invalid_amount` dead letter, `credit_exceeds_invoice` skip). No migration.

## Medusa's own order mutation routes

Code: `foulad/apps/backend/src/lib/foulad/order-mutation-lock.ts` (route table `ORDER_MUTATION_LOCKS`, middleware `orderMutationLock`, wired in
`api/middlewares.ts` after the administrator guard). Tests: `__tests__/order-mutation-lock.unit.spec.ts` (route table against the INSTALLED
Medusa routes, so an upgrade that adds a money or commit route fails until it is classified) and `integration-tests/http/order-mutation-lock.spec.ts`
(real PostgreSQL, real HTTP).

Mechanism: a route middleware resolves the request's order and its business (the tenant of the order's sales channel, the tenant every Sedra
path already uses), then calls `next()` INSIDE `withOrderCreditLock` and holds it until the response is written, so the whole stock handler and
workflow run under the lock. The helper, the key and the order are the same as everywhere else: the order key first, then (payment routes) the
payment's `sedra:refund:<payment id>` key, in one call on one connection, exactly what `orders.refund` takes. A wait over 4 s answers the
retryable 409 `refund_in_progress` and the stock handler never runs. Authentication, `platformAdminGuard` and the stock validators are untouched;
an id that resolves to no order or to an order of no business is passed on to the stock route. A client that disconnects does not stop the
handler, so the lock is released after the answer, or 60 s after the connection closed if the handler never answers.

Why a middleware: the stock handlers are Medusa's code (overriding a route file would copy and then diverge from them, and a workflow hook cannot
hold a lock across the workflow), and the Sedra capabilities that do the same work (`orders.cancel`, `orders.refund`, `payments.*`) are only
reachable through `/sedra/app/invoke`, which already takes the lock. Refusing the Medusa routes was not chosen: a platform administrator can
legitimately use them and nothing here changes what they answer. The one exception is the generic workflow API (`/admin/workflows-executions`), which cannot be locked by route and is refused.

### Inventory (read from the installed `@medusajs/medusa` 2.23.1 route files and this application's code)

Exposure: every `/admin*` route is behind `platformAdminGuard` (`api/middlewares.ts`: platform administrators only; the dashboard shell
allow-list is `GET` only). `/store*` routes are public with a publishable key; of the order routes only `POST /store/returns` mutates an
order; Medusa leaves it unauthenticated by design, and this application closes it (customer sign-in, ownership, no `receive_now`, the order lock; see below). Nothing blocks or redirects any of them to a Sedra capability, except `/admin/workflows-executions` (refused, see below).

| Route / path | Moves money or commits a change | Before | Now |
| --- | --- | --- | --- |
| `POST /admin/orders/:id/cancel` | yes: `cancelOrderWorkflow` refunds what is captured | reachable, unlocked | order key |
| `POST /admin/payments/:id/refund` | yes: `refundPaymentWorkflow`, provider refund | reachable, unlocked | order key + payment key |
| `POST /admin/payments/:id/capture` | money in; changes what a refund or cancel sees | reachable, unlocked | order key + payment key |
| `POST /admin/payment-collections/:id/mark-as-paid` | creates the payment and captures it | reachable, unlocked | order key |
| `POST /admin/orders/:id/credit-lines` | credit lines against the pending difference | reachable, unlocked | order key |
| `POST /admin/orders/:id/payment-sessions/authorize` | authorizes (captures with an auto-capture provider) | reachable, unlocked | order key |
| `POST /admin/order-edits/:id/confirm` | commits an edit (totals, payment collection) | reachable, unlocked | order key |
| `POST /admin/returns/:id/receive/confirm` | receives a return (`order.return_received`, the ERP credit event) | reachable, unlocked | order key (via the return) |
| `POST /admin/returns/:id/request`, `POST /admin/claims/:id/request`, `POST /admin/exchanges/:id/request` | commits an order change and its payment collection | reachable, unlocked | order key (via the change) |
| `POST /store/returns` with `receive_now` | creates AND receives a return in one unauthenticated call (raises `order.return_received`) | reachable, unlocked | refused 403 before any lookup or lock (`store-return-guard.ts`, #433) |
| `POST /store/returns` (every plain request; the order is the body's `order_id`) | commits an order change: items, the return shipping method, the order total that the credit cap reads | reachable, unlocked (3 concurrent requests all committed) | order key (after the `receive_now` refusal) |
| `POST /admin/workflows-executions/:workflow_id/run`, `.../steps/success`, `.../steps/failure` (any verb but GET) | runs or resumes ANY workflow by id with a caller input (`cancel-order`, `capture-payment-workflow`, `confirm-order-edit-request`, `confirm-return-request`, `complete-cart`, ...), the order is not in the path | reachable, unlocked (ran `cancel-order` while the key was held) | refused 403 `workflow_execution_not_allowed` for every workflow id (`workflow-execution-guard.ts`) |
| `orders.refund`, `orders.cancel`, `payments.reverse`, offline refunds, external refund record/confirm, device failure cancel, ERP emitters, held release | yes | locked (#409) | unchanged |
| `payments.record` (offline capture of an order), device `confirmDispensed` capture | money in | reachable, unlocked | order key + payment key |
| Sedra customer requests (`orders.customer_requests.*`), `/sedra/customer/account/orders/:id/request` | no: a request row only | not a credit path | unchanged |
| Order edits/returns/claims/exchanges BUILDING steps (items, shipping methods, dismiss/receive items, begin, cancel), draft orders, order update/archive/complete/transfer, fulfillments and fulfillment cancel (stock, not money), payment-collection create/delete/sessions, store transfer and checkout payment routes | no (nothing is committed or moved until the confirm routes above; checkout has no order yet) | reachable, not a credit path | unchanged, classified in `NOT_LOCKED` of the unit spec |
| Payment webhooks (`/hooks/payment/:provider`, `getWebhookActionAndData`) | a captured notification only; a refund notification is `NOT_SUPPORTED` and recorded, it never creates a Medusa refund | reachable, unlocked | order key, then payment key, after the signature is validated (#424, see Payment webhooks below) |

`POST /store/returns` (owner decision 2026-12-23, `lib/foulad/store-return-guard.ts`): `receive_now` is refused on the public route (403
`receive_not_allowed`, before authentication, lookup or lock; #433), so no public route can mark items received. A return REQUEST needs a signed-in
customer who owns the order, at the business of the request's publishable key; another customer's order, another business's order and a
missing order are the same opaque 404. Receipt is confirmed only through Medusa's admin routes (`/admin/returns/:id/receive*`), which are
platform-administrator only and take the order lock above. The ERP credit event follows that confirmed receipt only
(`order.return_received`; `emitOrderReturned` also skips a return that has no `received_at`). Merchant STAFF (non-platform-administrators)
confirm receipt through the capability `orders.returns.confirm_receipt` (below), not through these routes.

A PLAIN request is not harmless either: it commits an order change (items, the return shipping method, the order's total that the credit cap reads),
and concurrent plain requests on one order all committed. So the route is locked for EVERY request that reaches it (entry `/store/returns`,
target `store_return`, the order is the body's `order_id`, resolved to the order's business exactly like the other entries; no payment key), and in
`api/middlewares.ts` the lock runs AFTER the ownership check (anonymous and foreign callers never take it) and before Medusa's handler.
`ORDER_MUTATION_LOCKS` has 12 routes.

Return request content (Guardian R3, `lib/foulad/store-return-guard.ts`): Medusa's stock handler trusted the caller for the return shipping price
(`return_shipping.price` is the shipping method's amount verbatim: 22 -> 5022, or 0 to waive the fee) and the stock location (`location_id`), took the
shipping option by id from ANY business, and inserted the shipping method before it validated the quantities (a refused request left a charged
shipping method). Now, in this order: refuse `receive_now` -> customer sign-in -> revoked-token guard -> ownership (uniform 404) -> phone gate ->
caller fields (400 `return_field_not_allowed`: `return_shipping.price` and a non-null `location_id`, and any field outside Medusa's documented customer
input, are refused, never ignored; `details.field` names the field) -> the order lock -> inside the lock: the option must be a return option of THE ORDER'S
business (400 `return_shipping_option_unavailable`, one answer for a missing option, another business's, a delivery option, a disabled option, and
an option whose stock location is not the business's or not linked to the order's sales channel) and every requested quantity must be within
`fulfilled - (requested + received + dismissed)` (Medusa's own rule, re-read inside the lock; 409 `return_quantity_exceeds_returnable`; an empty list is
400 `return_items_required`) -> Medusa's handler, which computes the price from the option. How Sedra scopes an option to a business: the option's
service zone belongs to a fulfillment set that is linked to a stock location; the business owns stock locations through `TenantScope.stockLocationIds`, and
Medusa scopes a storefront's options through the stock locations linked to its sales channel; both must hold (the same chain `delivery-option-guard.ts` uses).
A marketplace vendor's option on an order of the marketplace operator's channel is refused (fail closed). Defence in depth: should Medusa still refuse
after inserting its shipping method, the answer is held until the shipping methods of no return are removed (still inside the lock; the stray
fulfillment record Medusa leaves in that case is not removed, which is why the checks above run first).

`/admin/workflows-executions` (Medusa's generic workflow API): `POST /:workflow_id/run` runs any registered workflow with a caller-supplied
input, and `POST /:workflow_id/steps/success|failure` resumes or fails an async step. The order is not in the path, so the route cannot be locked,
and it reaches every order- and payment-mutating workflow of `@medusajs/core-flows` (`cancel-order`, `capture-payment-workflow`,
`refund-payment-and-recreate-payment-session`, `authorize-payment-session-for-order`, `confirm-order-edit-request`, `confirm-return-request`,
`confirm-return-receive`, `confirm-claim-request`, `confirm-exchange-request`, `create-order-credit-lines`, `create-orders`, `complete-cart`, ...; the
unit spec derives the list from the installed constants). Decision: fail-closed, the whole mutating surface of that directory (POST/PUT/PATCH/DELETE,
every workflow id) is refused 403 `workflow_execution_not_allowed` (`lib/foulad/workflow-execution-guard.ts`, after `platformAdminGuard`). No
allow-list: a workflow id is not a stable contract (an upgrade or a plugin adds ids), and nothing in Sedra or the Medusa dashboard calls these
routes. The read routes (GET) are untouched. The route walk in the unit spec includes the directory, so a new route there is unclassified (fails)
until it is covered by the refusal or classified.

Outside the lock and why: a provider portal refund, a direct database write and another service cannot be reached from this code (the portal
refund is recorded through `external-refunds.ts`, which takes the lock); and a Medusa route added by a later upgrade
(the unit spec fails until it is locked or classified).

Paths for #417 (the conformance spec of the unified lock): the twelve `ORDER_MUTATION_LOCKS` routes above (export `ORDER_MUTATION_LOCKS`
from `order-mutation-lock.ts` and iterate it), plus `payments.record` and the device `confirmDispensed` capture.

## Payment webhooks (inbound provider notifications)

Not a credit path (a notification captures or authorizes; Medusa's refund notification is NOT_SUPPORTED), but a financial state change on an
order that a refund or cancel can race, so it takes the same locks after the signature is validated. Code: `payment-webhook-lock.ts`,
`subscribers/payment-webhook-locked.ts`. Tests: `__tests__/payment-webhook-lock.unit.spec.ts`, `integration-tests/http/payment-webhook-lock.spec.ts`.

| Step | Where | Lock |
| --- | --- | --- |
| `POST /hooks/payment/<provider>` | Medusa's stock route: enqueues `payment.webhook_received` (5 s delay, 3 attempts), answers 200; parses and validates nothing | none (nothing is changed) |
| Signature validation | the provider's `getWebhookActionAndData` (sandbox HMAC `x-foulad-sandbox-signature`; Tap `hashstring`; CrediMax `x-notification-secret`; BENEFIT has none), unchanged | none; an invalid or unknown notification has no session id and stops here |
| Resolution | payment session -> payment collection -> order -> business (reads) | none |
| State change | `processPaymentWorkflow` (capture, authorize) | order key, then `sedra:refund:<payment id>` (same helper, same order as `orders.refund`) |
| No order yet (the authorize that creates the order from the cart) or an order of no business | the workflow runs as before | none (no credit can exist) |

The stock subscriber `payment-webhook-handler` stays registered but gets no action from Sedra's providers (they answer only inside
`asSedraWebhook`, used by Sedra's subscriber), so exactly one handler changes state. A Medusa upgrade that changes the stock route or subscriber
fails the guard in the unit spec until the locked path follows it.

Retry: the HTTP answer is always 200 (the stock route acknowledges before processing), so a provider never redelivers because of a lock wait.
The stock route enqueues the event with `attempts` 3 and no backoff, which is not a retry policy for a holder that lasts longer than seconds, so
Sedra does not rely on it. A wait over 4 s is the retryable `refund_in_progress`; the subscriber does NOT throw it. Nothing was changed, and it
RE-EMITS the same `payment.webhook_received` event (same provider payload, raw body, headers and signature; one envelope field
`sedra_lock_retry: { attempt }` beside them, removed before the payment service sees the data) through the event bus with an increasing delay:
15 s, 1 min, 5 min, 15 min, 1 h, at most 5 re-emits (code: `lib/foulad/payment-webhook-retry.ts`). The provider validates the signature again
on every run. Replays are idempotent (Sedra's gateways record a notification once and do nothing once the payment is captured; Medusa does not
capture a payment twice), so a re-emit that meets a provider redelivery is harmless. The Redis event bus keeps the delayed job in Redis. The
in-memory event bus (used without Redis) never retries a failed subscriber by itself but does honour `delay`, so the same re-emit works there;
its timer is lost if the process restarts before it fires (no Redis, no durability). A failure that is not a lock loss is still rethrown and
retried by the bus as before.
If the last re-emit loses to a holder too (about 1 h 21 min after the first delivery), nothing more is scheduled and the webhook is NOT applied:
the subscriber logs a structured error (`[payment-webhook] LOCK_LOST_FINAL {session_id, order_id, payment_id, provider, reemits, reason}`; ids only,
never the payload, headers or credentials) and writes an audit row (`payments.webhook.lock_lost`, status `failed`, actor `system:payment-webhook`, the
business of the order), which `operations.failed` lists, so a person reconciles the payment. The payment also completes later from the provider's
own status: the gateways re-read the provider on the shopper's return and on every authorize/capture, and a later webhook delivery is applied
normally. There is no scheduled sweep of failed jobs. Provider calls (the status re-read) happen in the provider's validation, BEFORE the
lock; the capture's own re-read inside the workflow is Medusa's, as for the admin capture route.

The capture inside that workflow is Sedra's guard (docs/payments.md, "Capture"): the payment module's `capturePayment` is wrapped, takes the same two keys (joining the hold this subscriber already has), writes the attempt row before the provider call and collapses a redelivery into the first capture. The guard adds no second webhook lock.

Outside: platform billing webhooks (`/sedra/billing/webhooks/tap`, platform invoices, not an order).

## Guarantee and limits

- Serialises the check-and-write of every Sedra path above, per order, across processes. A second credit of the same order sees the first.
- A gateway refund keeps the lock (one connection, one slot) for the provider call, as the per-payment lock always did. New provider calls
  must be done before the lock where possible (the external record's provider lookup is).
- A lock wait over 4 s is a retryable `refund_in_progress` with nothing changed; the emitters' callers (subscribers, sweep) retry through
  the catch-up sweep. A holder that fails after money moved surfaces its own error, never `refund_in_progress`.
- The lock does not stop a credit written outside Sedra's code (see "Not covered").
- Open finding, not changed here: `orders.refund` does not subtract pending external refund reservations (only the external paths do).
- Open finding, not changed here: an external refund event (it carries `invoice_ref`) is not checked against an earlier cancellation or
  return credit, only against earlier refunds.
- Open finding, not changed here: an offline refund names its payment before the lock; a request whose payment no longer fits is refused
  `exceeds_refundable` even if another offline payment of the order still has room.

## One canonical lock (unified with PRs 389 and 394)

Owner directive 2026-12-23: `withOrderCreditLock` (key `sedra:order-credit:<tenant>:<order>`) is the ONLY order credit lock. PR 394 had
introduced its own helpers in `erp/credit-state.ts` (`orderCreditLockKey` = `<tenant>:credit:<order>`, `lockOrdersInTrx`,
`withOrderCreditLock`, `isCreditBearing`): a different key, which excluded nothing of the paths above and could deadlock against them. PMO
removed them in #394 (`credit-state.ts` keeps only the read `priorCredits`) and adopted the canonical lock in #389 and #394. Every path above,
the amount-aware cancellation of #389 (`cancelCorrectionOf` and the cancellation enqueue) and #394's release revalidation
(`revalidateForRelease`, `priorCredits`) run inside the one lock.

Acquisition order, everywhere: 1. the order credit lock(s) (order keys sorted, then extra keys), 2. outbox row locks (`FOR UPDATE`) and writes.
`releaseHeldEvents` takes the order keys of every bound row's order on its transaction before its row locks, then plans again and revalidates on
that transaction. No path takes outbox row locks first; the outbox claim (`FOR UPDATE SKIP LOCKED`) takes no order lock after it.

Enforced by `integration-tests/http/credit-lock-cross-path.spec.ts` (real PostgreSQL): one barrier test per path (the test holds the lock with the
literal key; the path must wait and then complete; the release must hold no row lock while it waits), a scope test (another order, or the same
order id under another tenant, is never delayed) and a race loop of every path at once on one order (stored non-failed credits never exceed the
invoice, no payment is refunded beyond its capture, the held event keeps its id and payload bytes, everything finishes within a bound). Each
barrier fails if its call site is swapped for a pass-through.

New credit paths: call `withOrderCreditLock(c, tenantId, orderId, fn, { extraKeys })` with the order's owning tenant, re-read the cap inside, write
before returning. Never add a second key or take outbox row locks before the order lock.

## Payment capture lock and the full lock order (2026-12-23)

There is ONE per-payment lock: `sedra:refund:<payment id>` (`refundLockKey`). Payment capture (`payment-capture-guard.ts`, docs/payments.md,
"Capture") does not add a key: `withPaymentCaptureLock` is `withOrderCreditLock(order, extraKeys: [refundLockKey(payment)])`, the same call
`orders.refund`, the Medusa route middleware (`order-mutation-lock.ts`) and the locked webhook subscriber (`payment-webhook-lock.ts`) make, so a
capture started inside any of them JOINS the hold their async chain already has (no second connection, no self-wait), and a capture, a refund and
a webhook of one payment exclude each other. The whole order of acquisition, for every path, is:

1. order credit key(s) of the order(s), sorted by string (`sedra:order-credit:<tenant>:<order>`);
2. booking keys, then the per-payment key (`sedra:refund:booking:<booking>`, `sedra:refund:<payment>`), in the order given, in the same call;
3. nothing else is locked: the capture attempt row, the capture row and the ERP outbox rows are written under those keys (the outbox by the
   subscriber after commit, relying on the unique `event_id`).

Entry points that know the order take the order key FIRST (`recordPayment` for an order, `confirmDispensed`, the Medusa capture route middleware,
the webhook subscriber); `confirmHold` takes the booking keys and then the payment key; the guard itself resolves the order from the payment and
takes order, then payment, when it is the outermost caller. A request for a further key made inside a hold (a caller holds the order key, the guard needs the payment key) is taken on the hold's own transaction, in a savepoint, one request at a time: no second holder slot and no second connection, at any `DB_POOL_MAX` (4 included), and a lock timeout aborts only the savepoint (retryable 409, the outer hold stays usable). The wait is bounded (4 s, retryable 409 `refund_in_progress`, nothing changed) and holders are limited to
`DB_POOL_MAX - 3` per process, so a wait never starves the workflows it waits for. Proof: `integration-tests/http/payment-capture-concurrency.spec.ts`
("lock order") runs captures beside refunds, a cancellation event and further records on one order in both orders and asserts no Postgres deadlock.
## Order amendments and other paths that move the credit basis

A credit (a refund, a returned line, a cancellation) is judged against the order as committed and against the recorded invoice
(`erp/return-cap.ts`). Anything that rewrites the order's totals, lines, payments or status between the read and the write of a
credit can therefore make a credit pass that should not. Every path below either takes the canonical lock (same key, same order: order keys sorted,
then payment extra keys, then outbox row locks) or is argued to need none.

Medusa owns the Admin mutations. The seam and the mechanism are those of "Medusa's own order mutation routes" above (`order-mutation-lock.ts`,
#422): a route middleware after the platform admin guard that holds the canonical lock until the response is written. This change adds no second
mechanism. `order-amendment-lock.ts` only lists the further routes that table does not (`amendmentRoutes()` drops any route already there, so no
route is wrapped twice), plus the one route whose order id is in the body. "Locked before" below means before this change (#422 included where it
already listed the route).

| Path | Where | Locked before | Locked now | Reads or writes | Interleaving without the lock |
| --- | --- | --- | --- | --- | --- |
| Order edit request, confirm, cancel (POST `/admin/order-edits/:id/request`, `/confirm`, DELETE `/admin/order-edits/:id`; `:id` is the order id) | `order-mutation-lock.ts` (confirm), `order-amendment-lock.ts` (request, cancel), `src/api/middlewares.ts` | confirm only (#422) | yes (middleware) | writes items, totals, version | credit judged on the pre-amendment total, committed on the post-amendment one: excess credit |
| Draft order edit request, confirm, convert (`/admin/draft-orders/:id/edit/*`, `/convert-to-order`) | same | no | yes | writes items, totals, order status | same |
| Exchange and claim request, cancel (`/admin/{exchanges,claims}/:id/request`, `/cancel`; id resolved to the order) | same | no | yes | write items, totals, outbound or inbound lines | same |
| Return request, receive confirm, cancel (`/admin/returns/:id/request`, `/receive/confirm`, `/cancel`) | same | no | yes | write received quantities (lowers the live item totals) | a return credit judged on totals that move under it |
| `POST /admin/orders/:id/cancel`, `/credit-lines`, `/payment-sessions/authorize`, `/fulfillments` | same | no | yes | order status, credit lines, payment authorisation, fulfilled state | cancel vs refund double credit; fulfilment changes the state `orders.cancel` refuses on |
| `POST /admin/payments/:id/capture`, `/refund` (extra key: the refund lock of the payment) | same | no | yes (order lock, then payment key) | captured and refunded sums | refund beyond captured |
| `POST /admin/payment-collections`, `/:id/mark-as-paid` | same | no | yes | payment totals | payment totals read by a credit change meanwhile |
| `recordPayment` for an order (`offline-payments.ts`) | `offline-payments.ts` | no (booking only) | yes | captured sum | refund check against a stale captured sum |
| `orders.fulfillment.create` (`capabilities/orders.ts`) | same | no | yes | fulfilment state | cancel proceeding on a stale fulfilment state |
| Vending `confirmDispensed`, `reportDispenseFailure` (`devices.ts`) | `devices.ts` | cancel only | yes (status re-read inside) | vend status, capture, cancel | capture and cancel both applying |
| `orders.cancel`, `orders.refund`, offline refund record and reversal, external refund, `emit*` credits, held release | see the table above | yes | yes | credits | not applicable (already canonical) |
| Booking refunds | own key `sedra:refund:booking:<id>` | yes | yes | not an order | not an order credit |
| Customer return or cancel request decisions | `customer-requests.ts` | n/a | n/a | request status in metadata only; the credit goes through a locked path | none |
| `emitOrderInvoiced` | `erp/emit.ts` | no | no, by design | writes the recorded invoice once | a lock on every order placement would exhaust the holder slots; an amendment racing the invoice build yields a mismatch, so refunds are held (`invoice_amended`), never an excess |
| `POST /store/returns` | Medusa store route, signed-in order owner | yes (#445) | yes (`order-mutation-lock.ts`) | creates a requested return | none |
| Transfer, archive, complete, order update, fulfilment cancel and shipments, order-change update, GET routes | Medusa admin | no | no | no amount a credit is judged on | none |

Where an interleaving could still reach the database by a route that is not in this table (a script, a migration, a future Medusa route), the
second line of defence applies: inside the lock, at emit time, the credits already stored plus this one are compared with the posted invoice
total (`erp/return-cap.ts`, `erp/cancel-correction.ts`). The emitters also re-read the order inside the lock (`emitOrderReturned`), so the event
is built from committed state.

Seam limitations. The middleware covers the Admin API only; a Medusa workflow run from a script or a job does not pass through it.

## Uncredited cancellation remainder

A cancellation whose credit cannot be built within the posted invoice (an order amended after invoicing) while part of that invoice is
uncredited is recorded as one `held` outbox row `ord_<order>:cancelled`, reason `cancel_remainder_uncredited`, with `meta.core`
`{ currency, invoice_total, credited, total }` (`total` is the uncredited amount). It has no event payload, is never sent and is never
releasable; one audit entry is written. When a partial cancellation does fit but still leaves part of the invoice uncredited (an order
amended down), the partial stays as it is and the same marker is recorded beside it under `ord_<order>:cancel_uncredited`, with
`cancel_credit` (what the partial credits) and `total` (what neither it nor earlier credits cover). It is counted in `accounting.sync_status` (`outbox.held_cancel_uncredited`) and in the recovery
report (`held_cancel_uncredited`). The emitter still answers `credit_exceeds_invoice`. An accountant settles the amount in the ledger.
