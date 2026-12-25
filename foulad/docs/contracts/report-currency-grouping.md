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

## App API rollout (older app builds, temporary)

`POST /sedra/app/invoke/:capability` is the only surface with this behaviour. MCP, the agent API and admin always get the
shapes above. A build that reads per-currency figures sends `X-Sedra-Currency-Reports: grouped` and gets them too.

Without the header (every iOS/macOS build up to 114), a single-currency business is unchanged. For several currencies no
single figure is served, because those builds would show it as the business total:

| Capability | Without the header | What build 114 shows |
|---|---|---|
| `reports.sales_summary` (mixed) | 422 `unprocessable`, `details.reason` `app_update_required`, en/ar `user_message` | business screen: "Sales, 30 days" and "Orders" read "—" |
| `marketplace.payouts.summary` (any vendor mixed) | same refusal | the "Owed to vendors" section is not shown |
| `reports.compare_businesses` (any business mixed) | same refusal | not called by build 114 |
| `marketplace.vendors.list` | `sales_30d` is `null` unless all of the vendor's sales are in the business's default currency (the label the app uses) | the vendor's sales line is omitted |
| `reports.daily_briefing` | unchanged shapes above (money `null` when mixed) | figure omitted or "—" |

Build 114 does not print the refusal text on the two screens above (it shows a dash or omits the section).

**Removal.** This handling is temporary. Remove it only when every client version Sedra still supports sends
`X-Sedra-Currency-Reports: grouped` (that is, older builds are no longer supported).

**Not covered by the header.** `GET /sedra/app/admin/overview` already returns one row per business and currency; build
114's business list shows the first of a business's rows, with its currency code. The per-currency totals and charts
there are correct. To be fixed in the app.

## Consumers inside Core

Workforce skills that read `reports.sales_summary` or `reports.daily_briefing` (sales trend, anomaly watch, demand outlook,
strategic insights, financial health watch, discount impact, daily briefing) skip their judgement with reason
`mixed_currency` instead of reading a null as zero. Expense skills consider business-currency expenses only.
