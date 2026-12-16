# Subscription refunds: sweep, books, chargebacks, acceptance evidence

Additive. Core (Sedra's own Tap billing, sandbox only; charging stays off).

- Daily sweep `reconcilePendingRefunds` finishes refunds left pending by a timeout or lost answer (same `reference.idempotent`).
- Duplicate-payment and not-open-invoice strays are booked as a net-zero ledger receipt and reversal and the refund row, with NO credit note (the invoice and its VAT stand); a plan-not-applied stray keeps its credit note.
- A refund closed as failed that Tap later reports as done is re-checked against the refundable amount (alerts `failed_refund_revived` / `revived_refund_over_limit`); a row flagged `amount_mismatch` or `charge_mismatch` cannot be closed as succeeded (409 `needs_correction`); the sweep takes unflagged rows first.
- Tap refund `reason` is now one of the documented values (`requested_by_customer`, `duplicate`); our text goes to `metadata.sedra_reason`.
- Tap documents no chargeback charge status or webhook: `TAP_CHARGE_REVERSAL_STATUSES` is empty; a platform admin records a lost or won dispute.
- New admin routes (`/sedra/app/admin/billing/...`, alias `/foulad/app/...`): `GET refunds`, `POST refunds/{id}/close`, `POST chargebacks`.
- New QA route `POST .../subscription/qa/idempotency-probe`. Acceptance script gains steps j (idempotency at Tap), k (chargeback) and a summary evidence file.
