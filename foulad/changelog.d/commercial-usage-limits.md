Commercial engine, slice A2: package usage limits.

- `limits.products`, `limits.monthly_orders` and `limits.monthly_reservations` are now enforced on every channel. Counting rules, billing period and refusals are in `docs/commercial-catalog.md` "Usage limits". Over a limit only new records are refused; nothing is deleted.
- Product and manual-order creation and new bookings check and create under one per-business lock, so concurrent requests cannot pass a limit.
- Shopper checkout is checked before a payment session starts, and at completion only for carts without an online payment session, so money is never taken for an order Core refuses. Shoppers get a small configurable overflow (`offer.internal.checkout_overflow`, default 3) and an en/ar message without plan details (`capacity_reached`).
- `business.usage` gains `allowances`, additive: used, limit and percent per key, plus the period.
