import { MathBN, getLineItemsTotals } from "@medusajs/framework/utils"
import { InvalidMoneyError, Sum, averageMoney, currencyKey, exact, fixedMoney, groupByCurrency, pctChange, sameCurrency } from "./currency-totals"

/** Pure per-currency report builders shared by the capabilities (unit-tested without the module container). */

/**
 * Value of the units of an order that came back (received or dismissed). Medusa's order total leaves them out, while a refund
 * for them is reported as a refund, so revenue has to include them or the goods would be subtracted twice. Computed by
 * Medusa's own line totals (price, discounts, tax) with and without the returned quantities.
 */
export function returnedValue(order: any) {
  let out = MathBN.convert(0)
  for (const i of order.vendor_share ? [] : order.items ?? []) {
    const d = i.detail ?? {}
    if (!MathBN.gt(MathBN.add(exact(d.return_received_quantity), exact(d.return_dismissed_quantity)), 0)) continue
    const line = (detail: any) => (getLineItemsTotals([{ ...i, id: "line", quantity: i.quantity, detail }], {}) as any).line.total
    out = MathBN.add(out, MathBN.sub(line({}), line(d)))
  }
  return out
}

/**
 * How much of the returned value counts as sold: never more than was refunded on the order. A refund is subtracted as a
 * refund, so its goods stay in revenue; goods that came back without money going back (an unpaid order) do not.
 */
export const returnedAddBack = (returned: any, refunded: any) => MathBN.min(exact(returned), MathBN.max(exact(refunded), 0))

/**
 * Sales summary figures grouped by currency (pure: unit-tested with a BHD + USD + SAR fixture).
 *
 * Amounts in different currencies are never added. `currencies` holds the exact per-currency figures (decimal strings in
 * the currency's minor units). The legacy single-total fields keep their meaning (numbers) while at most one currency is
 * present; with several they are null and `mixed_currency` is true. There is no converted block: Core has no
 * authoritative exchange-rate source, so no rate is invented.
 */
export function summariseSales(rows: any[], from: Date, to: Date, read: { truncated?: boolean; truncated_currencies?: string[] } = {}) {
  const cut = new Set((read.truncated_currencies ?? []).map(currencyKey))
  const valid = rows.filter((o: any) => o.status !== "canceled")
  const groups = groupByCurrency(valid, (o: any) => o.currency_code)
  const canceledBy = new Map<string, number>()
  for (const o of rows) if (o.status === "canceled") canceledBy.set(currencyKey(o.currency_code), (canceledBy.get(currencyKey(o.currency_code)) ?? 0) + 1)
  const currencies = groups.map((g) => {
    const cur = g.currency_code
    const revenue = new Sum(), refunded = new Sum()
    const byDay = new Map<string, { orders: number; revenue: Sum }>()
    const products = new Map<string, { units: number; revenue: Sum }>()
    for (const o of g.rows) {
      const back = new Sum()
      for (const pc of o.payment_collections ?? []) { refunded.add(pc?.refunded_amount); back.add(pc?.refunded_amount) }
      const day = new Date(o.created_at).toISOString().slice(0, 10)
      const d = byDay.get(day) ?? { orders: 0, revenue: new Sum() }
      d.orders++
      d.revenue.add(o.total)
      byDay.set(day, d)
      revenue.add(o.total)
      // Returned goods count as sold up to the amount refunded (see returnedAddBack); a value that cannot be read is an invalid amount, never 0.
      try {
        const add = returnedAddBack(returnedValue(o), back.value())
        d.revenue.add(add); revenue.add(add)
      } catch (e) { if (!(e instanceof InvalidMoneyError)) throw e; d.revenue.reject(); revenue.reject() }
      for (const i of o.items ?? []) {
        const p = products.get(i.title) ?? { units: 0, revenue: new Sum() }
        p.units += Number(i.quantity)
        try { p.revenue.add(MathBN.mult(exact(i.quantity), exact(i.unit_price))) } catch (e) { if (!(e instanceof InvalidMoneyError)) throw e; p.revenue.reject() }
        products.set(i.title, p)
      }
    }
    // Non-numeric amounts are excluded from the sums above (never counted as 0); the count is reported so the gap is visible.
    const invalid = revenue.invalid + refunded.invalid + [...products.values()].reduce((n, p) => n + p.revenue.invalid, 0)
    return {
      currency_code: cur,
      orders: g.rows.length,
      canceled_orders: canceledBy.get(currencyKey(cur)) ?? 0,
      revenue: revenue.format(cur),
      refunded: refunded.format(cur),
      net_revenue: fixedMoney(MathBN.sub(revenue.value(), refunded.value()), cur),
      average_order_value: averageMoney(revenue.value(), g.rows.length, cur) ?? fixedMoney(0, cur),
      by_day: [...byDay.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([day, v]) => ({ day, orders: v.orders, revenue: v.revenue.format(cur) })),
      ...(invalid ? { invalid_amounts: invalid } : {}),
      ...(cut.has(currencyKey(cur)) ? { truncated: true } : {}),
      top_products: [...products.entries()].sort((a, b) => (MathBN.gt(b[1].revenue.value(), a[1].revenue.value()) ? 1 : MathBN.lt(b[1].revenue.value(), a[1].revenue.value()) ? -1 : 0)).slice(0, 10).map(([title, v]) => ({ title, units: v.units, revenue: v.revenue.format(cur) })),
    }
  })
  // A non-numeric amount is excluded from the sums, so the figures would undercount: the report is incomplete (null totals), never "complete".
  const invalidAmounts = currencies.reduce((n, c: any) => n + (c.invalid_amounts ?? 0), 0)
  const incomplete = read.truncated === true || invalidAmounts > 0
  const out = assembleSalesSummary(currencies, rows.length - valid.length, from, to, {
    incomplete,
    reason: read.truncated === true ? "row_cap" : invalidAmounts > 0 ? "invalid_amounts" : undefined,
    coveredOrders: valid.length,
  })
  return out
}

/** How complete a report's figures are (additive on every report that sums orders). `complete`: every order of the period is in the figures. */
export type Completeness = "complete" | "incomplete"

/**
 * Turns per-currency entries into the sales summary response (shared by the exact SQL aggregation and by the row-based
 * builder). INCOMPLETE figures are never presented as totals: every money field of an entry (and every legacy top-level
 * money field) is null, the covered figures move to clearly labelled `partial_*` fields, and `truncated` is true
 * (compatibility name: it now means exactly "the figures are incomplete").
 */
export function assembleSalesSummary(entries: any[], canceledTotal: number, from: Date, to: Date, o: { incomplete?: boolean; reason?: string; coveredOrders?: number; rowCap?: number } = {}) {
  const incomplete = o.incomplete === true
  const currencies = incomplete
    ? entries.map((e) => ({ ...e, revenue: null, refunded: null, net_revenue: null, average_order_value: null, by_day: [], top_products: [], partial: true, partial_revenue: e.revenue, partial_refunded: e.refunded, partial_net_revenue: e.net_revenue, partial_average_order_value: e.average_order_value, partial_by_day: e.by_day, partial_top_products: e.top_products }))
    : entries
  const mixed = currencies.length > 1
  const one = currencies.length === 1 ? currencies[0] : null
  const orders = currencies.reduce((n: number, c: any) => n + c.orders, 0)
  const days = new Map<string, number>()
  for (const c of entries) for (const d of c.by_day) days.set(d.day, (days.get(d.day) ?? 0) + d.orders)
  const legacy = (v: any) => (incomplete || mixed ? null : one ? Number(v) : 0)
  return {
    period: { from: from.toISOString(), to: to.toISOString() },
    // Exact per-currency figures: the authoritative part of the response.
    currencies,
    mixed_currency: mixed,
    // Typed completeness: `complete` means every order of the period is in the figures; `incomplete` means the money fields are null.
    completeness: (incomplete ? "incomplete" : "complete") as Completeness,
    ...(incomplete ? { completeness_reason: o.reason ?? "row_cap", covered: { orders: o.coveredOrders ?? orders, ...(o.rowCap ? { row_cap: o.rowCap } : {}) } } : {}),
    // Legacy single-total fields: unchanged for one (or no) currency, null when several or incomplete (never a mixed or partial sum).
    currency_code: mixed ? null : one?.currency_code ?? null,
    orders,
    canceled_orders: canceledTotal,
    revenue: legacy(one?.revenue ?? 0),
    refunded: legacy(one?.refunded ?? 0),
    net_revenue: legacy(one?.net_revenue ?? 0),
    average_order_value: legacy(one?.average_order_value ?? 0),
    by_day: incomplete || mixed ? [...days.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([day, n]) => ({ day, orders: n, revenue: null })) : (one?.by_day ?? []).map((d: any) => ({ day: d.day, orders: d.orders, revenue: Number(d.revenue) })),
    top_products: incomplete || mixed ? [] : (one?.top_products ?? []).map((p: any) => ({ title: p.title, units: p.units, revenue: Number(p.revenue) })),
    // Compatibility name: true exactly when the figures are incomplete.
    truncated: incomplete,
    // Present only when a stored amount was not a number: it was left out of the sums, never counted as 0.
    ...(currencies.some((c: any) => c.invalid_amounts) ? { invalid_amounts: currencies.reduce((n: number, c: any) => n + (c.invalid_amounts ?? 0), 0) } : {}),
    ...(incomplete ? { note: "Incomplete: only the newest orders were read, so the figures are labelled partial_* and no total is given." } : mixed ? { note: "Several currencies: figures are per currency in `currencies`. Amounts are never added across currencies and no exchange rate is applied." } : {}),
  }
}

/**
 * Average order value of each per-currency sales row (orders + reservations as the divisor): exact total / count, rounded half
 * away from zero to the row's currency decimals (BHD 3, USD/SAR 2, JPY 0); null without a sale. Shared by the business
 * overview and the app dashboard so they print the same figure (a float division printed 1.00 for 2.01 / 2 orders).
 */
export const withAov = (rows: any[]) => rows.map((r) => ({ ...r, average_order_value: averageMoney(r.total_sales, Number(r.orders_count) + Number(r.reservations_count), r.currency_code) }))

/** One-decimal percent change, exact (pctChange): null when the previous figure is 0. */
const pct = (a: unknown, b: unknown) => pctChange(a, b, 1)
export function compareByCurrency(cur: any[], prev: any[]) {
  return cur.map((c) => {
    const p = prev.find((x) => sameCurrency(x.currency_code, c.currency_code))
    const n = (o: any, k: string) => (o ? o[k] : 0)
    return {
      currency_code: c.currency_code,
      total_sales_change_pct: p ? pct(n(c, "total_sales"), n(p, "total_sales")) : null,
      net_sales_change_pct: p ? pct(n(c, "net_sales"), n(p, "net_sales")) : null,
      orders_change_pct: p ? pct(c.orders_count, p.orders_count) : null,
      previous: p ?? null,
    }
  })
}

/** One business line of reports.compare_businesses from its sales summary: per-currency figures; legacy fields null when mixed. */
export function compareRow(t: any, s: ReturnType<typeof summariseSales>) {
  const currencies = s.currencies.map((c) => ({ currency_code: c.currency_code, orders: c.orders, revenue: c.revenue, average_order_value: c.average_order_value }))
  return {
    tenant: t.handle, name: t.name, currencies, mixed_currency: s.mixed_currency,
    default_currency_code: t.default_currency_code ?? null,
    currency_code: s.mixed_currency ? null : s.currency_code ?? t.default_currency_code,
    orders: s.orders, revenue: s.revenue, average_order_value: s.average_order_value,
    completeness: s.completeness,
    // Additive, only when incomplete (compatibility name for "figures are incomplete"): money fields are null.
    ...(s.truncated ? { truncated: true } : {}),
  }
}


/** A vendor's sales per currency from its order shares (pure). Legacy `sales_30d` is a number only when one currency is present, else null. */
export function vendorSalesByCurrency(mine: any[]) {
  const by = groupByCurrency(mine, (o: any) => o.currency_code).map((g) => {
    const sum = g.rows.reduce((a: Sum, o: any) => a.add(o.subtotal), new Sum())
    return { currency_code: g.currency_code, orders: g.rows.length, sales: sum.format(g.currency_code), ...(sum.invalid ? { invalid_amounts: sum.invalid } : {}) }
  })
  const mixed = by.length > 1
  return { sales_30d: mixed ? null : by.length ? Number(by[0].sales) : 0, sales_30d_by_currency: by, mixed_currency: mixed }
}

/** One vendor's non-canceled order shares in one currency, already summed (by SQL or by `payoutLines`). Amounts are exact decimal strings. */
export type PayoutGroup = { vendor_id: string; currency_code: unknown; orders: number; sales: unknown; commission: unknown; payable: unknown; pending: unknown; invalid?: number }

/**
 * Marketplace payout lines per vendor and currency from exact groups (pure). Groups of the same vendor and currency (any spelling of
 * the code) are merged exactly. Legacy per-vendor totals are filled only when the vendor has one currency.
 */
export function payoutLinesFromGroups(groups: PayoutGroup[]) {
  type Acc = { cur: string; orders: number; sales: Sum; commission: Sum; payable: Sum; pending: Sum; invalid: number }
  const byVendor = new Map<string, Map<string, Acc>>()
  const totals = new Map<string, Acc>()
  const add = (m: Map<string, Acc>, g: PayoutGroup) => {
    const k = currencyKey(g.currency_code)
    const a = m.get(k) ?? { cur: k, orders: 0, sales: new Sum(), commission: new Sum(), payable: new Sum(), pending: new Sum(), invalid: 0 }
    a.orders += g.orders; a.sales.add(g.sales); a.commission.add(g.commission); a.payable.add(g.payable); a.pending.add(g.pending); a.invalid += g.invalid ?? 0
    m.set(k, a)
  }
  for (const g of groups) {
    const m = byVendor.get(g.vendor_id) ?? new Map<string, Acc>()
    add(m, g); byVendor.set(g.vendor_id, m); add(totals, g)
  }
  const out = (a: Acc) => {
    const invalid = a.invalid + a.sales.invalid + a.commission.invalid + a.payable.invalid + a.pending.invalid
    return { currency_code: a.cur, orders: a.orders, sales: a.sales.format(a.cur), commission: a.commission.format(a.cur), payable: a.payable.format(a.cur), pending: a.pending.format(a.cur), ...(invalid ? { invalid_amounts: invalid } : {}) }
  }
  const sorted = (m: Map<string, Acc>) => [...m.values()].sort((x, y) => x.cur.localeCompare(y.cur)).map(out)
  const lines = [...byVendor.entries()].map(([vendorId, m]) => {
    const currencies = sorted(m)
    const mixed = currencies.length > 1
    const one = currencies.length === 1 ? currencies[0] : null
    return {
      vendor_id: vendorId as string,
      currencies, mixed_currency: mixed,
      currency_code: mixed ? null : one?.currency_code ?? null,
      orders: currencies.reduce((n, c) => n + c.orders, 0),
      sales: mixed ? null : one ? Number(one.sales) : 0, commission: mixed ? null : one ? Number(one.commission) : 0,
      payable: mixed ? null : one ? Number(one.payable) : 0, pending: mixed ? null : one ? Number(one.pending) : 0,
    }
  })
  return { lines, totals_by_currency: sorted(totals) }
}

/** Marketplace payout lines per vendor and currency from order-share rows (pure; canceled shares are left out). */
export function payoutLines(rows: any[]) {
  const live = rows.filter((r: any) => r.status !== "canceled")
  const g = new Map<string, { vendor_id: string; code: unknown; orders: number; sales: Sum; commission: Sum; payable: Sum; pending: Sum }>()
  for (const r of live) {
    const k = `${r.vendor_id}|${currencyKey(r.currency_code)}`
    const a = g.get(k) ?? { vendor_id: r.vendor_id, code: r.currency_code, orders: 0, sales: new Sum(), commission: new Sum(), payable: new Sum(), pending: new Sum() }
    a.orders++; a.sales.add(r.subtotal); a.commission.add(r.commission); (r.status === "fulfilled" ? a.payable : a.pending).add(r.payout)
    g.set(k, a)
  }
  // Groups hold running Sums (with their invalid counts); the assembler re-adds their exact values.
  return payoutLinesFromGroups([...g.values()].map((a) => ({ vendor_id: a.vendor_id, currency_code: a.code, orders: a.orders, sales: a.sales.value(), commission: a.commission.value(), payable: a.payable.value(), pending: a.pending.value(), invalid: a.sales.invalid + a.commission.invalid + a.payable.invalid + a.pending.invalid })))
}

/** Declares payout figures incomplete: every money field is null, the read figures only in labelled `partial_*` fields. */
export function nullPayoutMoney<L extends { currencies: any[] }>(lines: L[], totals: any[]) {
  const cur = (c: any) => ({ ...c, sales: null, commission: null, payable: null, pending: null, partial: true, partial_sales: c.sales, partial_commission: c.commission, partial_payable: c.payable, partial_pending: c.pending })
  return {
    lines: lines.map((l: any) => ({ ...l, currencies: l.currencies.map(cur), sales: null, commission: null, payable: null, pending: null })),
    totals_by_currency: totals.map(cur),
  }
}

/** A vendor's sales per currency from exact groups `{ currency_code, orders, sales }` (pure). */
export function vendorSalesFromGroups(groups: Array<{ currency_code: unknown; orders: number; sales: unknown; invalid?: number }>) {
  // An unreadable share amount makes the vendor's figures incomplete: null sales, the read figures only as partial_sales.
  const invalid = groups.reduce((n, g) => n + (g.invalid ?? 0), 0)
  const m = new Map<string, { orders: number; sales: Sum }>()
  for (const g of groups) { const k = currencyKey(g.currency_code); const a = m.get(k) ?? { orders: 0, sales: new Sum() }; a.orders += g.orders; a.sales.add(g.sales); m.set(k, a) }
  const by = [...m.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([code, a]) => (invalid
    ? { currency_code: code, orders: a.orders, sales: null, partial: true, partial_sales: a.sales.format(code) }
    : { currency_code: code, orders: a.orders, sales: a.sales.format(code) }))
  const mixed = by.length > 1
  return { sales_30d: invalid || mixed ? null : by.length ? Number(by[0].sales) : 0, sales_30d_by_currency: by, mixed_currency: mixed, completeness: (invalid ? "incomplete" : "complete") as Completeness, truncated: invalid > 0, ...(invalid ? { invalid_amounts: invalid, completeness_reason: "invalid_amounts" } : {}) }
}

/** Revenue of one briefing window per currency (pure). */
export function briefingWindow(ok: any[]) {
  const byCurrency = groupByCurrency(ok, (o: any) => o.currency_code).map((g) => {
    const sum = g.rows.reduce((a: Sum, o: any) => a.add(o.total), new Sum())
    return { currency_code: g.currency_code, orders: g.rows.length, revenue: sum.format(g.currency_code), invalid: sum.invalid }
  })
  return { orders: ok.length, byCurrency, rows: ok }
}

/** The briefing's today / yesterday blocks. Legacy revenue and vs_last_week_pct are numbers only when one currency is present across all four windows. */
export function briefingFigures(w: { today: ReturnType<typeof briefingWindow>; yesterday: ReturnType<typeof briefingWindow>; todayLw: ReturnType<typeof briefingWindow>; yesterdayLw: ReturnType<typeof briefingWindow> }, defaultCurrency: string | null) {
  const all = [w.today, w.yesterday, w.todayLw, w.yesterdayLw]
  const codes = [...new Set(all.flatMap((x) => x.byCurrency.map((c) => currencyKey(c.currency_code))))].sort()
  const mixed = codes.length > 1
  // A window that was not read completely makes every figure of the briefing incomplete: money and percentages are null (partial_* carries what was read).
  const incomplete = all.some((x: any) => x.truncated === true || x.incomplete === true || (x.byCurrency ?? []).some((c: any) => (c.invalid ?? 0) > 0))
  const rev = (x: ReturnType<typeof briefingWindow>, code: string) => x.byCurrency.find((c) => currencyKey(c.currency_code) === currencyKey(code))?.revenue ?? "0"
  // Whole percent, exact, half away from zero (pctChange); null when last week's revenue was 0.
  const pct = (a: string, b: string) => pctChange(a, b, 0)
  const block = (cur: ReturnType<typeof briefingWindow>, lw: ReturnType<typeof briefingWindow>) => ({
    orders: cur.orders,
    revenue: mixed || incomplete ? null : codes.length ? Number(rev(cur, codes[0])) : 0,
    vs_last_week_pct: mixed || incomplete ? null : codes.length ? pct(rev(cur, codes[0]), rev(lw, codes[0])) : null,
    by_currency: codes.map((code) => ({ currency_code: code, orders: cur.byCurrency.find((c) => currencyKey(c.currency_code) === currencyKey(code))?.orders ?? 0, revenue: incomplete ? null : fixedMoney(rev(cur, code), code), ...(incomplete ? { partial_revenue: fixedMoney(rev(cur, code), code) } : {}), vs_last_week_pct: incomplete ? null : pct(rev(cur, code), rev(lw, code)), ...(cur.byCurrency.find((c) => currencyKey(c.currency_code) === code)?.invalid ? { invalid_amounts: cur.byCurrency.find((c) => currencyKey(c.currency_code) === code)!.invalid } : {}) })),
  })
  return { currency_code: mixed ? null : codes[0] ?? defaultCurrency, mixed_currency: mixed, completeness: (incomplete ? "incomplete" : "complete") as Completeness, today: block(w.today, w.todayLw), yesterday: block(w.yesterday, w.yesterdayLw) }
}



/* ---------------------------------------------------------------- rankings */

/**
 * Best sellers from rows that carry their own currency. Units are comparable across currencies, money is not: a revenue
 * ranking is made inside each currency (currencies in code order), never across them. `limit` bounds the whole result,
 * shared by taking each currency's next best in turn.
 */
export function rankProducts<R extends { currency_code: string; units: number; revenue: number }>(rows: R[], sort: "revenue" | "units", limit: number): R[] {
  if (sort === "units") return [...rows].sort((a, b) => b.units - a.units).slice(0, limit)
  const groups = groupByCurrency(rows, (r) => r.currency_code).map((g) => [...g.rows].sort((a, b) => b.revenue - a.revenue))
  const take = groups.map(() => 0)
  for (let depth = 0, left = limit; left > 0 && groups.some((g) => depth < g.length); depth++) {
    groups.forEach((g, i) => { if (left > 0 && depth < g.length) { take[i]++; left-- } })
  }
  return groups.flatMap((g, i) => g.slice(0, take[i]))
}

/* ---------------------------------------------------------------- older app builds (temporary) */

/**
 * REMOVE-WHEN: the minimum supported Sedra Apple build is >= the first build that sends `X-Sedra-Currency-Reports: grouped`.
 * That build number is NOT known yet (Apple has been asked); record it in docs/contracts/report-currency-grouping.md
 * before removing this. Switch: LEGACY_CURRENCY_REPORTS_FALLBACK (app-client.ts).
 *
 * TEMPORARY, for app builds that do not send `X-Sedra-Currency-Reports: grouped` (every build up to 114). Remove it only
 * when every supported client version sends that header (docs/contracts/report-currency-grouping.md).
 *
 * Those builds decode the legacy money fields as required numbers and show each as the business's total, so for a
 * business that sold in several currencies no number is honest: any single currency's figure would read as the total.
 * The report is refused with a clear "update the app" answer instead. Single-currency reports pass unchanged.
 *
 * The refusal is a 403: those builds keep the last figure on screen after a failed reload unless it is 403 or 404
 * (Loadable.dropsStaleValue), so any other status would leave a single-currency period's figure beside a mixed one.
 */
export const LEGACY_APP_REPORTS = new Set(["reports.sales_summary", "reports.compare_businesses", "marketplace.payouts.summary", "marketplace.vendors.list", "reports.daily_briefing"])

/**
 * Reports whose incomplete form a build without the `completeness` token would show as a final answer (an empty list as
 * "nothing sold" or "no discounts used") or cannot decode (null money). Refused for such a build, whatever the kill switch.
 */
export const INCOMPLETE_REFUSED_REPORTS = new Set(["reports.product_performance", "promotions.performance", "finance.offline_summary"])

/** Older builds show one admin-overview row per business: true when a business has rows in more than one currency. */
export const hasMixedBusiness = (rows: Array<{ tenant_id: string; currency_code: string }>): boolean =>
  new Set(rows.map((r) => `${r.tenant_id}|${currencyKey(r.currency_code)}`)).size > new Set(rows.map((r) => r.tenant_id)).size

/** True when a report (any LEGACY_APP_REPORTS capability) declares its figures incomplete. */
export function reportDeclaresIncomplete(capability: string, data: any): boolean {
  if (capability === "reports.compare_businesses") return data?.completeness === "incomplete" || data?.businesses?.some((b: any) => b.completeness === "incomplete") === true
  if (capability === "marketplace.vendors.list") return Array.isArray(data) && data.some((v: any) => v?.completeness === "incomplete" || v?.list_truncated === true)
  return data?.completeness === "incomplete" || data?.truncated === true
}

/**
 * Clients that send `X-Sedra-Currency-Reports: grouped` but not the `completeness` token (builds from #460) know per-currency
 * groups, not `completeness`: an incomplete report has null money beside real order counts, which an `?? 0` reader would show
 * as a false zero. They are refused (`app_update_required`) like header-less builds; the briefing returns today and yesterday
 * as null. Complete reports pass unchanged. Clients that also send the `completeness` token never reach this function.
 */
export function groupedClientWithoutCompleteness(capability: string, data: any): { updateRequired: true } | { updateRequired: false; data: any } {
  if (!reportDeclaresIncomplete(capability, data)) return { updateRequired: false, data }
  if (capability === "reports.daily_briefing") return { updateRequired: false, data: { ...data, today: null, yesterday: null } }
  return { updateRequired: true }
}

export function legacyAppReport(capability: string, data: any, defaultCurrency: string | null): { updateRequired: true } | { updateRequired: false; data: any } {
  const refused =
    (capability === "reports.sales_summary" && (data?.mixed_currency === true || data?.completeness === "incomplete")) ||
    (capability === "reports.compare_businesses" && (reportDeclaresIncomplete(capability, data) || data?.businesses?.some((b: any) => b.mixed_currency))) ||
    (capability === "marketplace.payouts.summary" && (data?.completeness === "incomplete" || data?.vendors?.some((v: any) => v.mixed_currency))) ||
    (capability === "marketplace.vendors.list" && reportDeclaresIncomplete(capability, data))
  if (refused) return { updateRequired: true }
  // Older builds read `today.revenue ?? 0` next to the order count, so a null revenue would show as a false zero beside real
  // orders. For a mixed business the whole money block is withheld (today and yesterday null; both are optional in those
  // builds); grouped clients keep by_currency. Single-currency briefings pass unchanged.
  if (capability === "reports.daily_briefing") return { updateRequired: false, data: data?.mixed_currency === true || data?.completeness === "incomplete" ? { ...data, today: null, yesterday: null } : data }
  // Older builds label vendor sales_30d with the business's default currency and omit the line when it is absent:
  // keep the figure only when everything the vendor sold is in that currency.
  if (capability === "marketplace.vendors.list" && Array.isArray(data)) {
    return {
      updateRequired: false,
      data: data.map((v: any) => ((v.sales_30d_by_currency ?? []).every((c: any) => sameCurrency(c.currency_code, defaultCurrency)) ? v : { ...v, sales_30d: null })),
    }
  }
  return { updateRequired: false, data }
}

/**
 * `marketplace.vendors.list` returns a bare array (published shape, unchanged). When its 500-vendor cap is hit the response
 * envelope's `meta` says so too (`list_truncated`, `list_cap`), beside the per-row flags, so a client that only reads the
 * envelope or sums the rows can still see that the list is not whole.
 */
export function listTruncationMeta(capability: string, data: unknown): { list_truncated?: true; list_cap?: number } {
  if (capability !== "marketplace.vendors.list" || !Array.isArray(data)) return {}
  const row: any = data.find((v: any) => v?.list_truncated === true)
  return row ? { list_truncated: true, list_cap: typeof row.list_cap === "number" ? row.list_cap : data.length } : {}
}
