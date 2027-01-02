payments: part captures need an idempotency key, the recovery sweep is off by default, and uncertain captures are resolved by two people

- Core: a capture of part of a payment without an idempotency key is refused, 400 `capture_key_required`. On the Medusa admin capture route the key is the `Idempotency-Key` header (behaviour change for that route only); guard refusals there now return their reason code instead of an unexplained error.
- The capture recovery sweep runs only with `SEDRA_PAYMENT_CAPTURE_SWEEP_ENABLED=1`; `SEDRA_DISABLE_PAYMENT_CAPTURE_SWEEP` is the kill switch.
- New, additive: `payments.capture_resolutions.list|propose|approve|reject`, permissions `payments.capture_resolve_propose` and `payments.capture_resolve_approve`, table `foulad_payment_capture_resolution` (migration `Migration20270101180722`). AI may only propose; `captured` needs the provider's confirmation.
- The lock holder's transaction is kept open while the protected work runs; one Living Office entry per commerce event under redelivery.
- A recorded capture is never removed; refunds and order cancellation are refused (`capture_unresolved`) while a capture is open.
- Live payments stay off. Contract: docs/payments.md.
