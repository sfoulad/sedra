core: writes that share an idempotency key are processed one at a time

- Per credential and key. If the turn does not come within 30 seconds the call answers 409 `conflict`, `details.reason` `request_in_progress`, retryable (additive).
