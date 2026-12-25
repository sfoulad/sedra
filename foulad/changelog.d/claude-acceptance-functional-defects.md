fix: Claude connector acceptance, functional defects

- `reports.daily_briefing`: each low-stock variant is listed once (quantity summed across locations, same definition as `reports.inventory`); `available_by_location` only for multi-location variants, `low_stock_count` added. Additive.
- `customers.list` now reads the same source as `customers.search` (same customers, counts, classification totals, ordering and withheld fields); published fields kept, search fields added, `order_by` accepted by the list, `has_account` and `created_at` added to search rows. Contact stays masked in the list for managers (documented difference). Additive.
- `accounting.setup_status` and `accounting.sync_status` carry one shared `overall` statement (code, bilingual title, message and next step), including when accounting is not switched on for real businesses. No activation flag or default changed. Additive.
- `devices.vends.list`: `order_display_id` and an explicit `order_reference_reason` where there is no order yet; a paid vend missing its order id is recovered through the cart link. Additive.
- Living Workforce permission audit: no mismatch found; no code change.
