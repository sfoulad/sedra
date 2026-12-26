import { summariseSales, compareRow } from "../currency-reports"
import { briefingFigures, briefingWindow, payoutLines, vendorSalesByCurrency } from "../currency-reports"
import { Sum, averageMoney, fixedMoney, groupByCurrency } from "../currency-totals"

/**
 * Regression: reports used to add `total` across all orders and label the sum with the first order's currency.
 * Mixed fixture: BHD (3 decimals) + USD + SAR (2 decimals) + JPY (0 decimals).
 */
const d = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`
const order = (id: string, cur: string, total: number | string, day = 1, extra: any = {}) => ({ id, created_at: d(day), total, currency_code: cur, status: "completed", items: [], payment_collections: [], ...extra })
const FROM = new Date("2026-12-01T00:00:00Z"), TO = new Date("2026-12-31T00:00:00Z")

describe("summariseSales per-currency grouping", () => {
  const rows = [
    order("1", "bhd", 10.1, 1, { items: [{ title: "Tea", quantity: 3, unit_price: 3.367 }], payment_collections: [{ refunded_amount: 0.1 }] }),
    order("2", "bhd", 20.2, 1),
    order("3", "bhd", 0.3, 2),
    order("4", "usd", 100.05, 1, { items: [{ title: "Tea", quantity: 1, unit_price: 100.05 }] }),
    order("5", "sar", 375.5, 2),
    order("6", "jpy", 1500, 3),
    order("7", "usd", 999, 3, { status: "canceled" }),
  ]
  const s = summariseSales(rows, FROM, TO)
  const by = (c: string) => s.currencies.find((x) => x.currency_code === c)!

  it("groups by currency with exact decimal strings in each currency's minor units", () => {
    expect(s.currencies.map((c) => c.currency_code)).toEqual(["bhd", "jpy", "sar", "usd"])
    expect(by("bhd").revenue).toBe("30.600") // 10.1 + 20.2 + 0.3, no float drift (floats give 30.6000000000000003)
    expect(by("bhd").refunded).toBe("0.100")
    expect(by("bhd").net_revenue).toBe("30.500")
    expect(by("bhd").average_order_value).toBe("10.200")
    expect(by("usd").revenue).toBe("100.05")
    expect(by("sar").revenue).toBe("375.50")
    expect(by("jpy").revenue).toBe("1500")
    expect(by("usd").canceled_orders).toBe(1)
    expect(by("bhd").orders).toBe(3)
  })

  it("never presents a mixed sum or a first-row label in the legacy fields", () => {
    expect(s.mixed_currency).toBe(true)
    expect(s.currency_code).toBeNull()
    expect(s.revenue).toBeNull()
    expect(s.refunded).toBeNull()
    expect(s.net_revenue).toBeNull()
    expect(s.average_order_value).toBeNull()
    expect(s.top_products).toEqual([])
    expect(s.by_day.every((x) => x.revenue === null)).toBe(true)
    // counts are not money and stay
    expect(s.orders).toBe(6)
    expect(s.canceled_orders).toBe(1)
    // the old defect value: 10.1+20.2+0.3+100.05+375.5+1500 labelled "bhd"
    expect(JSON.stringify(s)).not.toContain("2006.15")
  })

  it("keeps per-currency by_day and top_products", () => {
    expect(by("bhd").by_day).toEqual([{ day: "2026-12-01", orders: 2, revenue: "30.300" }, { day: "2026-12-02", orders: 1, revenue: "0.300" }])
    expect(by("bhd").top_products).toEqual([{ title: "Tea", units: 3, revenue: "10.101" }])
    expect(by("usd").top_products[0]).toEqual({ title: "Tea", units: 1, revenue: "100.05" })
  })

  it("keeps the legacy shape and numbers for a single currency", () => {
    const one = summariseSales([order("1", "bhd", 10.1, 1), order("2", "bhd", 20.2, 1), order("3", "bhd", 0.3, 2, { payment_collections: [{ refunded_amount: 0.1 }] })], FROM, TO)
    expect(one.mixed_currency).toBe(false)
    expect(one.currency_code).toBe("bhd")
    expect(one.revenue).toBe(30.6)
    expect(one.refunded).toBe(0.1)
    expect(one.net_revenue).toBe(30.5)
    expect(one.average_order_value).toBe(10.2)
    expect(one.by_day).toEqual([{ day: "2026-12-01", orders: 2, revenue: 30.3 }, { day: "2026-12-02", orders: 1, revenue: 0.3 }])
    expect(one.currencies).toHaveLength(1)
  })

  it("is empty-safe", () => {
    const e = summariseSales([], FROM, TO)
    expect(e).toMatchObject({ mixed_currency: false, currency_code: null, orders: 0, revenue: 0, currencies: [] })
  })

  it("treats currency codes case-insensitively and does not label with the first row", () => {
    const r = summariseSales([order("1", "USD", 5), order("2", "usd", 7.5)], FROM, TO)
    expect(r.currencies).toHaveLength(1)
    expect(r.currencies[0].revenue).toBe("12.50")
  })

  it("never claims a conversion", () => {
    expect(s).not.toHaveProperty("converted")
  })
})

describe("compareRow", () => {
  it("nulls the legacy totals for a multi-currency business and keeps per-currency lines", () => {
    const s = summariseSales([order("1", "bhd", 1), order("2", "usd", 2)], FROM, TO)
    const row = compareRow({ handle: "x", name: "X", default_currency_code: "bhd" }, s)
    expect(row.mixed_currency).toBe(true)
    expect(row.currency_code).toBeNull()
    expect(row.revenue).toBeNull()
    expect(row.currencies.map((c) => [c.currency_code, c.revenue])).toEqual([["bhd", "1.000"], ["usd", "2.00"]])
  })
  it("falls back to the default currency label only when there are no orders", () => {
    const row = compareRow({ handle: "x", name: "X", default_currency_code: "bhd" }, summariseSales([], FROM, TO))
    expect(row).toMatchObject({ currency_code: "bhd", revenue: 0, orders: 0, mixed_currency: false })
  })
})

describe("marketplace payouts per vendor and currency", () => {
  const vo = (vendor: string, cur: string, subtotal: string, commission: string, payout: string, status = "open") => ({ vendor_id: vendor, currency_code: cur, subtotal, commission, payout, status })
  const rows = [vo("v1", "bhd", "10.100", "1.010", "9.090", "fulfilled"), vo("v1", "bhd", "20.200", "2.020", "18.180"), vo("v1", "usd", "50.00", "5.00", "45.00", "fulfilled"), vo("v2", "sar", "37.55", "3.75", "33.80", "fulfilled"), vo("v2", "sar", "1.00", "0.10", "0.90", "canceled")]
  const { lines, totals_by_currency } = payoutLines(rows)
  it("splits a vendor with several currencies and nulls its legacy totals", () => {
    const v1 = lines.find((l) => l.vendor_id === "v1")!
    expect(v1.mixed_currency).toBe(true)
    expect(v1.currency_code).toBeNull()
    expect(v1.sales).toBeNull()
    expect(v1.currencies).toEqual([
      { currency_code: "bhd", orders: 2, sales: "30.300", commission: "3.030", payable: "9.090", pending: "18.180" },
      { currency_code: "usd", orders: 1, sales: "50.00", commission: "5.00", payable: "45.00", pending: "0.00" },
    ])
  })
  it("keeps legacy numbers for a single-currency vendor and skips canceled shares", () => {
    const v2 = lines.find((l) => l.vendor_id === "v2")!
    expect(v2).toMatchObject({ mixed_currency: false, currency_code: "sar", orders: 1, sales: 37.55, commission: 3.75, payable: 33.8, pending: 0 })
  })
  it("totals per currency only", () => {
    expect(totals_by_currency.map((t) => t.currency_code)).toEqual(["bhd", "sar", "usd"])
    expect(totals_by_currency[0].sales).toBe("30.300")
  })
  it("vendor 30-day sales per currency", () => {
    const m = vendorSalesByCurrency(rows.filter((r) => r.vendor_id === "v1"))
    expect(m.mixed_currency).toBe(true)
    expect(m.sales_30d).toBeNull()
    expect(m.sales_30d_by_currency).toEqual([{ currency_code: "bhd", orders: 2, sales: "30.300" }, { currency_code: "usd", orders: 1, sales: "50.00" }])
    expect(vendorSalesByCurrency(rows.filter((r) => r.vendor_id === "v2" && r.status !== "canceled")).sales_30d).toBe(37.55)
  })
})

describe("daily briefing windows", () => {
  const w = (rs: any[]) => briefingWindow(rs)
  it("never mixes currencies across today / yesterday and their last-week comparisons", () => {
    const f = briefingFigures({ today: w([order("1", "bhd", 10), order("2", "usd", 40)]), yesterday: w([order("3", "bhd", 5)]), todayLw: w([order("4", "bhd", 5)]), yesterdayLw: w([]) }, "bhd")
    expect(f.mixed_currency).toBe(true)
    expect(f.currency_code).toBeNull()
    expect(f.today.revenue).toBeNull()
    expect(f.today.vs_last_week_pct).toBeNull()
    expect(f.today.by_currency).toEqual([
      { currency_code: "bhd", orders: 1, revenue: "10.000", vs_last_week_pct: 100 },
      { currency_code: "usd", orders: 1, revenue: "40.00", vs_last_week_pct: null },
    ])
    expect(f.today.orders).toBe(2)
  })
  it("keeps legacy numbers for one currency and labels with that currency, not the tenant default", () => {
    const f = briefingFigures({ today: w([order("1", "usd", 10)]), yesterday: w([]), todayLw: w([order("2", "usd", 20)]), yesterdayLw: w([]) }, "bhd")
    expect(f).toMatchObject({ mixed_currency: false, currency_code: "usd", today: { orders: 1, revenue: 10, vs_last_week_pct: -50 } })
  })
  it("uses the default currency only when nothing was sold", () => {
    const f = briefingFigures({ today: w([]), yesterday: w([]), todayLw: w([]), yesterdayLw: w([]) }, "bhd")
    expect(f).toMatchObject({ currency_code: "bhd", today: { revenue: 0, vs_last_week_pct: null } })
  })
})

describe("helpers", () => {
  it("sums exactly and formats per currency", () => {
    expect(new Sum().add(0.1).add(0.2).format("bhd")).toBe("0.300")
    expect(new Sum().add("0.1").add("0.2").value().toString()).toBe("0.3")
    expect(fixedMoney("12.345", "usd")).toBe("12.35")
    expect(fixedMoney(12.5, "jpy")).toBe("13")
    expect(averageMoney("10", 3, "bhd")).toBe("3.333")
    expect(averageMoney("10", 0, "bhd")).toBeNull()
  })
  it("groups case-insensitively, keeping the first-seen spelling (published codes are never re-cased), in a stable order", () => {
    expect(groupByCurrency([{ c: "USD" }, { c: "bhd" }, { c: "usd" }], (r) => r.c).map((g) => [g.currency_code, g.rows.length])).toEqual([["bhd", 1], ["USD", 2]])
  })
})
