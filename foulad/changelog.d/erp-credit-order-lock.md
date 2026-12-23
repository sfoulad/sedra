erp: the release of held events and the ERP credit emitters share the single per-order credit lock

- Core: `releaseHeldEvents` runs its revalidation and `priorCredits` reads inside `withOrderCreditLock(trx, ...)` (#409, key `sedra:order-credit:<tenant>:<order>`, orders sorted) taken before the outbox row `FOR UPDATE`, on the same transaction; `emitOrderCancelled`, `emitOrderReturned` and `emitPaymentRefunded` use the same lock (#409). No second lock exists in the ERP code. Lock order: order credit lock(s), then outbox rows.
- No flag, gate or constant changes; payloads are never rewritten. Order state read through `query.graph` stays outside the transaction (module query) and is not covered. Tests: unit and real-PostgreSQL integration (`erp-credit-lock.spec.ts`).
