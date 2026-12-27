import { MathBN } from "@medusajs/framework/utils"
import { InvalidMoneyError, Sum, UNKNOWN_CURRENCY, averageMoney, boundedPages, exact, fixedMoney, groupByCurrency, normalizeCurrency, pctChange, sameCurrency } from "../currency-totals"
import { briefingFigures, briefingWindow, compareByCurrency, compareRow, legacyAppReport, payoutLines, summariseSales, withAov } from "../currency-reports"
import { reversalsByOrder } from "../offline-payments"

/** R3 follow-up: exact decimal arithmetic in reports, currency-key normalisation, non-numeric money. QA data only. */

const FROM = new Date("2026-12-01T00:00:00Z"), TO = new Date("2026-12-31T00:00:00Z")
const ord = (currency_code: any, total: any, over: any = {}) => ({ id: `o_${Math.random()}`, status: "pending", currency_code, total, created_at: "2026-12-02T10:00:00.000Z", items: [], payment_collections: [], ...over })

describe("exact(): valid numbers unchanged, non-numeric money surfaces", () => {
  it("keeps every valid input as before and treats an absent amount as a real zero", () => {
    expect(exact(1.5).toString()).toBe("1.5")
    expect(exact("10.001").toString()).toBe("10.001")
    expect(exact(" 2.50 ").toString()).toBe("2.5")
    expect(exact("1e3").toString()).toBe("1000")
    expect(exact(MathBN.convert("0.1")).toString()).toBe("0.1")
    for (const absent of [null, undefined, ""]) expect(exact(absent).toString()).toBe("0")
  })
  it("throws a typed error for a present value that is not a finite decimal number", () => {
    for (const bad of ["abc", "1,5", "0x10", "12 BHD", NaN, Infinity, -Infinity, true, {}, []]) {
      expect(() => exact(bad)).toThrow(InvalidMoneyError)
    }
    try { exact("abc") } catch (e: any) { expect(e).toMatchObject({ name: "InvalidMoneyError", code: "invalid_money" }) }
  })
  it("Sum excludes a non-numeric amount and counts it, never adds a 0 silently", () => {
    const s = new Sum().add("1.001").add("oops").add(null).add("2.002").add(NaN)
    expect(s.format("bhd")).toBe("3.003")
    expect(s.invalid).toBe(2)
  })
  it("many small amounts add exactly (no float drift)", () => {
    const s = new Sum()
    for (let i = 0; i < 1000; i++) s.add("0.001")
    expect(s.format("bhd")).toBe("1.000")
    const f = new Sum()
    for (let i = 0; i < 10; i++) f.add(0.1)
    expect(f.format("usd")).toBe("1.00")
    expect(Array.from({ length: 10 }, () => 0.1).reduce((a, b) => a + b, 0)).not.toBe(1)
  })
})

describe("currency codes: one normalisation, an explicit unknown group", () => {
  it("trims and lower-cases; null, empty and malformed codes are unknown_currency", () => {
    for (const c of ["bhd", "BHD", " Bhd ", "bhd\n"]) expect(normalizeCurrency(c)).toBe("bhd")
    for (const c of [null, undefined, "", "  ", "bh", "bhdx", "12a", "b-d", 5, {}]) expect(normalizeCurrency(c)).toBe(UNKNOWN_CURRENCY)
    expect(normalizeCurrency(UNKNOWN_CURRENCY)).toBe(UNKNOWN_CURRENCY)
  })
  it("unknown never equals a real currency, nor another unknown", () => {
    expect(sameCurrency("BHD", " bhd")).toBe(true)
    expect(sameCurrency("bhd", "usd")).toBe(false)
    expect(sameCurrency(null, null)).toBe(false)
    expect(sameCurrency("", "")).toBe(false)
    expect(sameCurrency(null, "bhd")).toBe(false)
  })
  it("groups BHD spellings together and keeps null, empty and invalid codes in their own group", () => {
    const g = groupByCurrency([{ c: "BHD" }, { c: " bhd " }, { c: null }, { c: "" }, { c: "xx" }, { c: "usd" }], (r) => r.c)
    expect(g.map((x) => [x.currency_code, x.rows.length])).toEqual([["BHD", 2], ["unknown_currency", 3], ["usd", 1]])
  })
  it("a sales summary with a null-code order is mixed with the real currency, never merged into it", () => {
    const s = summariseSales([ord("bhd", "1.000"), ord(null, "5.000"), ord("", "7.000")], FROM, TO)
    expect(s.mixed_currency).toBe(true)
    expect(s.revenue).toBeNull()
    expect(s.currencies.map((c) => [c.currency_code, c.orders, c.revenue])).toEqual([["bhd", 1, "1.000"], ["unknown_currency", 2, "12.00"]])
  })
  it("an all-unknown business is one unknown_currency group, not an empty-string key", () => {
    const s = summariseSales([ord(undefined, "3.00")], FROM, TO)
    expect(s.currencies.map((c) => c.currency_code)).toEqual(["unknown_currency"])
    expect(s.currencies.some((c) => c.currency_code === "")).toBe(false)
  })
  it("the older-build vendor list never keeps sales_30d for unknown currency, even with no business default", () => {
    const v = [{ id: "v1", sales_30d: 5, sales_30d_by_currency: [{ currency_code: "unknown_currency" }] }]
    expect((legacyAppReport("marketplace.vendors.list", v, null) as any).data[0].sales_30d).toBeNull()
    expect((legacyAppReport("marketplace.vendors.list", v, "bhd") as any).data[0].sales_30d).toBeNull()
    const ok = [{ id: "v1", sales_30d: 5, sales_30d_by_currency: [{ currency_code: "BHD" }] }]
    expect((legacyAppReport("marketplace.vendors.list", ok, "bhd") as any).data[0].sales_30d).toBe(5)
  })
})

describe("average order value is exact, per currency decimals", () => {
  it("2.01 / 2 is 1.01 (a float division printed 1.00); BHD 10.001 / 2 is 5.001; JPY 1001 / 2 is 501", () => {
    expect(averageMoney("2.01", 2, "usd")).toBe("1.01")
    expect(averageMoney("10.001", 2, "bhd")).toBe("5.001")
    expect(averageMoney("1001", 2, "jpy")).toBe("501")
    expect(averageMoney("10.00", 3, "sar")).toBe("3.33")
    expect(averageMoney("1.005", 1, "usd")).toBe("1.01")
    expect(averageMoney("1", 0, "usd")).toBeNull()
  })
  it("withAov (overview and dashboard) uses orders plus reservations and the row currency", () => {
    const rows = withAov([
      { currency_code: "usd", total_sales: "2.01", orders_count: 2, reservations_count: 0 },
      { currency_code: "bhd", total_sales: "10.001", orders_count: 1, reservations_count: 1 },
      { currency_code: "jpy", total_sales: "1001", orders_count: 2, reservations_count: 0 },
      { currency_code: "sar", total_sales: "0.00", orders_count: 0, reservations_count: 0 },
    ])
    expect(rows.map((r) => r.average_order_value)).toEqual(["1.01", "5.001", "501", null])
  })
  it("the sales summary of a mixed BHD / USD / SAR / JPY business", () => {
    const s = summariseSales([ord("bhd", "5.001"), ord("bhd", "5.000"), ord("usd", "1.00"), ord("usd", "1.01"), ord("sar", "0.05"), ord("jpy", "1001"), ord("jpy", "0")], FROM, TO)
    const by = (c: string) => s.currencies.find((x) => x.currency_code === c)!
    expect(by("bhd")).toMatchObject({ revenue: "10.001", average_order_value: "5.001" })
    expect(by("usd")).toMatchObject({ revenue: "2.01", average_order_value: "1.01" })
    expect(by("sar")).toMatchObject({ revenue: "0.05", average_order_value: "0.05" })
    expect(by("jpy")).toMatchObject({ revenue: "1001", average_order_value: "501" })
  })
  it("a single-currency business keeps its legacy numbers", () => {
    const s = summariseSales([ord("bhd", "0.001"), ord("bhd", "0.002")], FROM, TO)
    expect(s).toMatchObject({ mixed_currency: false, currency_code: "bhd", revenue: 0.003, average_order_value: 0.002, orders: 2, truncated: false })
    expect(s).not.toHaveProperty("invalid_amounts")
  })
})

describe("percent change: exact, deterministic rounding, never -0", () => {
  it("1.005 vs 1.000 is exactly 0.5 percent (float gave 0.4999999999999893)", () => {
    expect(pctChange("1.005", "1.000", 1)).toBe(0.5)
    expect(pctChange("1.005", "1.000", 0)).toBe(1)
    expect(Math.round(((1.005 - 1.0) / 1.0) * 100)).toBe(0)
  })
  it("rounds half away from zero, so a fall is as visible as a rise", () => {
    expect(pctChange("0.995", "1.000", 0)).toBe(-1)
    expect(pctChange("1.005", "1.000", 0)).toBe(1)
    expect(pctChange("90", "100", 1)).toBe(-10)
    expect(pctChange("1", "3", 1)).toBe(-66.7)
    expect(pctChange("5", "3", 1)).toBe(66.7)
  })
  it("is null when the previous figure is 0 or either side is not a number, and never -0", () => {
    expect(pctChange("5", "0", 1)).toBeNull()
    expect(pctChange("5", "n/a", 1)).toBeNull()
    expect(Object.is(pctChange("1.0001", "1.0000", 0), 0)).toBe(true)
    expect(Object.is(pctChange("0.9999", "1.0000", 0), 0)).toBe(true)
  })
  it("the daily briefing percent flips sign correctly per currency", () => {
    const w = (rs: any[]) => briefingWindow(rs)
    const f = briefingFigures({ today: w([ord("bhd", "0.995")]), yesterday: w([]), todayLw: w([ord("bhd", "1.000")]), yesterdayLw: w([]) }, "bhd")
    expect(f.today.vs_last_week_pct).toBe(-1)
    expect(f.today.by_currency[0]).toMatchObject({ currency_code: "bhd", revenue: "0.995", vs_last_week_pct: -1 })
    const g = briefingFigures({ today: w([ord("bhd", "1.005")]), yesterday: w([]), todayLw: w([ord("bhd", "1.000")]), yesterdayLw: w([]) }, "bhd")
    expect(g.today.vs_last_week_pct).toBe(1)
    const none = briefingFigures({ today: w([ord("bhd", "1.000")]), yesterday: w([]), todayLw: w([]), yesterdayLw: w([]) }, "bhd")
    expect(none.today.vs_last_week_pct).toBeNull()
  })
  it("business overview comparison: one decimal, case-insensitive pairing, unknown never paired", () => {
    const row = (currency_code: string, total_sales: string, orders_count = 1) => ({ currency_code, total_sales, net_sales: total_sales, orders_count, reservations_count: 0 })
    const out = compareByCurrency([row("bhd", "1.005"), row(null as any, "5.00")], [row("BHD", "1.000"), row(null as any, "1.00")])
    expect(out[0]).toMatchObject({ currency_code: "bhd", total_sales_change_pct: 0.5, net_sales_change_pct: 0.5, orders_change_pct: 0 })
    expect(out[1]).toMatchObject({ total_sales_change_pct: null, previous: null })
  })
})

describe("non-numeric money in reports", () => {
  it("is excluded from the sums and reported as invalid_amounts, never counted as 0", () => {
    const s = summariseSales([ord("bhd", "1.000"), ord("bhd", "garbage"), ord("bhd", "2.000", { payment_collections: [{ refunded_amount: "x" }] })], FROM, TO)
    // The unreadable amounts are left out of the sums, so the report is INCOMPLETE: null totals, the read figures only as partial_*.
    expect(s).toMatchObject({ completeness: "incomplete", completeness_reason: "invalid_amounts", truncated: true, revenue: null, net_revenue: null })
    expect(s.currencies[0]).toMatchObject({ revenue: null, partial: true, partial_revenue: "3.000", orders: 3, invalid_amounts: 2 })
    expect(s.invalid_amounts).toBe(2)
  })
  it("a product line with a non-numeric price is excluded from top_products revenue and counted", () => {
    const s = summariseSales([ord("usd", "10.00", { items: [{ title: "Tea", quantity: 2, unit_price: "5.00" }, { title: "Tea", quantity: 1, unit_price: "free" }] })], FROM, TO)
    expect(s.completeness).toBe("incomplete")
    expect(s.currencies[0].top_products).toEqual([])
    expect(s.currencies[0].partial_top_products[0]).toMatchObject({ title: "Tea", revenue: "10.00" })
    expect(s.currencies[0].invalid_amounts).toBe(1)
  })
  it("payout lines carry the marker per vendor currency and in the totals", () => {
    const r = payoutLines([{ vendor_id: "v", currency_code: "bhd", status: "fulfilled", subtotal: "10.000", commission: "1.000", payout: "n/a" }])
    expect(r.lines[0].currencies[0]).toMatchObject({ sales: "10.000", payable: "0.000", invalid_amounts: 1 })
    expect(r.totals_by_currency[0]).toMatchObject({ invalid_amounts: 1 })
  })
  it("the briefing exposes the count per currency", () => {
    const w = (rs: any[]) => briefingWindow(rs)
    const f = briefingFigures({ today: w([ord("bhd", "1.000"), ord("bhd", "bad")]), yesterday: w([]), todayLw: w([]), yesterdayLw: w([]) }, "bhd")
    expect(f.completeness).toBe("incomplete")
    expect(f.today.revenue).toBeNull()
    expect(f.today.by_currency[0]).toMatchObject({ revenue: null, partial_revenue: "1.000", invalid_amounts: 1 })
  })
  it("fixedMoney of valid numbers is identical to before", () => {
    expect(fixedMoney("1.0005", "bhd")).toBe("1.001")
    expect(fixedMoney(2.5, "jpy")).toBe("3")
    expect(fixedMoney(null, "usd")).toBe("0.00")
  })
})

describe("offline reversals sum is exact text", () => {
  it("is selected as numeric text and returned as strings, so many small amounts never flip a status", async () => {
    const raw = jest.fn(async () => ({ rows: [{ target_id: "o1", total: "0.300" }] }))
    const c: any = { resolve: () => ({ raw }) }
    const m = await reversalsByOrder(c, ["o1"])
    expect(m.get("o1")).toBe("0.300")
    const sql = String((raw.mock.calls[0] as any[])[0])
    expect(sql).toContain("sum(amount::numeric)::text")
    expect(sql).not.toMatch(/float/i)
    // exact comparison: a refunded amount equal to the reversals is NOT lower than them (float 0.1 + 0.2 would differ by 1e-16)
    expect(MathBN.gte(MathBN.add("0.1", "0.2"), m.get("o1")!)).toBe(true)
    expect(0.1 + 0.2 >= 0.3).toBe(true)
    expect(0.1 + 0.2 === 0.3).toBe(false)
    expect((await reversalsByOrder(c, [])).size).toBe(0)
  })
})

describe("older builds: mixed daily briefing returns no money block", () => {
  const data = (mixed: boolean) => ({ business: "B", mixed_currency: mixed, currency_code: mixed ? null : "bhd", today: { orders: 7, revenue: mixed ? null : 5, by_currency: [] }, yesterday: { orders: 2, revenue: mixed ? null : 1, by_currency: [], top_products: [] }, to_fulfill: { count: 0 } })
  it("mixed: today and yesterday are null (an older app that reads revenue ?? 0 cannot show 0 beside real orders); the rest stays", () => {
    const r: any = legacyAppReport("reports.daily_briefing", data(true), "bhd")
    expect(r.updateRequired).toBe(false)
    expect(r.data).toMatchObject({ mixed_currency: true, today: null, yesterday: null, to_fulfill: { count: 0 } })
  })
  it("single currency passes through unchanged (same object)", () => {
    const d = data(false)
    expect((legacyAppReport("reports.daily_briefing", d, "bhd") as any).data).toBe(d)
  })
})

describe("boundedPages", () => {
  it("de-duplicates a row returned twice by offset paging and reports truncated false below the cap", async () => {
    const pages = [[{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }], [{ id: "d" }]]
    let i = 0
    const r = await boundedPages(async () => pages[i++], { take: 2 })
    expect(r.rows.map((x: any) => x.id)).toEqual(["a", "b", "c", "d"])
    expect(r.truncated).toBe(false)
  })
  it("stops at the row cap with truncated true", async () => {
    const r = await boundedPages(async (skip, take) => Array.from({ length: take }, (_, k) => ({ id: skip + k })), { take: 10, maxRows: 25 })
    expect(r.truncated).toBe(true)
    expect(r.rows.length).toBeLessThanOrEqual(40)
  })
  it("a page source that ignores skip cannot loop forever", async () => {
    const calls = jest.fn(async () => [{ id: 1 }, { id: 2 }])
    const r = await boundedPages(calls, { take: 2, maxRows: 10 })
    expect(r.truncated).toBe(true)
    expect(r.rows).toHaveLength(2)
    expect(calls.mock.calls.length).toBeLessThanOrEqual(7)
  })
})

describe("summariseSales truncated is a real value", () => {
  it("is false by default and true (with the cut currency marked) when the read reports it", () => {
    const rows = [ord("bhd", "1.000"), ord("usd", "1.00"), ord("usd", "2.00", { status: "canceled" })]
    expect(summariseSales(rows, FROM, TO).truncated).toBe(false)
    const t = summariseSales(rows, FROM, TO, { truncated: true, truncated_currencies: ["BHD"] })
    expect(t.truncated).toBe(true)
    expect(t.currencies.find((c) => c.currency_code === "bhd")).toMatchObject({ truncated: true })
    expect(t.currencies.find((c) => c.currency_code === "usd")).not.toHaveProperty("truncated")
  })
  it("a canceled order in a second currency does not make the business mixed", () => {
    const s = summariseSales([ord("bhd", "1.000"), ord("usd", "9.00", { status: "canceled" })], FROM, TO)
    expect(s.mixed_currency).toBe(false)
    expect(s).toMatchObject({ currency_code: "bhd", orders: 1, canceled_orders: 1 })
  })
})

describe("compare_businesses carries truncated", () => {
  it("a business whose read hit the cap says so; others stay as before", () => {
    const cut = compareRow({ handle: "a", name: "A" }, summariseSales([ord("bhd", "1.000")], FROM, TO, { truncated: true, truncated_currencies: ["bhd"] }))
    expect(cut).toMatchObject({ orders: 1, truncated: true })
    const whole = compareRow({ handle: "b", name: "B" }, summariseSales([ord("bhd", "1.000")], FROM, TO))
    expect(whole).not.toHaveProperty("truncated")
  })
})
