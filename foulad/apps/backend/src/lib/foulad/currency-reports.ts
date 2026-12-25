import { MathBN, getLineItemsTotals } from "@medusajs/framework/utils"
import { Sum, averageMoney, currencyKey, exact, fixedMoney, groupByCurrency } from "./currency-totals"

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
 * Sales summary figures grouped by currency (pure: unit-tested with a BHD + USD + SAR fixture).
 *
 * Amounts in different currencies are never added. `currencies` holds the exact per-currency figures (decimal strings in
 * the currency's minor units). The legacy single-total fields keep their meaning (numbers) while at most one currency is
 * present; with several they are null and `mixed_currency` is true. There is no converted block: Core has no
 * authoritative exchange-rate source, so no rate is invented.
 */
export function summariseSales(rows: any[], from: Date, to: Date) {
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
      const sold = MathBN.add(exact(o.total), returnedValue(o))
      d.revenue.add(sold)
      byDay.set(day, d)
      revenue.add(sold)
      for (const i of o.items ?? []) {
        const p = products.get(i.title) ?? { units: 0, revenue: new Sum() }
        p.units += Number(i.quantity)
        p.revenue.add(MathBN.mult(exact(i.quantity), exact(i.unit_price)))
        products.set(i.title, p)
      }
    }
    return {
      currency_code: cur,
      orders: g.rows.length,
      canceled_orders: canceledBy.get(currencyKey(cur)) ?? 0,
      revenue: revenue.format(cur),
      refunded: refunded.format(cur),
      net_revenue: fixedMoney(MathBN.sub(revenue.value(), refunded.value()), cur),
      average_order_value: averageMoney(revenue.value(), g.rows.length, cur) ?? fixedMoney(0, cur),
      by_day: [...byDay.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([day, v]) => ({ day, orders: v.orders, revenue: v.revenue.format(cur) })),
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
    truncated: rows.length >= 1000,
    ...(mixed ? { note: "Several currencies: figures are per currency in `currencies`. Amounts are never added across currencies and no exchange rate is applied." } : {}),
  }
}

/** One business line of reports.compare_businesses from its sales summary: per-currency figures; legacy fields null when mixed. */
export function compareRow(t: any, s: ReturnType<typeof summariseSales>) {
  const currencies = s.currencies.map((c) => ({ currency_code: c.currency_code, orders: c.orders, revenue: c.revenue, average_order_value: c.average_order_value }))
  return {
    tenant: t.handle, name: t.name, currencies, mixed_currency: s.mixed_currency,
    default_currency_code: t.default_currency_code ?? null,
    currency_code: s.mixed_currency ? null : s.currency_code ?? t.default_currency_code,
    orders: s.orders, revenue: s.revenue, average_order_value: s.average_order_value,
  }
}


/** A vendor's sales per currency from its order shares (pure). Legacy `sales_30d` is a number only when one currency is present, else null. */
export function vendorSalesByCurrency(mine: any[]) {
  const by = groupByCurrency(mine, (o: any) => o.currency_code).map((g) => ({ currency_code: g.currency_code, orders: g.rows.length, sales: g.rows.reduce((a: Sum, o: any) => a.add(o.subtotal), new Sum()).format(g.currency_code) }))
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
      return { currency_code: cur, orders: g.rows.length, sales: sales.format(cur), commission: commission.format(cur), payable: payable.format(cur), pending: pending.format(cur) }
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
    return { currency_code: cur, orders: g.rows.length, sales: t.sales.format(cur), commission: t.commission.format(cur), payable: t.payable.format(cur), pending: t.pending.format(cur) }
  })
  return { lines, totals_by_currency: totals }
}

/** Revenue of one briefing window per currency (pure). */
export function briefingWindow(ok: any[]) {
  const byCurrency = groupByCurrency(ok, (o: any) => o.currency_code).map((g) => ({ currency_code: g.currency_code, orders: g.rows.length, revenue: g.rows.reduce((a: Sum, o: any) => a.add(o.total), new Sum()).format(g.currency_code) }))
  return { orders: ok.length, byCurrency, rows: ok }
}

/** The briefing's today / yesterday blocks. Legacy revenue and vs_last_week_pct are numbers only when one currency is present across all four windows. */
export function briefingFigures(w: { today: ReturnType<typeof briefingWindow>; yesterday: ReturnType<typeof briefingWindow>; todayLw: ReturnType<typeof briefingWindow>; yesterdayLw: ReturnType<typeof briefingWindow> }, defaultCurrency: string | null) {
  const all = [w.today, w.yesterday, w.todayLw, w.yesterdayLw]
  const codes = [...new Map(all.flatMap((x) => x.byCurrency.map((c) => [currencyKey(c.currency_code), c.currency_code] as const))).values()].sort()
  const mixed = codes.length > 1
  const rev = (x: ReturnType<typeof briefingWindow>, code: string) => x.byCurrency.find((c) => currencyKey(c.currency_code) === currencyKey(code))?.revenue ?? "0"
  const pct = (a: string, b: string) => (Number(b) ? Math.round(((Number(a) - Number(b)) / Number(b)) * 100) : null)
  const block = (cur: ReturnType<typeof briefingWindow>, lw: ReturnType<typeof briefingWindow>) => ({
    orders: cur.orders,
    revenue: mixed ? null : codes.length ? Number(rev(cur, codes[0])) : 0,
    vs_last_week_pct: mixed ? null : codes.length ? pct(rev(cur, codes[0]), rev(lw, codes[0])) : null,
    by_currency: codes.map((code) => ({ currency_code: code, orders: cur.byCurrency.find((c) => currencyKey(c.currency_code) === currencyKey(code))?.orders ?? 0, revenue: fixedMoney(rev(cur, code), code), vs_last_week_pct: pct(rev(cur, code), rev(lw, code)) })),
  })
  return { currency_code: mixed ? null : codes[0] ?? defaultCurrency, mixed_currency: mixed, today: block(w.today, w.todayLw), yesterday: block(w.yesterday, w.yesterdayLw) }
}



/* ---------------------------------------------------------------- older app builds */

/** The currency an older app build is shown: the business's default when it traded in it, else the one with most orders. */
function primaryCurrency<C extends { currency_code: string; orders: number }>(currencies: C[], defaultCurrency: unknown): C | undefined {
  return currencies.find((c) => currencyKey(c.currency_code) === currencyKey(defaultCurrency))
    ?? [...currencies].sort((a, b) => b.orders - a.orders || currencyKey(a.currency_code).localeCompare(currencyKey(b.currency_code)))[0]
}

const onlyNote = (code: string | null) =>
  `Older app view: money is shown for ${code ? code.toUpperCase() : "one currency per line"} only, not for the other currencies sold. Update the Sedra app to see every currency. Nothing is converted or added across currencies.`

/** Money fields of older app builds, filled from ONE currency (never a sum across currencies). */
function money(c: any, keys: string[]) {
  return Object.fromEntries(keys.map((k) => [k, c?.[k] === undefined ? 0 : Number(c[k])]))
}

/**
 * App builds that predate per-currency reports decode the legacy money fields as required numbers, so a null stops the
 * whole screen loading. For those clients only, the legacy fields carry one currency's own figures, labelled with that
 * currency. `currencies` and `mixed_currency` stay as they are, so nothing is hidden from a client that reads them.
 * A figure the old app labels with the business's default currency (vendor sales_30d) is that currency's or absent.
 */
export function legacyAppReport(capability: string, data: any, defaultCurrency: string | null): any {
  if (!data) return data
  if (capability === "reports.sales_summary" && data.mixed_currency) {
    const one = primaryCurrency<any>(data.currencies, defaultCurrency)!
    const byDay = new Map<string, any>(one.by_day.map((d: any) => [d.day, d]))
    return {
      ...data,
      currency_code: one.currency_code,
      ...money(one, ["revenue", "refunded", "net_revenue", "average_order_value"]),
      by_day: data.by_day.map((d: any) => ({ ...d, revenue: Number(byDay.get(d.day)?.revenue ?? 0) })),
      top_products: one.top_products.map((p: any) => ({ ...p, revenue: Number(p.revenue) })),
      note: onlyNote(one.currency_code),
    }
  }
  if (capability === "reports.compare_businesses" && data.businesses?.some((b: any) => b.mixed_currency)) {
    return {
      ...data,
      businesses: data.businesses.map((b: any) => {
        if (!b.mixed_currency) return b
        const one = primaryCurrency<any>(b.currencies, b.default_currency_code)!
        return { ...b, currency_code: one.currency_code, ...money(one, ["revenue", "average_order_value"]) }
      }),
      note: onlyNote(null),
    }
  }
  if (capability === "marketplace.payouts.summary" && data.vendors?.some((v: any) => v.mixed_currency)) {
    return {
      ...data,
      vendors: data.vendors.map((v: any) => {
        if (!v.mixed_currency) return v
        const one = primaryCurrency<any>(v.currencies, defaultCurrency)!
        return { ...v, currency_code: one.currency_code, ...money(one, ["sales", "commission", "payable", "pending"]) }
      }),
      note: `${onlyNote(null)} ${data.note ?? ""}`.trim(),
    }
  }
  if (capability === "marketplace.vendors.list" && Array.isArray(data)) {
    return data.map((v: any) => {
      const sold: any[] = v.sales_30d_by_currency ?? []
      if (!sold.length) return v
      const own = sold.find((c) => currencyKey(c.currency_code) === currencyKey(defaultCurrency))
      return { ...v, sales_30d: own ? Number(own.sales) : null }
    })
  }
  return data
}

/** The reports legacyAppReport rewrites. */
export const LEGACY_APP_REPORTS = new Set(["reports.sales_summary", "reports.compare_businesses", "marketplace.payouts.summary", "marketplace.vendors.list"])
