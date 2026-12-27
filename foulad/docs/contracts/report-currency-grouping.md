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
| `reports.daily_briefing` (mixed) | 200 with `today: null` and `yesterday: null` (the whole money block; `mixed_currency`, `to_fulfill`, `low_stock`, `pending_approvals` stay), marked `meta.legacy_currency_view: true`. Single-currency: unchanged. Builds that read `today.revenue ?? 0` next to the order count would otherwise show a false zero | the figure is omitted |

A refusal also writes one structured log line (`{"event":"legacy_currency_view_refused","capability","tenant"}`, never an amount), so retirement can be counted from logs as well as from the marker.

The status is 403 because those builds keep the last loaded figure after a failed reload for every status except 403 and
404 (`Loadable.dropsStaleValue`). Currency detection sees every currency of the period (exact SQL groups), not only the newest page
(see "Exact aggregation and completeness" below). `by_business` rows are ordered by currency, then gross: amounts of different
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
header-less calls still reach these five capabilities.

**Turning it off.** Set `SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK=false` (also `0`, `off`, `no`; any other value or unset means
on) on the backend and restart (read once at start). Header-less builds then receive the grouped shapes above: for a
multi-currency business the legacy money fields are `null`, which builds up to 114 decode as required numbers, so those
builds show an error or an empty screen instead of the refusal. Turn it off only when no supported build lacks the header. Incomplete reports stay refused to such builds (see Refused when incomplete).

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

## Exact aggregation and completeness (R3 follow-up, owner rule: never silently truncate a financial report)

A report total is either EXACT over the whole period or it is declared INCOMPLETE. There is no third state, and a partial figure is never presented as a total.

- **Exact (business seats).** `reports.sales_summary`, `reports.compare_businesses`, `reports.daily_briefing`, the admin overview, `marketplace.payouts.summary`
  and `marketplace.vendors.list` aggregate in the database over the whole period: per-currency sums, counts, by-day and top-products groups, with exact
  numeric arithmetic. No order rows are read, so there is no row cap: 999, 1,000, 1,001 or 10,000 orders give the same exact sums. Cost is bounded by indexed
  filters (sales channels of the business, `created_at` window), a fixed number of statements (sales summary 4, plus 1 probe for returned goods and, only when some exist, 3 more bounded by RETURNED_ORDERS_CAP, one window of the briefing 1, best sellers 1,
  payouts 1, vendors 1) in one transaction with `set local statement_timeout = 20000`. A statement timeout is a refusal (`report_window_too_large`, HTTP 422,
  `details.reason`): choose a shorter period. It is never a partial answer. Top products are limited to 10 per currency (a displayed list, not a total).
- **Completeness field.** Additive and typed: `completeness: "complete" | "incomplete"` on `reports.sales_summary`, each `reports.compare_businesses` business,
  `reports.daily_briefing`, `marketplace.payouts.summary` and each `marketplace.vendors.list` row. `truncated` stays for compatibility and now means exactly
  "the figures are incomplete" (`truncated === (completeness === "incomplete")`). When incomplete: `completeness_reason` (`order_totals_unavailable`,
  `invalid_amounts`, `row_cap`, `returned_orders_cap`), `covered: { orders, row_cap? }` and EVERY money, percentage and average field is `null` (top level and per currency); what was
  read is only in clearly labelled `partial: true`, `partial_revenue`, `partial_refunded`, `partial_net_revenue`, `partial_average_order_value`,
  `partial_by_day`, `partial_top_products` (briefing: `partial_revenue`). Order counts remain counts.
- **What is incomplete.** (1) A vendor seat: its figures come from per-order shares, read newest first under `SEDRA_REPORT_ROW_CAP` (default 1000 per currency);
  past the cap the report is incomplete (`row_cap`). (2) Business orders without a readable engine total (no `order_summary` row, or a non-numeric total):
  `order_totals_unavailable`. (3) A refund or quantity or price that is not a decimal number, or a refund recorded in another currency than its order:
  `invalid_amounts` (also counted in `invalid_amounts`). Such amounts are never read as 0.
- **Older Apple builds** (no `X-Sedra-Currency-Reports: grouped, completeness`; see "Completeness header" below): an incomplete `reports.sales_summary` or `reports.compare_businesses` is refused like a mixed
  one (403 `forbidden`, `details.reason: app_update_required`, no figures in the refusal); an incomplete `reports.daily_briefing` returns `today` and
  `yesterday` as null. Complete single-currency answers are unchanged.
- **Consumers.** Workforce skills (`sales_trend`, `daily_demand_outlook`, `sales_anomaly_watch`, `strategic_insights`, `financial_health_watch`,
  `discount_impact`) skip an incomplete report (`incomplete_report` in the decision) and never read a null as 0; `daily_briefing` says "sales figures incomplete,
  not shown" and raises no drop alert; the Sedra admin page shows "Incomplete, not shown". MCP and agent routes return the capability result unchanged. The
  platform analytics (`salesByBusiness`, app admin overview) were already exact SQL aggregates and are unaffected.
- A vendor's order shares are read in capped, de-duplicated pages (a share returned twice because new orders arrived during the read is counted once).
- **Completeness header (S6).** A build that sends only `X-Sedra-Currency-Reports: grouped` predates `completeness` and would read `revenue: null` beside real
  order counts as zero revenue. The additive opt-in is therefore the exact value `X-Sedra-Currency-Reports: grouped, completeness` (whitespace-normalised;
  `grouped, grouped`, `completeness` alone or any other form is not an opt-in). Only that value receives an incomplete report with null money. A `grouped`-only
  or header-less client asking for an incomplete `reports.sales_summary`, `reports.compare_businesses`, `marketplace.payouts.summary` or
  `marketplace.vendors.list` gets 403 `forbidden`, `details.reason: app_update_required` with no figures; its `reports.daily_briefing` returns `today` and
  `yesterday` null. Each refusal writes an audit row `app.legacy_currency_view_refused` (actor, tenant, capability, reason, whether the client sends `grouped`)
  as well as a log line. Needs Apple adoption of the new header value (owner/Apple decision); kill switch `LEGACY_CURRENCY_REPORTS_FALLBACK` is unchanged.
- **Caps that declare themselves (S3).** `reports.compare_businesses` lists at most 100 businesses (fetches 101): over that its `totals_by_currency` revenue is null
  and the response is `incomplete` with `completeness_reason: business_list_cap` and `businesses_listed`. The admin overview adds `tenants_truncated: true`,
  `tenants_cap` and the Sedra admin page shows a notice. `marketplace.vendors.list` returns at most 500 vendors (fetches 501): over that, every row carries
  `list_truncated: true`, `list_cap: 500`. Neither is stamped complete silently. The vendors.list data stays a bare array (published shape); the cut is also
  signalled on the response envelope: `meta.list_truncated: true`, `meta.list_cap: 500`, and the HTTP header `X-Sedra-List-Truncated: true` (app API). A client that
  sums rows must check one of them; the per-row flags stay.
- **Vendor seats and bad data (S4).** A vendor seat is incomplete (`invalid_amounts`, null totals) when any share amount is unreadable; `marketplace.payouts.summary`
  and `marketplace.vendors.list` do the same (`invalid_amounts` count, null money, `partial_*`) instead of failing with a 500: all numeric casts in the report SQL
  are guarded by a numeric-text check. Top products count unreadable amounts for the whole currency, not only the displayed ten. `timed()` fails closed
  (`unavailable`) when the database handle cannot run a transaction, so a statement timeout can never be skipped.
- **Concurrency (S2).** Heavy report reads take a slot: 3 at a time, 1 per business, waiting up to 15 s, then 429 `rate_limited`
  (`details.reason: report_busy`). The limit is per Core instance (in memory): with N instances up to 3N reads run at once, so it bounds one process and does NOT
  protect the database pool across instances. Slotted: the SQL aggregates (sales summary, briefing windows, top products, payouts, vendor sales) and the
  vendor-seat report read (`boundedPeriodOrders`). Unslotted: other order reads (orders list and get, dashboard, promotions and product reports); they are paged
  and capped but not guarded. The daily briefing runs its windows one after another so one request holds one connection (pool size 5).
- **Currency spelling (S5, decision).** Published billing, subscription and finance rows keep the spelling they had. `unknown_currency` is new, for a missing or
  invalid code. The aggregate maps built in `reporting.ts` (orders, vendor shares, subscription MRR, recognised revenue, collected, overpaid,
  `refunds_and_credits`) still emit lowercase normalised codes; whether to keep that is an owner/Apple decision.
- Apple: when `completeness` is `incomplete`, show "figures incomplete" and no total; never show `partial_*` as a total.

- **Other money reports.** `reports.product_performance` and `promotions.performance` (also the best sellers in `reports.business_overview`)
  cover every order of the period (`completeness: "complete"`) or return 422 `report_window_too_large` above `SEDRA_REPORT_MAX_ORDERS`.
  `finance.offline_summary` is a database sum with no record cap; its open-order count comes from the dashboard, which can itself return
  `report_window_too_large`. The subscriptions report refuses above its billing-record ceilings.
- **One snapshot.** The aggregate statements of a report run in one `repeatable read, read only` transaction.
- **Platform analytics `by_business`.** Additive `completeness`; with a missing engine total, `gross` and `refunded` are null. The admin
  overview withholds the sales block from every client in that case.

- **Unreadable amounts.** `reports.product_performance` and `promotions.performance` answer `completeness: "incomplete"` with an empty
  `products` / `promotions` list and the read figures in `partial_products` / `partial_promotions`; `reports.business_overview` adds
  `top_products_completeness`. `finance.offline_summary` adds `completeness` and nulls its money fields (`partial_*`).
- **Changing data.** Product and promotion reads are refused (`unavailable`, `details.reason: report_data_changed`) if the orders change
  twice while they are read; retry.
- **Platform routes.** Analytics series, `by_business` and finance `merchant_sales` rows carry `completeness`; incomplete rows have null
  money. The admin overview omits `sales` and sets `sales_incomplete: true` for every client. Shipped builds do not read that flag and
  show no merchant-sales section then.

- **Refused when incomplete (403).** For a client that does not send `X-Sedra-Currency-Reports: grouped, completeness`, an incomplete
  `reports.product_performance`, `promotions.performance` or `finance.offline_summary` (app invoke route), and an incomplete
  `GET /admin/analytics` or `GET /admin/finance`, answer 403 `forbidden`, `details.reason: report_incomplete`, with no figures (403 so that shipped builds drop the earlier period's figures).
  This does not depend on `LEGACY_CURRENCY_REPORTS_FALLBACK`; with that switch off, incomplete sales summary, comparison, payouts and vendor
  list are refused the same way and the briefing returns `today`/`yesterday` as null. MCP and agent routes return the incomplete result with its flags.

## Exact decimals and currency codes (R3 follow-up)

- Average order value (business overview, app dashboard, sales summary), percent changes (briefing, overview comparison) and offline reversal sums are exact
  decimals. Average: total / count rounded half away from zero to the currency's decimals (BHD 3, USD/SAR 2, JPY 0); 2.01 / 2 orders is `1.01`.
  Percent change: `((current - previous) / |previous|) * 100`, rounded half away from zero (briefing: whole percent, overview comparison: one decimal),
  `null` when the previous figure is 0. A small fall is therefore never shown as 0 by banker's or toward-positive rounding.
- `discount-impact` proposes catalog prices rounded UP to the currency's own minor units (BHD 3, USD/SAR 2, JPY 0).
- ERP report amounts (`finance.erp_report`): 3 decimals for a BHD report (as the ERP contract says; the ledger is BHD only), the currency's own decimals for any
  other report currency. Counts keep their existing handling.
- Currency codes are normalised in one place (`normalizeCurrency`): trimmed and lower case (the form orders are stored and reports print). Null, empty
  or malformed codes form an explicit `unknown_currency` group; it is never merged into a real currency and never compared equal to one (a business with
  one such order is `mixed_currency`; an older build gets the update-required refusal). Reports keyed on raw codes before (`finance.sales_report`
  aggregate, marketplace commissions, subscription revenue) now use the same key.
- A present amount that is not a finite decimal number (text, NaN, Infinity) is excluded from the sum and counted: `invalid_amounts` appears (only when > 0) on
  the per-currency entries of the sales summary, payouts and briefing, and at the top level of the sales summary. It is never counted as 0. An absent
  amount (null, empty) is still a real zero.

**Out-of-scope value changes found in review (not report totals).** ERP decimalize now uses each non-BHD currency's own minor units (it was always 3), and `discount_impact` proposals changed from "11.50" to "11.500" for BHD.
