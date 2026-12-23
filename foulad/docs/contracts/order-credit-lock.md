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
