accounting: stock refusals are named and recoverable

- A posting the ledger refuses for lack of stock (422 `negative_stock`) is classified as recoverable: `accounting.retry_failed` or requeue sends the same event once the stock is recorded. Additive field `outbox.dead_negative_stock` in `accounting.sync_status`. No flag, migration or posting change. Contract: docs/contracts/erp-gateway.md.
