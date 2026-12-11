accounting: ERP expense emitter enable-readiness (still off by default)

- Additive: `erp_sync.reason` uses a closed vocabulary (adds `erp_unavailable`, `erp_not_ready`, `rejected_other`, `registration_history_unknown` placeholder); a pending expense being retried carries a reason.
- ERP `migration_not_ready` (422 code or 503) is retried with backoff and never dead-lettered; any 422 `rejected` code is kept in an expense dead-letter reason.
- `reconcileExpenses` pages through every expense and reports `gaps` and `held`.
