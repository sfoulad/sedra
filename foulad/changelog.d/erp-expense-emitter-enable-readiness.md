accounting: ERP expense emitter enable-readiness (still off by default)

- Additive: `erp_sync.reason` uses a closed vocabulary (adds `erp_unavailable`, `erp_not_ready`, `rejected_other`, `tax_registration_unknown`); a pending expense being retried carries a reason.
- ERP `migration_not_ready` (422 code or 503) is retried with backoff and never dead-lettered; any 422 `rejected` code is kept in an expense dead-letter reason.
- `reconcileExpenses` pages through every expense and reports `gaps` and `held`.
- ERP's confirmed `tax_registration_unknown` code is held, never retried, and is the machine reason Apple receives (Apple renders its own wording).
- Additive: `erp_sync.correction` (`reversal_pending`, `reversal_held`, `replacement_pending`, `replacement_held`) and an `erp_corrections` list of deleted expenses whose ledger reversal is not accepted.
