Completed accounting features are usable (owner instruction 2026-12-05).

- `features.invoices_full`, `banking`, `vat_reports`, `quotations` and `purchasing` change from `availability: planned` / `enforcement: planned` to `available` / `enforced`, with `unset_value: true` (a plan that does not set them includes them) and `beta: true`. They still depend on `features.erp_accounting`.
- Additive: entitlement definitions gain an optional `beta` boolean. In the public commercial catalogue these keys now return `availability: "available"`, `label: "beta"`, `beta: true` (on `capabilities[]` and `capability_definitions[]`), and `included: true` for plans that leave them unset. Apple reads `label` / `beta`.
- A plan that sets one of these keys to `false` refuses writes gated on it with 403 `not_in_plan` (`details.feature`). `finance.erp_report` now refuses `vat` when `vat_reports` is false and `bank_reconciliation` when `banking` is false; a business with no ledger on an including plan still gets `erp_not_active`.
- Unchanged and still planned: `installments`, `fixed_assets`, `budgets`, `cost_centers`, `multi_currency_accounting` (no Core capability yet).
