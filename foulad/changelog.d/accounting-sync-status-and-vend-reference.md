fix: accounting sync status statement and vending order reference reason

- `accounting.sync_status` and `accounting.setup_status` carry one shared `overall` statement (code, bilingual title, message and next step; codes not_activated, connection_not_configured, needs_attention, syncing, in_sync and the setup states). Display only: no activation flag, default or provisioning behaviour changed. Additive.
- `devices.vends.list` adds `order_reference_reason` (not_paid_yet, cancelled_before_payment, order_not_found) where there is no visible order, and recovers a paid vend whose order id was never stored through its cart. Tenant scoped through the business's own orders. Additive.
