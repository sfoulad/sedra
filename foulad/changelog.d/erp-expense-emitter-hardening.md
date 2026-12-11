accounting: ERP expense emitter hardening (still off by default)

- Additive: `erp_sync { status, reason }` on expense GET and list while the emitter is on; new 409 reason `expense_not_postable` on expense update (only while the emitter is on).
- Explicit reconcile and backfill (`reconcileExpenses`, dry run first, never scheduled) for expenses missing from the ERP outbox.
