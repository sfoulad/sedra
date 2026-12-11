accounting: ERP expense emitter pre-enable hardening (still off by default)

- ERP `migration_not_ready` handling is now scoped to expense.* events (every other event type classifies and exhausts exactly as before) and capped at 7 days: after that the row is held and reads `erp_unavailable`.
- `erp_corrections` on the expense list is paged (`erp_corrections_cursor` input, `erp_corrections_next_cursor` output, both additive and optional) and a failed lookup returns `erp_corrections_error` instead of an empty list.
- An invalid reconcile cursor fails with `invalid_cursor` instead of restarting; the reconcile script accepts `RECONCILE_CURSOR`.
- Docs: enable runbook (dry run first, alert on `erp_expense_gap_count`) and the checked shape of ERP's 422 body.
