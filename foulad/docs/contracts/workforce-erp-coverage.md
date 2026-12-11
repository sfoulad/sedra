# Workforce and ERP: coverage matrix

Status: assessment for the six specialist intelligence rounds (2026-12-10). Authoritative for what a skill may read or prepare from the accounting system. Updated in the same PR as every round (completion matrix).

## Rules

- Skills reach ERP only through Core capabilities (`finance.*`, `accounting.*`), which use the accounting provider abstraction and the signed ERP gateway. No skill touches an ERP database, and Core adds no second financial calculation: financial figures in a recommendation come from ERP, as decimal strings with the currency.
- Eligibility: a business without an active ERP ledger (package, entitlement, provisioning not ready, `SEDRA_ERP_REAL_MERCHANT_ACTIVATION` off) gets `available: false` with a reason from the capability. A skill then says accounting figures are not available and may add commerce-based figures labelled as estimates from orders. It never shows unavailable accounting data as zero.
- Permissions: ERP reads are manager-level capabilities. A skill's system actor holds the highest role its declared read capabilities require (PR 303); writes and anything sensitive are prepared for a person, never executed by the skill.
- Presentation: every notification states the source of each figure (`supporting[].source`: `accounting` or `commerce_estimate`) so the app can show them differently.

## What exists today (Core capabilities and ERP reports)

`finance.erp_report` reads one ERP report: trial_balance, profit_and_loss, balance_sheet, receivables, vat, general_ledger, customer_statement, supplier_statement, cash_flow, budget_vs_actual, cost_center_pl, bank_reconciliation, fixed_assets, payment_plans. ERP also has inventory_valuation, which Core does not expose yet. Report fields are those of ERP's `reports.py` (for example profit_and_loss: income[], expenses[], total_income, total_expenses, net_profit; receivables: rows[invoice, customer, date, due_date, total, outstanding, credit_note, order_id], total_outstanding; budget_vs_actual: rows[budget, cost_center, account, budget_annual, actual, remaining, used_percent]; cash_flow: opening_cash, movements[], net_change, closing_cash). To be confirmed with ERP before any skill depends on a field (request on issue 39).

Other Core capabilities: `finance.invoices.list/get/document_link`, `finance.quotations.*`, `finance.installments.outstanding`, `finance.expenses.*`, `finance.purchases.status/suppliers/invoice/pay`, `finance.bank.*`, `finance.budgets.set`, `finance.cost_centers.upsert`, `finance.departments.upsert`, `finance.assets.acquire`, `finance.vat.close_period`, `accounting.sync_status`, `accounting.setup_status`, `accounting.retry_failed`, `finance.reconciliation`, `finance.sales_report`.

## Per specialist

| Specialist | Uses today | Add from ERP (existing contracts) | Prepared actions on existing capabilities | Missing contract (request to ERP) |
|---|---|---|---|---|
| Khalid | installments.outstanding, sync_status, sales summary | profit_and_loss, cash_flow, balance_sheet, receivables, budget_vs_actual, cost_center_pl | tasks; accounting.retry_failed (approval) | receivables aging buckets; payables outstanding |
| Sara | orders, preparation | receivables and customer_statement (credit exposure), invoices and quotations (finance.quotations.*), payment_plans | quotation follow-up task; finance.quotations.send (approval) | customer payment behaviour (average days to pay per customer); sales margin per order or product |
| Zain | transactions, unpaid orders | vat, trial_balance, bank_reconciliation, fixed_assets, general_ledger, expenses | finance.vat.close_period, finance.bank.clear (approval) | financial close checklist and period status |
| Ali | inventory levels | inventory_valuation (expose in Core), supplier_statement, finance.purchases.status | finance.purchases.invoice and .pay (approval) | purchase order contract (prepared purchase orders); product profitability and COGS per SKU |
| Maryam | support conversations | customer_statement, invoices, credit-note documents (erp document) | none financial without permission | dispute and refund status per invoice |
| Noor | product content, campaigns | budget_vs_actual and cost_center_pl for a marketing cost centre, expenses summary | promotions draft (no approval) | product profitability and promotional margin impact |

## Khalid Round 1 gap

Khalid's financial health watch uses overdue instalments, ledger sync and refund share only. Review result:
1. Defect, fixed in PR 303: the watch could not read those accounting capabilities at all (the specialist was an operator and they need manager), so it silently reported them unavailable.
2. Remaining gap, proposed as Round 1b: add authoritative profit_and_loss (this month vs last month), cash_flow (closing cash and net change), receivables (total outstanding and overdue share), budget_vs_actual (budgets above a used percentage) to financial health and to the monthly strategic insights, each labelled `accounting`. Without a ledger, keep the existing commerce-based checks labelled `commerce_estimate`.
3. Aging buckets and payables need ERP contracts (above).

## Sara Round 2 result

Implemented against existing contracts: `finance.quotations.list` (quotation follow-up, authoritative), `finance.installments.outstanding` and `finance.erp_report` receivables (instalment reminders and customer credit exposure, labelled `accounting`). Receivables field names (`customer`, `outstanding`, `due_date`) come from ERP's report code and await confirmation from the ERP agent; a missing field produces no finding. Blocked on missing ERP contracts (already requested on issue 39): receivables aging buckets, customer payment behaviour, product profitability per SKU (discount margin impact). Businesses without a ledger keep the commerce skills; ledger skills stay silent.

## Finance intelligence reports integrated

sedra-erp#58 reports are integrated in Core (`finance.erp_report`) and used by Khalid (`manager.ledger_financial_insights`: profit and loss, cash flow, commitments, receivables ageing, budget versus actual) and Sara (receivables ageing, payment behaviour, product and customer profitability). Previously missing contracts (aging buckets, payables, payment behaviour, product profitability, commitments) are now available. Still without a Core consumer: `payables` (Zain, Ali), `customer_profitability` beyond ranking, financial close checklist, dispute and refund status per invoice, purchase order contract. Contract: `workforce-finance-intelligence.md`.

## Zain Round 3 (finance controller)

Sixteen finance skills now consume the reports `vat`, `payables`, `commitments`, `payment_plans`, `receivables`, `receivables_ageing`, `customer_payment_behaviour`, `cash_flow`, `bank_reconciliation`, `cost_center_pl`, `fixed_assets`, `profit_and_loss`, `balance_sheet`, `trial_balance` and `inventory_valuation` (see `workforce-finance-controller.md`). Still requested from ERP on issue 39 and not used until confirmed: `vat_return`, credit-note and debit-note flags, supplier prepayments, depreciation fields, `closed_periods`, `data_integrity`, balance-sheet classification, `monthly_expenses`.

## Ali Round (operations and inventory)

Twelve inventory skills (see `workforce-operations-ali.md`) read `product_profitability` (unit cost per SKU, margin) and `commitments` (open purchase orders, supplier lateness). No purchase order capability exists in Core or ERP, so replenishment is a draft purchase list inside an editable task. Requested from ERP, not used until confirmed: a purchase order contract, item-to-supplier mapping and last purchase price, item quantities on open purchase orders, and goods receipt dates.
