tests: real-PostgreSQL integration specs for booking and storefront checkout

- Adds booking-lifecycle.spec.ts (availability, hold, double and racing holds, confirm, reschedule, cancel, hold expiry, deposit and sign-in rules, tenant isolation) and storefront-checkout-e2e.spec.ts (sandbox checkout, one order per cart, idempotent completion, stock, guest refusal, unpublished storefront, fulfilment, shipment, delivered).
- Test-only; no runtime or contract change.
