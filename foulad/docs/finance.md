# Sedra financial reporting

Sedra reports money in three separate domains. Their amounts are never added together, and amounts in different currencies are never combined.

| Domain | Source | Whose money | Endpoints |
| --- | --- | --- | --- |
| A. Merchant sales | Medusa orders (`raw_*` totals) and `foulad_booking` | The merchant's. It is **never** Sedra revenue. | `/sedra/app/admin/finance/sales`, `/admin/finance/transactions`, `/businesses/{t}/reports/sales`, `/businesses/{t}/reports/transactions` |
| B. Sedra subscriptions | `foulad_billing_account`, `foulad_billing_invoice`, `foulad_billing_ledger` | Sedra's (live mode only) | `/sedra/app/admin/finance/subscriptions` |
| C. Marketplace commissions | `foulad_vendor_order` shares | Sedra's when `commission_recipient = sedra` (the Sedra Marketplace). Otherwise it belongs to the marketplace operator. Vendor payables belong to the vendors. | `/sedra/app/admin/finance/commissions`, `/businesses/{t}/reports/marketplace` |
| D. Sedra platform overview | B plus Sedra's share of C | Sedra's | `/sedra/app/admin/finance/overview` |

`/sedra/app/admin/finance` and `/sedra/app/admin/analytics` keep their original fields, which are unfiltered. In addition, `/finance` returns `reports.{merchant_sales, subscriptions, marketplace_commissions, sedra_platform}` and `/analytics` returns `report`; both are built with the filters below.

**Marketplace vendor seats.** The business-wide sales and finance reports cover every vendor and the business's own sales, so a vendor seat cannot read them: `GET /businesses/{t}/reports/sales`, `/reports/transactions` and `/reports/marketplace` answer 403 `forbidden` ("Not available to marketplace vendor accounts"), exactly as `finance.sales_report`, `finance.transactions`, `finance.marketplace`, `finance.reconciliation`, `finance.offline_summary`, `reports.product_performance` and `reports.sales_by_channel` do (they are not vendor-aware). A vendor seat's own figures come from `reports.sales_summary`, `reports.daily_briefing`, `reports.business_overview` (attention and counts only), `marketplace.payouts.summary`, `marketplace.vendor_orders.list`, `finance.expenses.*` (its own expenses) and `orders.get` (its own items, amounts and tax lines), the dashboard route, all of which are scoped to the vendor's own share.

## Filters (the same on every report)

| Filter | Meaning |
| --- | --- |
| `from`, `to` | ISO instants. `from` is inclusive and `to` is exclusive. The default period is the last 30 days; the maximum is 5 years. |
| `timezone` | IANA name, default `UTC`. Buckets are calendar periods in that timezone. Merchant reports default to the business's timezone. |
| `interval` | `day`, `week` (weeks start on Monday), `month`, `quarter` or `year`. |
| `environment` | `production` (default) or `sandbox`. Sandbox covers sandbox payment providers, QA businesses (`qa-*`) and sandbox billing. It is never mixed into production figures. |
| `tenant`, `currency`, `channel` | `channel` is `website`, `marketplace` or `vending`. |
| `category` | `product` or `reservation`. |
| `payment_provider`, `payment_status` | Merchant sales only. |
| `marketplace`, `vendor`, `settlement_status` | Commissions only. |
| `plan`, `status`, `invoice_status` | Subscriptions only. |
| `limit`, `cursor`, `sort` | Transaction lists only. |
| `include_canceled` | Transaction lists only. With an unpaid `payment_status` (`not_paid` or `partially_paid`), canceled orders and reservations are left out unless this is `true`. Other filters keep canceled rows (marked `canceled: true`) unless it is `false`. |

The summary, the series, the breakdowns and the transaction list are all computed from one filtered row set, so they always agree. The core acceptance suite checks this. An unpaid transaction list leaves canceled rows out by default (see `include_canceled`), because a canceled order is never waiting for payment; the summary already excludes canceled rows from every amount, so the figures still agree.

## Test businesses

Internal test businesses are excluded from every production figure: merchant sales, transactions, commissions, subscriptions, the platform overview, admin analytics and the merchant counts in `/admin/overview` (`businesses.total` counts real businesses; `businesses.test_businesses` counts test ones). A business is a test business when its handle starts with `qa-` or `settings.test_business` is true. Their data appears only under `environment=sandbox`. The super-admin overview's activity, error, approval and waiting-list figures use the authoritative flags only (no handle rule) and also exclude test identities; see [platform-metrics.md](platform-metrics.md).

## Merchant sales definitions

- **gross_sales**: item price × quantity, before discounts, shipping and tax. For reservations, the service price.
- **net_sales**: gross_sales − discounts − refunds.
- **total_sales**: what the customer is charged (items − discounts + shipping + tax).
- **paid**: payments captured. **outstanding**: total_sales − paid, counted only where positive.
- Canceled orders and reservations are counted in `canceled_count` and excluded from every amount.
- Orders are dated by `created_at`. Reservations are dated by booking time, not by appointment time.
- **No double counting.** Each marketplace order belongs to the marketplace business, because it is placed on that business's sales channel, and is counted once there. Vendor shares (`breakdowns.by_vendor`) are allocations inside those orders and are never added to sales.
- `processing_fees` is `null` until the payment providers report fees.

## Subscriptions

- **MRR** = the monthly price, or the yearly price ÷ 12, summed over `active` and `past_due` accounts on a priced plan. Trialing, complimentary, suspended and cancelled accounts are excluded. An annual payment is never counted as one month's revenue.
- **ARR** = MRR × 12.
- **invoiced**: invoices issued in the period.
- **collected**: ledger `invoice_paid` minus refunds and credits.
- **recognized**: paid invoices spread pro rata over their service period.
- **churn_rate** = cancellations in the period ÷ accounts active at the start of the period. Lifecycle dates are recorded from 2026-11-29 on.
- Live billing is not active (`live_billing_active: false`), so production subscription figures are zero.

## Commissions

Each share stores, at order time, its rate, its basis (the vendor line subtotal), its recipient and its settlement status (`pending`, then `payable`, then `settled`; `reversed` if the order is canceled). Changing a rate later never changes these historical records.

`POST /sedra/app/admin/marketplace/vendor-orders/{id}/settle {reference, confirmed: true}` records a payout that has actually been made. It needs a bank or provider reference, and only a share in the `payable` state can be settled. Sedra never moves money.

## Platform overview

`gross_platform_revenue` = recognized subscription revenue + Sedra Marketplace commission, per currency. `net_platform_revenue` additionally subtracts refunds and credits.

The overview excludes:
- merchant sales,
- vendor payables,
- commission earned by marketplaces that merchants run,
- test data.

Costs are not tracked, so `platform_costs` and `profit` are `null` and are not estimated.

## Performance

The backend runs on a small CPU share, and a long report blocks every other request in the process (see the
`backend_event_loop` check in `runbook.md`). The reports therefore:

- read order money with SQL: the order's current-version items, tax lines, adjustments, shipping methods, credit lines
  and stored `order_summary`. The item, discount, shipping and tax totals use the engine's own decimal operations,
  in the engine's order (`decorateCartTotals` and its helpers), restricted to the four figures the reports use. When
  an order has no complete summary, the whole engine runs. The figures are therefore identical to the engine's.
  Tax-inclusive prices are divided by (1 + rate) in exact decimal arithmetic. The database could not do that division
  with the same rounding, which is why the totals are not summed in SQL;
- keep memory flat. Orders are read 200 at a time, one query at a time, because the connection pool is shared with
  the store API. Only the money figures of each order are kept; the engine objects are dropped;
- run at low priority. The computation runs in slices of at most 8 ms. After each slice it pauses for as long as it
  worked (`SEDRA_REPORT_PAUSE_MS`, default 8; 0 only yields). This leaves at least half of the process's CPU time to
  the store API, which shares the process: a report takes longer, but store requests keep moving;
- build `GET /sedra/app/admin/finance` from one set of reads per request. The platform overview reuses the subscriptions
  and commissions reports, and the commissions report reuses the sales report's order rows. This is a per-request memo,
  not a cache: nothing is kept between requests, so every request reads current data and nothing needs invalidating;
- read only the businesses that have a billing account, and only their invoices (filtered in the database).

**Period bound.** A report covers at most 20,000 orders, counted after the tenant and currency filters. Set
`SEDRA_REPORT_MAX_ORDERS` to change the bound. The orders are counted before anything is loaded. A larger period is
refused with HTTP 422 and `error.code = report_window_too_large`, with `details.orders` and `details.max_orders` and
`user_message` "Choose a shorter period" / "اختر فترة أقصر". This protects the backend process, which also serves
the store API. This applies to every sales-based report: admin finance, sales, transactions, commissions, analytics
and the business reports.

`integration-tests/http/finance-report-equality.spec.ts` seeds varied data and checks that every report is identical
to the previous implementation (kept in `integration-tests/http/fixtures/reporting-reference.ts`).

## Precision

All money is computed with exact decimals (Medusa `MathBN`) and returned as strings with the currency's precision; BHD has 3 decimals.

## Merchant expenses and profit before tax

Merchants record their own expenses (`finance.expenses.*`, `/businesses/{t}/finance/expenses`; contract in
`docs/contracts/merchant-expenses.md`). They are the merchant's money, never Sedra revenue, and they are not a tax figure.

- Expenses are recorded in the business currency with its decimals. Sums are exact (Postgres `numeric`, then `MathBN`),
  per currency.
- An expense has a calendar date in the business timezone. It counts in a period when the start of its date falls in
  `[from, to)`.
- `expenses_total`: the business's own expenses in the period (deleted ones excluded; vendor seats' expenses are
  separate).
- `expenses_cost_total`: expenses at cost, that is gross minus recoverable input VAT (`recoverable_vat_total`); non-recoverable
  VAT (`non_recoverable_vat_total`) stays part of the cost.
- `net_before_tax = net_sales - expenses_cost_total`, in the same currency only (equal to `net_sales - expenses_total`
  when no expense carries recoverable VAT). The sales report and the business overview
  add these for managers and owners (never for marketplace vendor seats), without changing existing fields.
- `net_before_tax` is `null` when the sales are filtered by channel, payment method, payment status or category.
- Test businesses' expenses count only in the sandbox environment.
- `reporting.ts` is unchanged, so the finance equality suite is unaffected. The fields are added by `withExpenses`
  (`lib/foulad/expenses.ts`) in the merchant-facing handlers.
