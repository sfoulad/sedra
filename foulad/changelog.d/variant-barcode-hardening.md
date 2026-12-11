catalog: variant barcode hardening (concurrent-write spec, vendor-seat conflict, documented limits)

- Core: a vendor seat's `barcode_in_use` conflict no longer names the holder (`details.variant_id` and `details.product_id` are null); other callers unchanged. Additive in meaning, same shape.
- Concurrent-write integration spec; docs/contracts/variant-identifiers.md now states that uniqueness is enforced in code only, that it needs REDIS_URL to serialise, and the lookup and native-fallback limits. No migration.
