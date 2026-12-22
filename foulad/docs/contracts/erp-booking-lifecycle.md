# ERP booking lifecycle and settlement detail (Core side)

Status: implemented on ERP's accepted contract (sedra-erp `docs/core-contracts/erp-booking-advances.md`, PR 125, deployed;
settlement detail PR 123, deployed; answers in contracts issue 39 comment 7958322728). Booking rows stay HELD and are
never releasable; production flags are unchanged (OFF).

## Booking rows (`booking-wire.ts`, `booking-emit.ts`)
Key `bkg_<booking id>`; every row is stored `held` with reason `erp_booking_unconfirmed` (mapped) or a payload-free
stub `erp_booking_unmapped:<code>` (no valid ERP shape). Both are in `NEVER_RELEASABLE_REASONS`; `RELEASE_CATALOGUE` holds only `erp_not_deployed`.

| Fact | Event | Depends on |
|---|---|---|
| Gateway deposit | `deposit.received` (`order_id` = booking key; `provider` only credimax/benefit/tap; `psp_fee` only if the gateway exposes it, never invented) | none |
| Completion | `order.invoiced` with explicit `advances` [{advance_event_id, amount}] (oldest deposit first, capped by the invoice total) | the deposit events and the last chain event of each |
| Offline balance receipt | `payment.captured` | the invoice |
| Refund of a deposit (cancel, no invoice) | `payment.refunded` with `advance_event_id` (no invoice_ref, tax_lines, external_refund) | the deposit, prior chain event |
| Reversal of a deposit/receipt | `payment.reversed` (accepted with no invoice) | the original event, chain order |
| Cancellation, no-show | no `order.cancelled` (ERP keeps 422 for a never-invoiced order) | n/a |

Dates are the business-local date of the accounting instant (`foulad_booking_event` status time, receipt `received_at`,
refund time), never "now": 23:30 Bahrain (20:30Z) and 00:30 Bahrain (21:30Z) fall on different local days.
Unknown status time: skipped `status_time_unknown`.

Retained-fee invoices are NOT emitted: the VAT treatment awaits the compliance decision (#338) and ERP defines no event.
`buildBookingInvoiceEvent` refuses kind `retained_fee`; there is no flag. Held as unmapped (ERP questions): refund after
an invoice with applied deposit (`refund_after_invoice_needs_credit_note`), offline refund/receipt without a deposit event,
refund above the advance, dates before the deposit. Old-shape held rows already stored stay frozen (idempotent by id).

## payout.settled detail
Optional `gross`, `fee_total`, signed `adjustment`: decimal strings, exactly 3 places, up to 12 integer digits.
Order (ERP): amount, `settlement_incomplete` (gross and fee_total together), format, `settlement_fee_exceeds_gross`
(fee >= gross), `settlement_identity_mismatch` (gross - fee + adjustment = amount). Failure reads `contract:<code>`.
Held: Core has no settlement source; `chargeback.resolved` (`fee_returned`) is not implemented.
