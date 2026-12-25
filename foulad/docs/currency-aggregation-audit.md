# Currency aggregation audit (2026-12-25)

Rule: money in different currencies is never summed, and a total is never labelled with a currency taken from a first row.
Scope: Core report, summary, dashboard, MCP capability and app-API code under `apps/backend/src`. Excluded by agreement:
the MCP gateway tools and `erp/finance-reports.ts` (other agents). Paths are relative to `apps/backend/src`; line numbers are
at the fix commit.

## Defects found and fixed in this PR

| Where | Finding | Status |
|---|---|---|
| `lib/foulad/capabilities/commerce-ops.ts` `salesSummary` (now `lib/foulad/currency-reports.ts:14` `summariseSales`) | `revenue`, `refunded`, `by_day`, `top_products` summed over all orders, `currency_code` from `valid[0]` | Fixed: per-currency exact groups, legacy fields null when mixed |
| `commerce-ops.ts` `reports.compare_businesses` (`:300`, `currency-reports.ts:77`) | Used the mixed sum and first-row label per business, then sorted businesses by revenue across currencies | Fixed: per-currency lines, `totals_by_currency`, sorted by orders unless all share one currency |
| `capabilities/marketplace.ts` `reports.daily_briefing` (`:363`, `currency-reports.ts:135`) | Today and yesterday revenue and `vs_last_week_pct` summed across currencies and labelled with the business default. The order query did not even select `currency_code` | Fixed: per currency, field selected, legacy fields null when mixed |
| `marketplace.ts` `marketplace.payouts.summary` (`:173`, `currency-reports.ts:95`) | Grouped by vendor only; sales, commission, payable and pending summed across currencies, label from the vendor's first share | Fixed: grouped by vendor and currency, `totals_by_currency` |
| `marketplace.ts` `marketplace.vendors.list` (`:40`, `currency-reports.ts:88`) | `sales_30d` summed a vendor's shares across currencies with no label | Fixed: `sales_30d_by_currency`, `sales_30d` null when mixed |
| `lib/foulad/workforce/skills/finance-expense-anomalies.ts:37` | Summed all expenses and labelled with `expenses[0].currency_code` | Fixed: business-currency expenses only |
| `lib/foulad/workforce/finance-loaders.ts:21` (used by recurring expenses, cash forecast) | Expense rows of every currency fed one total labelled with the business currency | Fixed: business-currency expenses only |
| Workforce skills reading `reports.sales_summary` / `daily_briefing`: `sales-trend.ts`, `sales-anomaly-watch.ts`, `demand-outlook.ts`, `strategic-insights.ts`, `financial-health-watch.ts`, `discount-impact.ts`, `daily-briefing.ts` | Would read a null legacy field as 0 (false "sales fell 100 percent" alerts) | Fixed: skip with reason `mixed_currency`; the briefing prints per-currency lines |
| `capabilities/intelligence.ts` `productPerformance` (`:84`), `finance.offline_summary` (`:221`); `capabilities/merchant-ops.ts` `promotions.performance` (`:272`) | Already grouped per currency, but summed with floats | Fixed: exact sums, same shape and types |
| `admin/routes/sedra/page.tsx` | Showed `sales_30d.revenue` labelled with the business default, with BHD-or-2 decimals | Fixed: one labelled figure per currency, each with its own decimals |
| `lib/foulad/workforce/skills/discount-impact.ts` | Added discount totals across currencies before looking at the currency | Fixed: skips with `mixed_currency` |

## Fixed in the follow-up audit

| Where | Finding | Status |
|---|---|---|
| `lib/foulad/erp/feed.ts` inbound reconciliation | Amounts of all currencies added on both sides; a row matched on the number alone | Fixed: compared per currency (`totals.feed.*.by_currency`); with an ERP that predates it and several currencies, counts and rows only |
| `capabilities/intelligence.ts` `productPerformance` sort by revenue | Ranked amounts of different currencies against each other | Fixed: ranked within each currency; `limit` bounds the whole list, shared between currencies |
| `lib/foulad/reporting.ts` `salesTransactions` sort by total; `lib/foulad/analytics.ts` `salesByBusiness` | Same | Fixed: currency first, then amount |
| `lib/foulad/workforce/finance-loaders.ts` cash forecast | Instalments of a foreign-currency plan added to ledger-currency cash | Fixed: those invoices are counted from their ledger-currency open balance |
| `lib/foulad/workforce/skills/receivables-followup.ts` | Instalment amount shown without its currency | Fixed |

## Checked, already correct (grouped by currency, exact)

| Where | Basis |
|---|---|
| `lib/foulad/reporting.ts:551` `salesReport` / `aggregate` (`:506`), `shareAgg` (`:647`), `vendorSales` (`:712`), `merchantMarketplaceSales` (`:848`), `commissionsReport`, `platformOverview` | Map keyed by `currency_code`, MathBN sums. Backs `reports.business_overview`, `finance.sales_report`, `finance.marketplace`, app dashboard and admin finance |
| `capabilities/intelligence.ts` `compareByCurrency`, `withAov` | Per currency row |
| `lib/foulad/dashboard.ts:34,73` | Per-currency rows from `salesReport` |
| `lib/foulad/merchant-payments.ts:268` `merchantPaymentSummary` (`payments.summary`) | SQL `group by currency_code, provider_id` |
| `lib/foulad/participation.ts:343` `salesByChannel` (`reports.sales_by_channel`) | SQL selects and groups `currency_code` |
| `lib/foulad/analytics.ts:22,45,64` (admin analytics, overview, finance) | SQL `group by ... currency_code` |
| `lib/foulad/billing.ts:293` `platformRevenue` | SQL `group by mode, currency_code` |
| `lib/foulad/expenses.ts:527` `sqlTotals` (`finance.expenses.summary`, sales report expenses) | SQL `group by currency_code` |
| `lib/foulad/booking/reports.ts:39` `bookingReport` (`bookings.report`) | SQL `group by status, currency_code` / `group by currency_code` |
| `lib/foulad/reconciliation.ts:76` `reconcile` (`finance.reconciliation`) | Row per payment with its own `currency_code`; no totals |
| `capabilities/marketplace.ts` `marketplace.vendor_orders.list` | Row per share with its own currency |
| `lib/foulad/offline-payments.ts:150-222`, `refund-lock.ts:72`, `external-refunds.ts:78`, `capabilities/orders.ts:60,178,181` | Sums over the refunds, captures or lines of ONE payment or order (one currency) |
| `api/foulad/app/admin/overview`, `admin/analytics`, `api/admin/foulad/overview/route.ts` | Pass through the capabilities above (the last embeds `reports.sales_summary`; additive fields flow through) |

## Not changed (out of scope or not money)

| Where | Reason |
|---|---|
| `lib/foulad/erp/*`, ERP-backed workforce skills (`finance-monthly-briefing`, `finance-financial-ratios`, `finance-cost-centre-pl`, `finance-payables-ageing`, `finance-customer-credit-risk`, `finance-bank-reconciliation-gap`) | ERP reports are single-ledger-currency and carry `currency`; the ERP report path is owned by another agent. Revisit if a multi-currency ledger ships |
| MCP gateway `tools.ts` | Owned by another agent; it forwards capability output without summing |
| `workforce/finance-forecast.ts`, `inventory-replenishment-plan.ts` | Single business-currency inputs (ERP and catalog costs) |
| `subscriptions/refunds.ts:65,502`, `shopper-phone/admin.ts:34` | One invoice (one currency) / USD cost estimates |
| Unit counts (`total_units_stocked`, notification totals, byte totals) | Not money |

| MCP widgets / output schemas, storefront | The gateway declares no output schema or widget for these reports; the storefront reads none of them |

## Exchange rates

Core stores no exchange rate, rate source or conversion date (searched `exchange_rate`, `fx`, `conversion_rate` across
`src`). No `converted` block is produced anywhere; see `docs/contracts/report-currency-grouping.md`.

## Tests

`lib/foulad/__tests__/currency-grouping.unit.spec.ts` (mixed BHD + USD + SAR + JPY fixture: exactness, no mixed sum, no
first-row label, legacy single-currency shape) and `integration-tests/http/report-currency-grouping.spec.ts` (same fixture
through the capability pipeline on Postgres). `vendor-seat-isolation.spec.ts` (single-currency legacy shape) is unchanged.
