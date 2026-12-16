vat: VAT return and closed periods through finance.erp_report

- Core: `finance.erp_report` (and MCP `finance_erp_report`) gains the ERP reports `vat_return` (tax classes, reconciliation with the VAT report, and the filing and payment lifecycle ERP derives) and `closed_periods`. Read only, additive enum values; no event, no flag, no migration. Document counts stay integers, money is decimal strings. The VAT settlement emitter is not part of this change: it stays unbuilt behind its own future default-off flag until ERP #86 ENABLE evidence. See docs/contracts/erp-finance-reports.md.
