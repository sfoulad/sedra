core: overlapping writes with one idempotency key run once

- Writes that carry an idempotency key are now serialised per credential, capability and key (Medusa locking module), so a repeat sent while the first is still running waits and is answered `replayed`. If the lock cannot be taken within 30 seconds nothing runs: 409 `conflict`, `details.reason` `request_in_progress`, retryable (additive).
