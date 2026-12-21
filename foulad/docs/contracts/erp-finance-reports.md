# ERP finance reports (read only, Beta)

Capability `finance.erp_report`, route `GET /sedra/app/businesses/{tenant}/finance/reports/{report}` (also `/foulad/app/...`), MCP tool `finance_erp_report`. Core is a thin layer: ERP computes every number from the business's ledger (ADR 0021). Core validates, checks the ERP binding, asks ERP over the signed gateway (`erpReport`) and returns the numbers as decimal strings. Nothing is cached or stored. Reads only; no writes.

Access: manager or owner (scope `reports:read`); vendor seats refused. The VAT report also needs the plan feature `features.erp_accounting` ; since 2026-12-05 the `vat` report also needs `features.vat_reports` and `bank_reconciliation` needs `features.banking` (both available and enforced; unset in a plan means included, an explicit false refuses with 403 `not_in_plan`, `details.feature`). A business without a ledger still gets `erp_not_active`.

## Request
`{report}` is one of `vat`, `bank_reconciliation`, `cash_flow`, `supplier_statement`, `customer_statement`, `receivables`, `trial_balance`, `profit_and_loss`, `balance_sheet`, `general_ledger`, `fixed_assets` (as of the end date), `budget_vs_actual` and `cost_center_pl` (period), `payment_plans` (as of the end date). Added 2026-12-11 (ERP sedra-erp#58, live): `receivables_ageing`, `payables`, `commitments` (as of the end date), `customer_payment_behaviour`, `product_profitability` and `customer_profitability` (period). Schemas and synthetic examples: sedra-erp `docs/core-contracts/erp-reports-finance-intelligence.md`. Core passes the net list price on an invoice line only where a promotion or discount applied (`list_price`, never below the charged price); a line without it reports 0 `discount_given`, which means not recorded, never that no discount was applied. Added 2026-12-16 (ERP sedra-erp main, `erp-reports-finance-extensions.md` and `erp-tax-registration.md`): `vat_return` (period; needs `from` and `to`, or a period) and `closed_periods` (as of the end date). `vat_return` returns the period's sales and purchases by tax class (money as decimal strings, `documents` as integers), `reconciliation` against the `vat` report and, once a return was recorded with `finance.vat.close_period`, a `lifecycle` block (filing status, `net_payable`, `paid`, `refunded`, `outstanding`, `payments`). It also needs `features.erp_accounting` and `features.vat_reports`; `closed_periods` (the VAT filing calendar) is gated the same way, and both are manager or owner only (viewers and operators get 403). Core sends the requested period unchanged and does not clamp it to the VAT registration dates: for a period that straddles the registration date the figures are exactly what ERP computes. Core adds `notes: { computed_from: "ledger", submission_to_authority: false, record_filing_with: "finance.vat.close_period" }`; nothing is submitted to the tax authority and `nbr_mapping` stays `not mapped`. An ERP that has not deployed these reports answers 422, which is `erp_report_invalid` here. `lifecycle` is read-only: Core still sends no VAT payment event (default-off, waiting for ERP #86 ENABLE evidence). Earlier reports added 2026-12-10; they read what ERP already computes, Core adds no accounting.

Query: either `period` (`today`, `this_month` (default), `last_month`, `this_quarter`, `last_quarter`, `this_year`, `last_year`; business timezone) or `from` and `to` (YYYY-MM-DD, inclusive; at most 400 days). Reports as of a date (`trial_balance`, `balance_sheet`, `receivables`, `bank_reconciliation`) use only the end date. Also: `party_id` (required for the two statements), `account` (required for `general_ledger`), `statement_balance` (decimal string, `bank_reconciliation` only).

`party_id` (definitive; ERP matches it against the party's Sedra id):
- `customer_statement`: the Sedra customer id (`cus_...`), as `customers.list` / `GET .../customers` return it in `customers[].id`. Walk-in sales are booked to ERP's walk-in customer and have no statement.
- `supplier_statement`: the `supplier_id` the business used on its supplier bills, as `finance.purchases.suppliers` (`GET .../finance/purchasing/suppliers`) returns it in `suppliers[].party_id`.
- An id ERP has no party for answers like any other ERP refusal of the request (no made-up figures).

## Response (200)
Active ledger:
`{ available: true, status: "beta", source: "erp", report, currency: "BHD", period: { preset, from_date, to_date }, data: { ...ERP figures }, notes? }`. Every amount in `data` is a decimal string with 3 decimals; ERP's own fields are kept (see sedra-erp `reports.py`). `vat`: `output[]`, `input[]`, `total_output`, `total_input`, `net_payable`, and `notes: { computed_from: "ledger", filing_supported: false }`. Never add amounts of different currencies.

No active ERP binding (any business that is not an ERP business, or whose ledger is not ready):
`{ available: false, status: "beta", reason: "erp_not_active", detail, report, period, data: null }`. `detail` is one of `disabled`, `not_test_business`, `not_in_plan`, `ledger_none`, `ledger_not_ready`, `gateway_not_configured`, `unknown_tenant`. Never a number.

## Errors
| Status | details.reason | When |
| --- | --- | --- |
| 422 | `erp_report_invalid` (`field`) | Bad dates, period and from/to together, a parameter the report does not use, or ERP refuses the request. Over the capability/MCP channel the same error is `invalid_input` (400). Unknown `{report}` is 400. |
| 404 | `erp_report_not_found` | ERP has no such account or party. |
| 503 + `Retry-After: 30` | `erp_retryable` | ERP busy or unreachable. |
| 503 | `erp_report_failed` | ERP rejected the call permanently (a service fault, not retryable by the caller). |

Responses carry `Cache-Control: no-store`.

## ERP requests (not built in Core)
- VAT return: preparation (`vat_return`) and the period lock (`finance.vat.close_period`, `closed_periods`) exist. Submission to the tax authority is not built and NBR box mapping is `not mapped` in ERP (the NBR manual could not be retrieved); the `vat.manage` permission stays reserved.
- `bank_reconciliation` and `cash_flow` take no bank account filter; per-account reconciliation needs an `account` parameter in ERP.
- `bank_reconciliation` also returns `unposted_reconciling_items` (additive, from Core, not the ledger): `{ items: [{ event_id, type, source_id, amount, currency, date, direction }], totals: [{ currency, count, in, out }], count, has_more }`. These are refunds and chargebacks paid out after the books started for orders invoiced before them (`reconciliation_required`, see accounting-setup.md). They explain the difference between the statement and the ledger until ERP can post them. Items dated after the report's end date (UTC) are left out; totals are exact decimal strings over every item; the list shows the oldest 200 (`has_more`).
- Movement-level view of the same items: `finance.bank.reconciliation_movements` (accounting-setup.md, "Reconciliation movements"). The `bank_reconciliation` report is unchanged.
- `supplier_statement` / `customer_statement` have no list of parties in ERP; Core supplies ids from its own records.

## Assets, budgets and instalments (additive, Beta, 2026-12-10)

No new ERP development. Core reads and sends what ERP already has live:

- Assets: record with `finance.assets.acquire` (`asset.acquired`), read the register with the `fixed_assets` report (rows: asset, name, category, purchase_date, cost, accumulated_depreciation, book_value, status; totals).
- Budgets: set with `finance.budgets.set` (`budget.set`) and `finance.cost_centers.upsert` (`cost_center.upserted`), read with `budget_vs_actual` (rows: budget, cost_center, account, budget_annual, actual, remaining, used_percent) and `cost_center_pl` (rows: cost_center, income, expenses, net). Both take `from` and `to`.
- Instalments: `orders.create` accepts `installments {count 2-12, interval_days 7-92}`. Core keeps only the terms on the order; when the invoice is sent, the schedule (equal instalments, first due on the invoice date, the last carrying the rounding difference) goes in ERP's existing `payment_plan` field on `order.invoiced`, computed from the invoice total so it always adds up. Read the schedules back with the `payment_plans` report. Orders without terms are unchanged.
- Outstanding instalments: `GET /sedra/app/businesses/{tenant}/finance/installments/outstanding?to=YYYY-MM-DD&status=overdue|upcoming|partial` (capability `finance.installments.outstanding`, managers) returns `instalments` (invoice, order_id, customer, currency, due_date, amount, paid, remaining, status), `counts` and `overdue_total_bhd`, derived from the `payment_plans` report. A business without a ledger gets `available: false`.
