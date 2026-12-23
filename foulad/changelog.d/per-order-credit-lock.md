payments: one per-order credit lock for every path that credits an order

A Postgres advisory lock keyed by tenant and order now covers every path that credits an order's invoice: gateway and offline refunds,
payment reversals, external refund records and confirmations, order cancellation, the ERP credit events (payment.refunded, order.returned,
order.cancelled) and the release of held events. Concurrent credits of one order can no longer each pass the cap and together exceed the
invoice. Event payloads, approval digests, dependency ordering and tenant isolation are unchanged; a lock wait over 4 s is the existing
retryable `refund_in_progress`. No migration; all activation flags stay off. See `docs/contracts/order-credit-lock.md`.
