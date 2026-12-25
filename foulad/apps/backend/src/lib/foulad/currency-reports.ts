import { MathBN } from "@medusajs/framework/utils"
import { InvalidMoneyError, Sum, averageMoney, currencyKey, exact, fixedMoney, groupByCurrency, pctChange, sameCurrency } from "./currency-totals"

/** Pure per-currency report builders shared by the capabilities (unit-tested without the module container). */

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
      for (const pc of o.payment_collections ?? []) refunded.add(pc?.refunded_amount)
      const day = new Date(o.created_at).toISOString().slice(0, 10)
      const d = byDay.get(day) ?? { orders: 0, revenue: new Sum() }
      d.orders++
      d.revenue.add(o.total)
      byDay.set(day, d)
      revenue.add(o.total)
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
  const mixed = currencies.length > 1
  const one = currencies.length === 1 ? currencies[0] : null
  const canceledTotal = rows.length - valid.length
  const days = new Map<string, number>()
  for (const c of currencies) for (const d of c.by_day) days.set(d.day, (days.get(d.day) ?? 0) + d.orders)
  return {
    period: { from: from.toISOString(), to: to.toISOString() },
    // Exact per-currency figures: the authoritative part of the response.
    currencies,
    mixed_currency: mixed,
    // Legacy single-total fields: unchanged for one (or no) currency, null when several (never a mixed sum).
    currency_code: mixed ? null : one?.currency_code ?? null,
    orders: valid.length,
    canceled_orders: canceledTotal,
    revenue: mixed ? null : one ? Number(one.revenue) : 0,
    refunded: mixed ? null : one ? Number(one.refunded) : 0,
    net_revenue: mixed ? null : one ? Number(one.net_revenue) : 0,
    average_order_value: mixed ? null : one ? Number(one.average_order_value) : 0,
    by_day: mixed ? [...days.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([day, orders]) => ({ day, orders, revenue: null })) : (one?.by_day ?? []).map((d) => ({ day: d.day, orders: d.orders, revenue: Number(d.revenue) })),
    top_products: mixed ? [] : (one?.top_products ?? []).map((p) => ({ title: p.title, units: p.units, revenue: Number(p.revenue) })),
    // Real value: true when a currency had more orders in the period than the read cap (the newest orders are in the figures).
    truncated: read.truncated === true,
    // Present only when a stored amount was not a number: it was left out of the sums, never counted as 0.
    ...(currencies.some((c: any) => c.invalid_amounts) ? { invalid_amounts: currencies.reduce((n: number, c: any) => n + (c.invalid_amounts ?? 0), 0) } : {}),
    ...(mixed ? { note: "Several currencies: figures are per currency in `currencies`. Amounts are never added across currencies and no exchange rate is applied." } : {}),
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
    // Additive, only when true: the figures are the newest orders of a currency that had more in the period.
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

/** Marketplace payout lines per vendor and currency (pure). Legacy per-vendor totals are filled only when the vendor has one currency. */
export function payoutLines(rows: any[]) {
  const live = rows.filter((r: any) => r.status !== "canceled")
  const vendorIds = [...new Set(live.map((r: any) => r.vendor_id))]
  const lines = vendorIds.map((vendorId) => {
    const currencies = groupByCurrency(live.filter((r: any) => r.vendor_id === vendorId), (r: any) => r.currency_code).map((g) => {
      const cur = g.currency_code
      const sales = new Sum(), commission = new Sum(), payable = new Sum(), pending = new Sum()
      for (const r of g.rows) {
        sales.add(r.subtotal); commission.add(r.commission)
        if (r.status === "fulfilled") payable.add(r.payout); else pending.add(r.payout)
      }
      const invalid = sales.invalid + commission.invalid + payable.invalid + pending.invalid
      return { currency_code: cur, orders: g.rows.length, sales: sales.format(cur), commission: commission.format(cur), payable: payable.format(cur), pending: pending.format(cur), ...(invalid ? { invalid_amounts: invalid } : {}) }
    })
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
  const totals = groupByCurrency(live, (r: any) => r.currency_code).map((g) => {
    const cur = g.currency_code
    const t = { sales: new Sum(), commission: new Sum(), payable: new Sum(), pending: new Sum() }
    for (const r of g.rows) { t.sales.add(r.subtotal); t.commission.add(r.commission); (r.status === "fulfilled" ? t.payable : t.pending).add(r.payout) }
    const invalid = t.sales.invalid + t.commission.invalid + t.payable.invalid + t.pending.invalid
    return { currency_code: cur, orders: g.rows.length, sales: t.sales.format(cur), commission: t.commission.format(cur), payable: t.payable.format(cur), pending: t.pending.format(cur), ...(invalid ? { invalid_amounts: invalid } : {}) }
  })
  return { lines, totals_by_currency: totals }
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
  const rev = (x: ReturnType<typeof briefingWindow>, code: string) => x.byCurrency.find((c) => currencyKey(c.currency_code) === currencyKey(code))?.revenue ?? "0"
  // Whole percent, exact, half away from zero (pctChange); null when last week's revenue was 0.
  const pct = (a: string, b: string) => pctChange(a, b, 0)
  const block = (cur: ReturnType<typeof briefingWindow>, lw: ReturnType<typeof briefingWindow>) => ({
    orders: cur.orders,
    revenue: mixed ? null : codes.length ? Number(rev(cur, codes[0])) : 0,
    vs_last_week_pct: mixed ? null : codes.length ? pct(rev(cur, codes[0]), rev(lw, codes[0])) : null,
    by_currency: codes.map((code) => ({ currency_code: code, orders: cur.byCurrency.find((c) => currencyKey(c.currency_code) === currencyKey(code))?.orders ?? 0, revenue: fixedMoney(rev(cur, code), code), vs_last_week_pct: pct(rev(cur, code), rev(lw, code)), ...(cur.byCurrency.find((c) => currencyKey(c.currency_code) === code)?.invalid ? { invalid_amounts: cur.byCurrency.find((c) => currencyKey(c.currency_code) === code)!.invalid } : {}) })),
  })
  return { currency_code: mixed ? null : codes[0] ?? defaultCurrency, mixed_currency: mixed, today: block(w.today, w.todayLw), yesterday: block(w.yesterday, w.yesterdayLw) }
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

/** Older builds show one admin-overview row per business: true when a business has rows in more than one currency. */
export const hasMixedBusiness = (rows: Array<{ tenant_id: string; currency_code: string }>): boolean =>
  new Set(rows.map((r) => `${r.tenant_id}|${currencyKey(r.currency_code)}`)).size > new Set(rows.map((r) => r.tenant_id)).size

export function legacyAppReport(capability: string, data: any, defaultCurrency: string | null): { updateRequired: true } | { updateRequired: false; data: any } {
  const refused =
    (capability === "reports.sales_summary" && data?.mixed_currency === true) ||
    (capability === "reports.compare_businesses" && data?.businesses?.some((b: any) => b.mixed_currency)) ||
    (capability === "marketplace.payouts.summary" && data?.vendors?.some((v: any) => v.mixed_currency))
  if (refused) return { updateRequired: true }
  // Older builds read `today.revenue ?? 0` next to the order count, so a null revenue would show as a false zero beside real
  // orders. For a mixed business the whole money block is withheld (today and yesterday null; both are optional in those
  // builds); grouped clients keep by_currency. Single-currency briefings pass unchanged.
  if (capability === "reports.daily_briefing") return { updateRequired: false, data: data?.mixed_currency === true ? { ...data, today: null, yesterday: null } : data }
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
