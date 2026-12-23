# Core exchange files for the ERP recorded-exchange bridge

Core's real emitter output, recorded for the ERP's apply test (sedra-erp `docs/core-contracts/core-exchange-bridge.md`, sections 1 to 3). Synthetic businesses only: test-business flag, reserved fictional data (`example.com` mailboxes are never in a file, names are "Synthetic Customer" and QA items). Nothing here enables anything: every flag is off in code and configuration; the flags a flow needs are set only on the environment object the producer spec passes to Core's code.

- Source: sfoulad/sedra commit `c827200919` (branch `feat/erp-exchange-producer`, based on `origin/foulad/main` `ae0e49c888`). Each header's `source` reads `sfoulad/sedra c827200919 <flow>`.
- Path convention: `foulad/qa/erp-exchange/<flow>.jsonl`, one file per business and flow. Fetch from the PR head, for example `gh api "repos/sfoulad/sedra/contents/foulad/qa/erp-exchange/sale-payment.jsonl?ref=feat/erp-exchange-producer" --jq .content | base64 -d`.
- ERP checker (all files pass, standard library only): `python3 tools/core-exchange-check.py foulad/qa/erp-exchange/<flow>.jsonl`.
- ERP run command (bridge doc, section 4; isolated bench scripts only, once on a dedicated site and once on a pooled one):

```
SITE=<site with its OWN database, dedicated or pooled> SEDRA_CORE_EXCHANGE=<exchange file> SEDRA_CORE_EXCHANGE_RESULT=<result file> [SEDRA_CORE_EXCHANGE_SYNTHETIC_BUSINESS=<dedicated site's business id>] python tests/core_exchange_apply_test.py
```

## Flows

| File | Rows | What the business does (all dated 2026-12-20 at 09:00 to 12:00 UTC unless noted) |
|---|---|---|
| `sale-payment.jsonl` | 7 | VAT registration, customer, three items (two products and the delivery item), one invoice with shipping and 10 percent VAT lines, the full payment |
| `standalone-refund.jsonl` | 7 | Same masters, invoice, full payment, then a partial refund with no return or cancellation (carries `invoice_ref` and `tax_lines`; standalone-refund flag on the producer's env only) |
| `return.jsonl` | 8 | Invoice, payment, a received return of one unit (credit note), then the refund that pays it (plain refund, no `invoice_ref`) |
| `cancellation.jsonl` | 11 | Two orders: a paid one that is cancelled (credit note, then its full refund) and an unpaid one that is cancelled. Plain cancellation: the amount-aware cancellation is not on this base |
| `payment-reversal.jsonl` | 6 | Invoice, an offline cash receipt, and its reversal (`payment.reversed`: receipt cancelled, invoice outstanding again) |
| `bank-statement-import.jsonl` | 2 | A default bank account and a statement of one deposit and two withdrawals, through the real capabilities |
| `purchase.jsonl` | 7 | Bank account, supplier, item, a bill, a payment from the bank, a purchase return and the supplier's refund (2026-12-10 to 12-16) |
| `settlement.jsonl` | 7 | A card (Tap) sale and capture, the provider's payout (2026-12-21), a chargeback opened (2026-12-22) |
| `inventory.jsonl` | 6 | One item: a receipt, a write-off, a count, a correction and its reversal (2026-12-15 to 12-19), released from the `erp_not_deployed` hold by the real release path |
| `line-tax-mixed.jsonl` | 33 | The existing line-tax fixture, copied byte for byte (see below) |
| `bank-allocation` | (not here) | `bank.allocated`, `bank.allocation_reversed`, `bank.allocation_corrected` live on `feat/bank-statement-allocation` (#393, being reworked). Its exchange file is `foulad/apps/backend/src/lib/foulad/erp/__tests__/fixtures/erp-exchange-bank-allocation.jsonl` on that branch (20 rows, produced by `erp-bank-allocation-conformance.unit.spec.ts`). This branch has no allocation code; the producer spec holds a skipped, marked stub for the flow |

Prerequisite rows are in each file as the real code emits them (tax registration, customer, items, bank account, supplier), with `depends_on` exactly as stored. No `external` header is used.

## How the files are made

`foulad/apps/backend/integration-tests/http/erp-exchange-producer.spec.ts`, real PostgreSQL. Per flow it creates a fresh synthetic business, makes the facts with Core's real code, then runs the real `deliverDue` with a recording sender that answers `applied` so dependants release. The sender sees what the gateway would be given, so `envelope.actor` and `correlation_id` are the wire values and `payload` is the stored immutable body (the spec asserts `req.event` equals the stored row payload; nothing is rebuilt or edited). Row order is the order `claimDue` sends. The spec also asserts that no row is left pending and that the event types of a flow equal the table `PRODUCED_FLOWS` in `src/lib/foulad/erp/exchange-format.ts`.

Provenance, stated plainly:
- Real: the emitters (`emitOrderInvoiced`, `emitPaymentCaptured`, `emitPaymentRefunded`, `emitOrderReturned`, `emitOrderCancelled`, `emitPaymentReversed`, `emitPayoutSettled`, `emitChargebackOpened`), the master emitters, `enqueueErpEvent`, the outbox table and `claimDue`, the finance capabilities (bank account, statement, supplier, bill, payment, return, refund), `recordMovement` and `releaseHeldEvents` (preview then approval-style release with the allowlist on the producer's env).
- Prepared directly in the database, as the existing integration specs do: Medusa order, payment, capture, refund and return rows, the persisted VAT lines of an order, offline payment records, with dates pinned. The tax registration event is built by the real `registrationEventsOf` and enqueued by the real `enqueueErpEvent` (Core has no caller that does so yet). Inventory movements are written by `recordMovement` directly (not through the stock-level capabilities, whose hooks read process-wide flags); the reversal uses the same call `reverseMovement` makes with the effective time pinned.
- Tenant, order, payment and customer ids are generated by Medusa on every run, so a regenerated file differs in ids; the committed guard (`erp-exchange.unit.spec.ts`) checks structure, event types, one business, no personal data and mid-day times, and byte equality with a fresh run needs the database.

Regenerate (from `foulad/apps/backend`; the sha is the commit the files should name):

```
service postgresql start; service redis-server start
DB_HOST=127.0.0.1 DB_PORT=5432 DB_USERNAME=sedra DB_PASSWORD=sedra TEST_TYPE=integration:http NODE_OPTIONS=--experimental-vm-modules SEDRA_IT_DB_NAME=<unique> SEDRA_WRITE_EXCHANGE=1 SEDRA_EXCHANGE_SHA=<short sha> flock /tmp/it.lock node_modules/.bin/jest --runInBand --forceExit integration-tests/http/erp-exchange-producer.spec.ts
```

`SEDRA_EXCHANGE_OUT=<dir>` writes elsewhere. Without `SEDRA_WRITE_EXCHANGE=1` the spec only asserts. `line-tax-mixed.jsonl` is regenerated by `SEDRA_WRITE_FIXTURES=1` on `erp-line-tax-conformance.unit.spec.ts`.

## Rows Core keeps and does not deliver (not in any file)

Every flow ended with no pending row and no dead letter. Facts Core records but never delivers on this base:
- `chargeback.resolved` (won, lost, reversed) and the extended `payout.settled` (gross, fee, adjustment): held for the unconfirmed wire (`erp_not_deployed`), no row is written; no file can carry them.
- Amount-aware cancellation (#389): not on this base.
- Inventory movements of kind sale and return: they use `order.fulfilled` and `order.returned` (not mapped from the ledger), so the inventory file holds adjustments, counts, write-offs and reversals only.
- A standalone refund with the standalone-refund flag off is a `held` row (`erp_not_deployed`); the flag is on for that flow on the producer's env only.
- `line-tax-mixed`: two scenarios (`held_mixed_delivery`, `held_total_drift`) are held by Core and never sent, see its `.expect.json`.

## Dates and the UTC shift

ERP keeps timestamps as written. Core #384 sends `effective_at` with `toISOString()` (UTC), which moves a Bahrain 00:00 to 03:00 movement to the previous day. In this set only `inventory.jsonl` carries UTC timestamps (`effective_at`); every other event carries a calendar `date` that Core derives in the business's time zone (`Asia/Bahrain`) with `localDate`, and the bank statement and purchase dates are given as dates. Core's behaviour is unchanged here. All fixture times are pinned between 09:00 and 12:00 UTC (12:00 to 15:00 in Bahrain), so no movement sits near a day boundary; the unit guard fails if one does.

Delivery order note (`settlement.jsonl`): `payout.settled` has no dependency in Core, so it is delivered before the sale it settles, which waits for its master data. That is the real order; ERP should record the answer as it comes.

## Consumer (Core reads ERP's result file)

```
node_modules/.bin/ts-node --transpile-only src/lib/foulad/erp/exchange-consume.ts <exchange file> <result file>
```

From `foulad/apps/backend`. Every result line goes through Core's real `classifyResponse` (`src/lib/foulad/erp/client.ts`); the table shows ERP's label, the answer, the state Core's outbox reaches (applied, dead letter with its reason, pending retry or registration hold, untouched for a row ERP never sent) and whether they agree. Exit 0 only when the result covers every event once, in order, the summary agrees and every line agrees; a self-check result is refused as Core evidence. Where ERP labels an answer `rejected` that Core retries (a 429, 408, 423, 425 or 401) the table says so: that is a real disagreement to settle, not a pass. The real outbox transitions for each answer kind are asserted on Postgres by the `consumer` test of the producer spec, against the hand-made fixture `src/lib/foulad/erp/__tests__/fixtures/erp-exchange-consumer.jsonl` and its `.result.jsonl` (applied, duplicate, `tax_treatment_mismatch`, `refund_exceeds_invoice`, `period_closed`, held 503 `tax_registration_unknown` and `migration_not_ready`, not sent). Core's read models (allocation `remaining`, refund caps) are not asserted: allocation is not on this base.

## Not proven here

The signed gateway and network hop, the 90 second refund delay and Core's real retry budget (the producer sets the clock past the delay), the Apple UI, and anything about bank allocation.
