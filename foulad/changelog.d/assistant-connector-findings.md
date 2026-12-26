assistant connector: list, briefing and vend corrections

- `reports.daily_briefing`: `low_stock` has one entry per variant (available summed across locations, as `reports.inventory`); additive `variant_id`.
- `customers.list` selects, matches and counts exactly like `customers.search`; search treats `_` and `%` literally. `customers.search` items gain `created_at`.
- `accounting.setup_status`: while no ledger exists yet, the message says accounting starts with the first sale or payment (states unchanged; no activation or posting change).
- `devices.vends.list`: additive `order_display_id`.
- `customers.list` and `customers.search`: phone and VAT number match a query only for owners and managers.
- Living Workforce: the specialist's manager role applies only to the call that requires it.
