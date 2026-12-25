# Report currency grouping: contract for Sedra Apple, storefront and MCP clients

Status: **Implemented on branch `fix/sales-summary-currency-grouping`, not deployed.** Additive for every
single-currency business; a field becomes `null` only for a business that sold in more than one currency in the period.

## Defect fixed

`reports.sales_summary` (and the capabilities built on the same pattern) summed `total` across all orders and labelled the
sum with the first order's currency. A business with BHD, USD and SAR orders got one number labelled `bhd`.

## Rules

- Amounts in different currencies are **never added**, anywhere, and a total is never labelled with a currency taken from
  one row.
- Per-currency figures are **exact decimal strings** in the currency's minor units: BHD, KWD, OMR, JOD, TND, LYD, IQD 3
  decimals; JPY and similar 0; others (USD, SAR, AED, QAR, EUR ...) 2. Source of truth: `currency_decimals`
  (`tenant.config.get`).
- **No `converted` block.** Core has no authoritative exchange-rate source today (no rate, no rate source, no conversion
  date is stored anywhere), so no conversion is offered and none is invented. If a rate source is added later it will be an
  additive `converted` block that names the rate, its source and the conversion date.
- Legacy single-total fields keep their meaning and JSON number type while **at most one currency** is present. With
  **several** currencies they are `null` and `mixed_currency` is `true`. Read the per-currency array instead.

## reports.sales_summary (Apple decodes some of this via Decimal3)

Additive: `currencies` (array) and `mixed_currency` (bool); `compare_businesses` rows also carry `default_currency_code`. Per `currencies[]` entry, all money as decimal strings:

```json
{
  "currency_code": "bhd",
  "orders": 3, "canceled_orders": 0,
  "revenue": "30.600", "refunded": "0.100", "net_revenue": "30.500", "average_order_value": "10.200",
  "by_day": [{ "day": "2026-12-01", "orders": 2, "revenue": "30.300" }],
  "top_products": [{ "title": "Tea", "units": 3, "revenue": "10.101" }]
}
```

Top level (unchanged names): `period`, `orders`, `canceled_orders`, `truncated` (counts, never null) and the legacy fields

| field | one currency (or none) | several currencies |
|---|---|---|
| `currency_code` | the currency (`null` when no orders) | `null` |
| `revenue`, `refunded`, `net_revenue`, `average_order_value` | number (as before) | `null` |
| `by_day[].revenue` | number | `null` (`orders` per day is kept) |
| `top_products` | list (revenue numbers) | `[]` |

When mixed, a `note` string is added. Apple: decode the legacy fields as optional numbers (`Decimal3?`) and prefer
`currencies[]`, where every amount is a string.

## reports.compare_businesses

Per business: `currencies[]` (`currency_code`, `orders`, `revenue`, `average_order_value` as strings), `mixed_currency`; legacy
`currency_code`, `revenue`, `average_order_value` are `null` when that business is mixed. New top level: `sorted_by`
(`revenue` only when every business reports the same single currency, otherwise `orders`) and `totals_by_currency[]`
(`currency_code`, `businesses`, `orders`, `revenue`). The existing note stays.

## reports.daily_briefing

Additive `mixed_currency`; `today` and `yesterday` gain `by_currency[]` (`currency_code`, `orders`, `revenue` string,
`vs_last_week_pct`). `currency_code` is now the currency actually sold (or the business default when nothing was sold), not
always the business default; `null` when mixed. `today.revenue`, `yesterday.revenue` and both `vs_last_week_pct` are `null`
when mixed (the comparison is per currency inside `by_currency`).

## marketplace.payouts.summary and marketplace.vendors.list

- `payouts.summary`: each `vendors[]` line gains `currencies[]` (`currency_code`, `orders`, `sales`, `commission`, `payable`,
  `pending`, strings) and `mixed_currency`; the legacy `currency_code`, `sales`, `commission`, `payable`, `pending` are `null`
  when the vendor was paid in several currencies. New `totals_by_currency[]` across vendors.
- `vendors.list`: each vendor gains `sales_30d_by_currency[]` (`currency_code`, `orders`, `sales` string) and
  `mixed_currency`; `sales_30d` is `null` when mixed.

## Unchanged and already per currency

`reports.business_overview`, `finance.sales_report`, `finance.transactions`, `finance.marketplace`, `finance.offline_summary`
(now summed exactly), `finance.reconciliation`, `payments.summary`, `reports.sales_by_channel`, `reports.product_performance`
(now summed exactly), `promotions.performance` (now summed exactly), the admin finance, analytics and overview routes. See
`docs/currency-aggregation-audit.md`.

## App API rollout (older app builds)

`POST /sedra/app/invoke/:capability` is the only surface with this behaviour. MCP, the agent API and admin always get the
shapes above.

- A build that reads per-currency figures sends `X-Sedra-Currency-Reports: grouped` and gets the shapes above (legacy
  money `null` when mixed; `by_day[].revenue` `null`; `top_products` `[]`).
- Without the header (every iOS/macOS build up to 114), a mixed business's legacy money fields are filled from **one**
  currency, labelled with it: the business's default currency if it sold in it, else the currency with most orders.
  Counts (`orders`, per-day orders) stay totals. `vendors.list` `sales_30d` is the business default currency's sales or
  `null`, because older builds label it with that currency. `currencies[]` and `mixed_currency` are unchanged.
- **Limit:** older builds show only that one currency and do not necessarily show the `note`. Retire the fallback once
  builds that send the header are the minimum in use.
- `reports.daily_briefing` needs no fallback: its money fields are already optional in the app.

## Consumers inside Core

Workforce skills that read `reports.sales_summary` or `reports.daily_briefing` (sales trend, anomaly watch, demand outlook,
strategic insights, financial health watch, discount impact, daily briefing) skip their judgement with reason
`mixed_currency` instead of reading a null as zero. Expense skills consider business-currency expenses only.
