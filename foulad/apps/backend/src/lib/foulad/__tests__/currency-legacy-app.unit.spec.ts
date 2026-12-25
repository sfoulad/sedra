import { clientReadsCurrencyReports } from "../app-client"
import { compareRow, legacyAppReport, payoutLines, summariseSales, vendorSalesByCurrency } from "../currency-reports"

/** Older app builds (no X-Sedra-Currency-Reports header) decode legacy money as required numbers. */
const FROM = new Date("2026-12-01T00:00:00Z"), TO = new Date("2026-12-31T00:00:00Z")
const order = (currency_code: string, total: string, day = 1) => ({
  status: "pending", currency_code, total, created_at: `2026-12-0${day}T10:00:00.000Z`,
  items: [{ title: `Tea ${currency_code}`, quantity: 1, unit_price: total }], payment_collections: [],
})
const mixed = () => summariseSales([order("bhd", "10.101", 1), order("bhd", "20.202", 1), order("jpy", "5000", 2)], FROM, TO)

const share = (currency_code: string, subtotal: string, vendor_id = "v1") => ({ vendor_id, currency_code, subtotal, commission: "1", payout: "2", status: "fulfilled" })

describe("older app builds: a mixed-currency business gets no single figure", () => {
  it("refuses the sales summary, comparison and payouts", () => {
    expect(legacyAppReport("reports.sales_summary", mixed(), "bhd")).toEqual({ updateRequired: true })
    const businesses = [compareRow({ handle: "a", name: "A", default_currency_code: "bhd" }, mixed())]
    expect(legacyAppReport("reports.compare_businesses", { businesses }, null)).toEqual({ updateRequired: true })
    // A BHD payout of zero pending must never stand in for USD still owed.
    const { lines } = payoutLines([share("bhd", "10.100"), { ...share("usd", "1000.00"), status: "open" }])
    expect(legacyAppReport("marketplace.payouts.summary", { vendors: lines }, "bhd")).toEqual({ updateRequired: true })
  })
  it("keeps vendor sales only when all of them are in the business currency the old app labels them with", () => {
    const rows = [vendorSalesByCurrency([share("bhd", "10.100")]), vendorSalesByCurrency([share("usd", "50.00"), share("bhd", "10.100")]), vendorSalesByCurrency([share("usd", "50.00")]), vendorSalesByCurrency([])]
    const out: any = legacyAppReport("marketplace.vendors.list", rows, "bhd")
    expect(out.data.map((v: any) => v.sales_30d)).toEqual([10.1, null, null, 0])
    expect(out.data[1].sales_30d_by_currency).toEqual(rows[1].sales_30d_by_currency)
  })
})

describe("older app builds: single-currency businesses are unchanged", () => {
  it.each([["bhd", "1.005", 1.005], ["usd", "2.50", 2.5], ["jpy", "5000", 5000]])("%s, exact", (cur, total, value) => {
    const single = summariseSales([order(cur, total)], FROM, TO)
    expect(single.revenue).toBe(value)
    expect(legacyAppReport("reports.sales_summary", single, "bhd")).toEqual({ updateRequired: false, data: single })
  })
  it("payouts with vendors in different single currencies pass: every line carries its own code", () => {
    const data = { vendors: payoutLines([share("bhd", "10.100"), share("usd", "50.00", "v2")]).lines }
    expect(legacyAppReport("marketplace.payouts.summary", data, "bhd")).toEqual({ updateRequired: false, data })
  })
})

describe("client opt-in", () => {
  it("only `grouped` turns the older view off", () => {
    expect(clientReadsCurrencyReports({ "x-sedra-currency-reports": "grouped" })).toBe(true)
    expect(clientReadsCurrencyReports({ "x-sedra-client": "ios", "x-sedra-app-build": "114" })).toBe(false)
  })
})
