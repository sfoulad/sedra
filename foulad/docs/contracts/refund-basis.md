# Refund basis: the original invoice, exact fils

Status: implemented for the ERP `payment.refunded` refund split (standalone and externally recorded refunds); no activation flag changes (all
`SEDRA_ERP_*` flags and `SEDRA_HELD_REFUND_RECONCILE_ENABLED` stay OFF by default). Risk class R3 (payments).
Code: `apps/backend/src/lib/foulad/erp/refund-basis.ts` (`splitOverOriginalInvoice`, `exactFils`), `erp/events.ts` (`buildRefundedEvent`),
`erp/emit.ts` (`originalInvoiceOf`). Tests: `__tests__/erp-refund-basis-requirements.unit.spec.ts`, `__tests__/erp-refund-original-invoice.unit.spec.ts`.
Related contracts: `erp-gateway.md` (wire shape), `order-credit-lock.md` (concurrency), `accounting-sync.md`.

## Rule (owner decisions on contracts issue 39, 2026-12-22)

1. The refund basis is the ORIGINAL invoice: the recorded `order.invoiced` lines (net unit price after discounts, quantity), the tax class and
   rate recorded on each line, and the recorded totals. It is never the order as it stands now and never the customer charge.
2. Earlier refunds and credits are deducted line by line; a refund is placed in whole fils over what remains of every net and tax part, by
   largest remainder, the lowest line winning a tie, never above a part. A refund of all that remains closes the invoice to the fil.
3. Exact monetary precision: every recorded figure that is credited is read as a decimal string (BHD, 3 decimals). No float arithmetic decides
   a figure, and a figure that is not a whole number of fils is never rounded.
4. VAT is never invented: a rate is not derived from tax over net, and a line carries the tax treatment recorded on the invoice line.
5. A refund above what remains is refused (`invalid_amount`, a dead letter for a person). A discrepancy Core cannot place exactly is held
   (`invoice_amended`, `invoice_unverified`) for human reconciliation: no credit is sent, nothing is adjusted, nothing is released automatically.

## What changed in this slice

- `exactFils` reads a value exactly (string or JSON number written with six decimals, which drops binary float noise and keeps a real
  extra digit). A recorded line price or quantity, recorded VAT total, or earlier credit that is not whole fils is held as
  `invoice_unverified`; a refund amount or an earlier-refund total with a digit beyond the fil is refused as `invalid_amount`
  (refund) or held as `invoice_unverified` (earlier total).
- A fractional quantity is accepted only when price times quantity is a whole number of fils; otherwise it is held as `invoice_unverified`.
- The persisted per-line tax of the live order is used only as a weight to place the recorded VAT over skus (classless invoices); it is
  never credited as an amount.

## Requirements traceability (requirements taken from the description and discussion of closed PR #408 and the owner decisions)

| # | Requirement | Status | Where / reason |
| --- | --- | --- | --- |
| 1 | Split from the recorded `order.invoiced` row (lines, discounts, class, rate, totals), not from the customer charge | Met on main | `refund-basis.ts`, `emit.ts originalInvoiceOf` (#476) |
| 2 | Earlier standalone and external refunds deducted per line | Met on main | `priorLines` in `originalInvoiceOf`, `splitOverOriginalInvoice` (#476) |
| 3 | Integer fils, largest remainder, lowest index on ties, remainder refund reproduces the invoice exactly | Met on main | `apportion`; property tests (#476); extended here over Medusa-computed mixed-tax, discounted and inclusive orders |
| 4 | Exact decimal reading of every credited figure; inexact figures flagged, never rounded | Added here | `exactFils`, `lineFils`; tests in the exact-precision group |
| 5 | No invented VAT; classed invoices use the recorded line rate; classless use the recorded VAT | Met on main | `refund-basis.ts` |
| 6 | Cumulative cap; refund above what remains refused | Met on main | `invalid_amount` (owner directive h(1), #442), overriding #408's first form which held it |
| 7 | Discrepancies escalate, never dead-letter or auto-release: `invoice_amended`, `invoice_unverified` | Met on main | `NEVER_RELEASABLE_REASONS`; listed and recordable as reconciled by #473 |
| 8 | An earlier refund that carries no split blocks a later split of a taxed invoice | Met on main, test added here | prior with an empty list and VAT above zero is `invoice_unverified` |
| 9 | Ties to the fil with half-fil cases, ERP rounding assumption kept in one place | Met on main | `erpModelVatFils` assumption in `line-tax-treatment.ts`, recorded exchange fixtures (#476) |
| 10 | One per-order credit lock for every credit path | Met on main | `order-credit-lock.md` (#409, #426) |
| 11 | Multi-currency: no conversion, no wrong decimals | Met on main, test added here | the ledger is BHD only; any other currency is `unsupported_currency` with no split |
| 12 | Regression tests: mixed-tax partial refunds, discounted lines, rounding exactness, multi-currency, replay, above refundable, held interplay | Added here | see the test file named above |
| 13 | Return and cancellation credits valued from the recorded invoice, not the live order | Deferred | Touches `return-cap.ts`, `cancel-correction.ts`, `emit.ts` (open VAT-date work in #338 edits `emit.ts`); larger than a reviewable slice; next slice |
| 14 | Money-side refusal at refund creation when a charge exceeds the recorded invoice (409) | Deferred | Conflicts with escalate-not-refuse for money already moved; needs an owner decision on the outcome; no open tracker found |
| 15 | A refund whose invoice row does not exist yet waits, rather than using the invoice as it will be built | Deferred, stated limitation | Main splits over the invoice as it will be built from the live order; an amendment between the two is caught by the match check, not by this split |
| 16 | A one-fil difference between an unamended order and its invoice is held as `invoice_amended` | Unchanged, owner question | Relaxing it is an owner decision; it is held for a person today |
| 17 | Mixed-rate delivery on a classless invoice | Unchanged | Held by the invoice builder; not part of this slice |
| 18 | VAT effective date (#338) | Out of scope (compliance hold) | Not touched and not depended on. The split reads the tax class and rate recorded on each original invoice line. Limitation: if the recorded treatment itself is later found wrong for an unresolved date, refunds follow the recorded treatment until a person reconciles the invoice |
| 19 | ERP verifies ledger behaviour independently | Contract note below | Core does not touch ERP |

## What ERP verification needs from Core

Core sends, for each standalone or external refund of an invoiced order: `invoice_ref` (the `order.invoiced` event id), `tax_lines[]`
(`sku`, `rate`, `taxable_amount`, `tax_amount` as 3-decimal strings) and `amount`. For a given refund, ERP can check independently that:

1. `sum(taxable_amount) + sum(tax_amount)` equals `amount` to the fil, for a refund of an invoice that carries tax (an untaxed invoice sends `[]`).
2. Per `(sku, rate)`, the credited net and tax over all refunds never exceed the invoice row's net and tax; a refund of the rest equals it.
3. `rate` equals the rate the invoice line carried. Core never sends a rate the invoice did not record.
4. Replays of one refund id (`ref_<refund id>:refunded`) carry the same payload.
5. Nothing else is sent when Core cannot place a refund exactly: the refund is held in Core (`invoice_amended`, `invoice_unverified`) with no event.

Assumptions ERP should confirm on a real ledger (Core has not run against one): the ERP invoice total equals net plus one VAT row rounded
half up on the whole row; Core's refund cap uses that modelled total, which can sit one fil below the recorded `expected_invoice_total`, so
the cap is never above the ERP total.

## Open questions

- Requirement 14: owner decision on whether a charge above the recorded invoice is refused at creation or recorded and held.
- Requirement 16: whether a one-fil live-order difference on an unamended order may be treated as matching.
- Requirement 13: next slice (returns and cancellations over the recorded invoice).
