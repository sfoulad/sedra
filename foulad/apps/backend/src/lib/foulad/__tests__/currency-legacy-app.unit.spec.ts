import { clientReadsCurrencyReports } from "../app-client"
import { compareRow, legacyAppReport, payoutLines, summariseSales, vendorSalesByCurrency } from "../currency-reports"

/** Older app builds (no X-Sedra-Currency-Reports header) decode legacy money as required numbers. */
const FROM = new Date("2026-12-01T00:00:00Z"), TO = new Date("2026-12-31T00:00:00Z")
const order = (currency_code: string, total: string, day = 1) => ({
  status: "pending", currency_code, total, created_at: `2026-12-0${day}T10:00:00.000Z`,
  items: [{ title: `Tea ${currency_code}`, quantity: 1, unit_price: total }], payment_collections: [],
})
const mixed = () => summariseSales([order("bhd", "10.101", 1), order("bhd", "20.202", 1), order("jpy", "5000", 2)], FROM, TO)

describe("older app builds: sales summary", () => {
  it("fills the legacy fields from the business currency only, never a combined total", () => {
    const out = legacyAppReport("reports.sales_summary", mixed(), "bhd")
    expect(out).toMatchObject({ currency_code: "bhd", revenue: 30.303, net_revenue: 30.303, refunded: 0, average_order_value: 15.152, orders: 3, mixed_currency: true })
    expect(out.by_day).toEqual([{ day: "2026-12-01", orders: 2, revenue: 30.303 }, { day: "2026-12-02", orders: 1, revenue: 0 }])
    expect(out.top_products.map((p: any) => p.title)).toEqual(["Tea bhd"])
    expect(out.currencies).toEqual(mixed().currencies)
    expect(out.note).toContain("BHD only")
  })
  it("uses the currency with most orders when the business currency has no sales", () => {
    expect(legacyAppReport("reports.sales_summary", mixed(), "usd")).toMatchObject({ currency_code: "bhd", revenue: 30.303 })
  })
  it("keeps a zero-decimal currency exact", () => {
    expect(legacyAppReport("reports.sales_summary", mixed(), "jpy")).toMatchObject({ currency_code: "jpy", revenue: 5000 })
  })
  it("leaves a single-currency business unchanged", () => {
    const single = summariseSales([order("bhd", "1.005")], FROM, TO)
    expect(legacyAppReport("reports.sales_summary", single, "bhd")).toBe(single)
  })
})

describe("older app builds: comparison, payouts, vendors", () => {
  it("fills only the mixed business row, from its own currency", () => {
    const businesses = [compareRow({ handle: "a", name: "A", default_currency_code: "bhd" }, mixed())]
    const out = legacyAppReport("reports.compare_businesses", { businesses, totals_by_currency: [] }, null)
    expect(out.businesses[0]).toMatchObject({ currency_code: "bhd", revenue: 30.303, average_order_value: 15.152 })
  })
  const share = (currency_code: string, subtotal: string) => ({ vendor_id: "v1", currency_code, subtotal, commission: "1", payout: "2", status: "fulfilled" })
  it("gives a mixed vendor payout line one currency's figures", () => {
    const { lines } = payoutLines([share("usd", "50.00"), share("bhd", "10.100")])
    const out = legacyAppReport("marketplace.payouts.summary", { vendors: lines, note: "n" }, "bhd")
    expect(out.vendors[0]).toMatchObject({ currency_code: "bhd", sales: 10.1, commission: 1, payable: 2, pending: 0 })
  })
  it("shows vendor sales only in the business currency the old app labels it with", () => {
    const rows = [{ ...vendorSalesByCurrency([share("usd", "50.00"), share("bhd", "10.100")]) }, { ...vendorSalesByCurrency([share("usd", "50.00")]) }, { ...vendorSalesByCurrency([]) }]
    expect(legacyAppReport("marketplace.vendors.list", rows, "bhd").map((v: any) => v.sales_30d)).toEqual([10.1, null, 0])
  })
})

describe("client opt-in", () => {
  it("only `grouped` turns the older view off", () => {
    expect(clientReadsCurrencyReports({ "x-sedra-currency-reports": "grouped" })).toBe(true)
    expect(clientReadsCurrencyReports({ "x-sedra-client": "ios", "x-sedra-app-build": "114" })).toBe(false)
  })
})
