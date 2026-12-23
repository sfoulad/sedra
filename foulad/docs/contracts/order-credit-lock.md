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

Lock order (fixed, so there is no deadlock): the order keys sorted by string, then the extra keys (`sedra:refund:<payment id>`, booking keys)
in the order given, all in ONE call on one connection. Reservation refunds (booking keys only) never take an order key. A call made while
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
| Reconciliation | `finance.reconciliation` | read only | read only |

Not covered (no order invoice, or outside Sedra's code): reservation (booking) refunds and cancellations (their own `sedra:refund:booking:<id>`
keys), subscription refunds (platform invoices, not an order), and any credit made by Medusa's own admin routes or workflows outside the
Sedra capabilities (such as a Medusa return received through its admin API: it raises the event that `emitOrderReturned` handles, which is
covered, but the Medusa write itself is not).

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

## What did not change

Event payload bytes, the release plan digest and its `event_ids` binding, `depends_on` ordering, tenant filters, error reasons
(`exceeds_refundable`, `refund_exceeds_remaining`, `invalid_amount` dead letter, `credit_exceeds_invoice` skip). No migration.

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

## For PRs 389 and 394 (adopt once merged)

Wrap with `withOrderCreditLock(c, tenantId, orderId, fn)` (inside the lock, re-read the cap; do the write before returning):

- 389 (amount-aware cancellation, `cancel-correction.ts`): `cancelCorrectionOf` and the `enqueueBuilt` of `emitOrderCancelled` must sit in
  the same locked block as `creditHeld` (the lock is already around the whole check-and-enqueue of `emitOrderCancelled` on this branch; keep
  that block intact when rebasing). Any new writer of a held amount-aware cancellation row (`meta.held_event`) is a credit write.
- 394 (release revalidation, `release-revalidate.ts`, `credit-state.ts`): `revalidateForRelease` runs inside the release transaction;
  keep it inside `withOrderCreditLock(trx, ...)` in `releaseHeldEvents` (the order locks must be taken before the row `FOR UPDATE`), and run
  its reads on that transaction. Any other caller of `priorCredits` that decides and then writes needs the lock around both.
- Any new emitter or capability that credits an order (a standalone credit note, a return receipt writer, a chargeback credit) calls the
  helper with the order's owning tenant id and puts its payment key in `extraKeys`.

## Order amendments and other paths that move the credit basis

A credit (a refund, a returned line, a cancellation) is judged against the order as committed and, since this change, also against the
recorded invoice (`erp/credit-cap.ts`). Anything that rewrites the order's totals, lines, payments or status between the read and the write of a
credit can therefore make a credit pass that should not. Every path below either takes the canonical lock (same key, same order: order keys sorted,
then payment extra keys, then outbox row locks) or is argued to need none.

Medusa owns the Admin mutations. The Sedra seam is route middleware (`order-amendment-lock.ts`, registered in `src/api/middlewares.ts` after the
platform admin guard): it resolves the order from the route id, takes `withOrderCreditLock` and holds it until the response has finished, so the
whole workflow (all of its transactions) runs inside the lock. A wait over the bound ends in the retryable 409 `refund_in_progress` before the
handler runs, so nothing is written. Workflow hooks cannot do this: a hook runs between workflow steps and cannot hold a lock across them.

| Path | Where | Locked before | Locked now | Reads or writes | Interleaving without the lock |
| --- | --- | --- | --- | --- | --- |
| Order edit request, confirm, cancel (POST `/admin/order-edits/:id/request`, `/confirm`, DELETE `/admin/order-edits/:id`; `:id` is the order id) | `order-amendment-lock.ts` table, `src/api/middlewares.ts` | no | yes (middleware) | writes items, totals, version | credit judged on the pre-amendment total, committed on the post-amendment one: excess credit |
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
| `POST /store/returns` | Medusa store route, unauthenticated | no | no, by design | creates a requested return | a lock here is a denial of service on the holder slots; a requested return has no credit effect until it is received through the locked receive confirm |
| Transfer, archive, complete, order update, fulfilment cancel and shipments, order-change update, GET routes | Medusa admin | no | no | no amount a credit is judged on | none |

Where an interleaving could still reach the database by a route that is not in this table (a script, a migration, a future Medusa route), the
second line of defence applies: inside the lock, at emit time, `creditHeld` and the cancel correction compare the credits already stored plus this
one with the recorded invoice total (`order.invoiced` outbox row, written once, never changed) and refuse with the existing reason
`credit_exceeds_invoice`. A returned unit is valued at its recorded net unit price plus the recorded effective tax rate (one fil of rounding
allowance per valued line). A stored full cancellation counts as a credit of the whole recorded total. The emitters also re-read the order inside the
lock (`emitOrderReturned`), so the event is built from committed state. Reason codes, event ids and payloads are unchanged.

Seam limitations. The middleware covers the Admin API only; a Medusa workflow run from a script or a job does not pass through it, which is what
the recorded-invoice cap is for. The held-release revalidation of #394 judges against the live order and could adopt `credit-cap.ts` the same way.
The recorded-invoice valuation of a return is exact for a single tax rate and approximate for mixed rates.
