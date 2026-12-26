assistant connector: list, briefing, vend and approval-view corrections

- `reports.daily_briefing`: `low_stock` has one entry per variant (available summed across locations, as `reports.inventory`); additive `variant_id`.
- `customers.list` selects, matches and counts exactly like `customers.search`; search treats `_` and `%` literally. `customers.search` items gain `created_at`.
- `accounting.setup_status`: while no ledger exists yet, the message says accounting starts with the first sale or payment (states unchanged; no activation or posting change).
- `devices.vends.list`: additive `order_display_id`.
- `operations.audit_log` (managers) gains `approval` (status, decided_at, decided_by, decided_by_role); `approvals.list` and the app approvals feed gain `decided_by` for managers and owners.
