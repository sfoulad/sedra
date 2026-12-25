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

**Status: TEMPORARY.** The layer below exists only for app builds that do not yet send `X-Sedra-Currency-Reports: grouped`.
It is one function (`legacyAppReport`, `lib/foulad/currency-reports.ts`), one flag (`LEGACY_CURRENCY_REPORTS_FALLBACK`,
`lib/foulad/app-client.ts`) and one block in the app invoke route. Both carry a `REMOVE-WHEN:` comment.

`POST /sedra/app/invoke/:capability` (and its legacy twin `/foulad/app/...`, the same handler) and
`GET /sedra/app/admin/overview` are the only surfaces with this behaviour. MCP, the agent API (`/sedra/agent`, `/foulad/agent`, used by the MCP gateway) and
admin always get the shapes above, whatever headers they send. A build that reads per-currency figures sends
`X-Sedra-Currency-Reports: grouped` and gets them too. Only the exact value `grouped` (any letter case, surrounding spaces
ignored; for a repeated header the first value) opts in; any other value, an empty one, or no header is the older view.

Without the header (every iOS/macOS build up to 114), a single-currency business is unchanged. For several currencies no
single figure is served, because those builds would show it as the business total. The fields of a mixed-currency
business, as an older build now sees them:

| Capability | Without the header | What build 114 shows |
|---|---|---|
| `reports.sales_summary` (mixed) | 403 `forbidden`, `details.reason` `app_update_required`, `details.legacy_currency_view` true, en/ar `user_message`; no report data | business screen: "Sales, 30 days" and "Orders" read "-", also after an earlier successful load |
| `marketplace.payouts.summary` (any vendor mixed) | same refusal | the "Owed to vendors" section is not shown, also after an earlier single-currency period |
| `reports.compare_businesses` (any business mixed) | same refusal | not called by build 114 |
| `marketplace.vendors.list` | `sales_30d` is `null` unless all of the vendor's sales are in the business's default currency (the label the app uses); `sales_30d_by_currency` and `mixed_currency` stay; `meta.legacy_currency_view` true when any vendor was changed | the vendor's sales line is omitted |
| `GET /sedra/app/admin/overview` (any business mixed) | 200 without `sales`, with `legacy_currency_view: true` | platform sales totals, charts and the per-business figures are not shown |
| `reports.daily_briefing` | not part of the layer: the shapes above (money `null` when mixed, `orders` is the all-currency count) | figure omitted or "-" |

The status is 403 because those builds keep the last loaded figure after a failed reload for every status except 403 and
404 (`Loadable.dropsStaleValue`). Currency detection reads every order of the period, not only the newest page
(`truncated` is now always `false`). `by_business` rows are ordered by currency, then gross: amounts of different
currencies are never ranked against each other.

There is no longer any one-currency figure for a mixed-currency business, so there is no "primary currency" and no
all-currency `orders` count printed beside one currency's money: a mixed report is refused whole. (An earlier revision of this
branch chose one currency for old builds; that was removed and must not return.) The business's default currency is looked
up only for `marketplace.vendors.list`, and only when `tenant` is a string; a failed or impossible lookup leaves the default
empty (every vendor with sales is then shown without `sales_30d`) and never turns a successful read into an error.

Build 114 does not print the refusal text on those screens (it shows a dash or omits the section).

**Marker.** `meta.legacy_currency_view: true` (additive) is set on a successful response when the layer changed the answer
(a vendor's `sales_30d` removed), and `error.details.legacy_currency_view: true` on the `app_update_required` refusal. It is
absent when the layer passed the answer through unchanged and for clients that send the header. Count it to see how many
header-less calls still reach these four capabilities.

**Turning it off.** Set `SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK=false` (also `0`, `off`, `no`; any other value or unset means
on) on the backend and restart (read once at start). Header-less builds then receive the grouped shapes above: for a
multi-currency business the legacy money fields are `null`, which builds up to 114 decode as required numbers, so those
builds show an error or an empty screen instead of the refusal. Turn it off only when no supported build lacks the header.

**Removal (REMOVE-WHEN).** Remove the layer (`legacyAppReport`, `LEGACY_APP_REPORTS`, the route block, the flag, its
registry entry and these paragraphs) only when the minimum supported Sedra Apple build is greater than or equal to the first
build that sends `X-Sedra-Currency-Reports: grouped`. **That build number is not known yet: Apple has been asked.** Record it
here when Apple answers; do not guess it, and do not remove the layer before it is recorded.

## Consumers inside Core

Workforce skills that read `reports.sales_summary` or `reports.daily_briefing` (sales trend, anomaly watch, demand outlook,
strategic insights, financial health watch, discount impact, daily briefing) skip their judgement with reason
`mixed_currency` instead of reading a null as zero. The same skip applies when two compared periods (sales trend, strategic
insights) each sold in one currency but not the same one. Expense skills consider business-currency expenses only; those left
out appear as `excluded_currencies` (`[{ currency_code, count }]`, only when non-empty) in the decision, and in the cash forecast
result. When a business has no currency on record only uncoded expenses are counted and every coded one is listed.
