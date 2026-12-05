accounting: automatic ledger provisioning for eligible businesses

- Core: ERP accounting is provisioned automatically for eligible live businesses (Bahrain, BHD, plan includes `features.erp_accounting`) on business creation, plan upgrade, first financial fact and an idempotent throttled backfill. Server kill switch `SEDRA_DISABLE_ERP_AUTO_PROVISION`.
- Books start at `books_start_at`; money events of earlier orders are `skipped` (`pre_ledger`), audited and counted, never dead-lettered.
- New `accounting.setup_status` (`GET accounting/setup`, English and Arabic, no internal identifiers) and one `accounting_setup` inbox notification per state transition. Additive: new capability and route, optional `setup` on `erp_not_active` reads, new `skipped` outbox status, `outbox.skipped_pre_ledger` and `provisioning.books_start_at` in `accounting.sync_status`. Migration adds four nullable columns to the ERP business table. See docs/contracts/accounting-setup.md.
