# Subscription refunds: sweep, books, chargebacks, acceptance evidence

Additive. Core (Sedra's own Tap billing, sandbox only; charging stays off).

- Daily sweep `reconcilePendingRefunds` finishes refunds left pending by a timeout or lost answer (same `reference.idempotent`).
- Duplicate-payment and not-open-invoice strays are booked as a net-zero receipt and reversal with one credit note.
- Tap refund `reason` is now one of the documented values (`requested_by_customer`, `duplicate`); our text goes to `metadata.sedra_reason`.
- Tap documents no chargeback charge status or webhook: `TAP_CHARGE_REVERSAL_STATUSES` is empty; a platform admin records a lost or won dispute.
- New admin routes (`/sedra/app/admin/billing/...`, alias `/foulad/app/...`): `GET refunds`, `POST refunds/{id}/close`, `POST chargebacks`.
- New QA route `POST .../subscription/qa/idempotency-probe`. Acceptance script gains steps j (idempotency at Tap), k (chargeback) and a summary evidence file.
