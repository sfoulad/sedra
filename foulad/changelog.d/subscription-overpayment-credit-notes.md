# Subscription overpayments: no credit note, ledger overpayment, idempotency evidence

Additive. Core (Sedra's own Tap billing, sandbox only; charging stays off).

- A duplicate payment or a payment on a void or cancelled invoice is an overpayment: it is booked as a ledger `overpayment` receipt (new ledger kind, migration) and its refund reverses that entry (net zero). It never gets a credit note and never touches the original paid invoice (status, number, amount, VAT, `refunded_total`).
- Same result from the automatic refund, the daily sweep, Tap's refund notification, closing a parked refund, and the new admin return: `POST /sedra/app/admin/billing/invoices/{id}/refund` accepts `charge_id` (whole unapplied charge, Tap reason `duplicate`).
- Reports: subscription cash collected is the signed ledger sum (refunds were being added); the platform overview deducts refunds net of returned overpayments.
- A second, different Tap refund for a refund Core already holds is flagged (`tap_second_refund` alert, `needs_review`) instead of being swallowed as a replay.
- Charges and refunds all carry `reference.idempotent`. The QA probe and acceptance step j now send a duplicated charge request and a duplicated refund request and record `same_id` or `new_id`; the script refuses to run unless `SEDRA_BILLING_TAP_MODE=sandbox`.
