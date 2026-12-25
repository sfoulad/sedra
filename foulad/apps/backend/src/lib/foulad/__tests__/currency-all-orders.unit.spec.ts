/** A currency sold only in orders older than the first page must be seen; admin overview for older builds. */
import { allPages } from "../currency-totals"
import { hasMixedBusiness, legacyAppReport, summariseSales } from "../currency-reports"

const FROM = new Date("2026-12-01T00:00:00Z"), TO = new Date("2026-12-31T00:00:00Z")
const order = (currency_code: string, total: string) => ({ status: "pending", currency_code, total, created_at: "2026-12-02T10:00:00.000Z", items: [], payment_collections: [] })

describe("detection over the whole period", () => {
  it("sees a USD order older than 1000 BHD orders, with exact totals", async () => {
    const all = [...Array.from({ length: 1000 }, () => order("bhd", "0.001")), order("usd", "0.10")]
    const skips: number[] = []
    const rows = await allPages<any>(async (skip, take) => { skips.push(skip); return all.slice(skip, skip + take) })
    expect(skips).toEqual([0, 1000])
    const s = summariseSales(rows, FROM, TO)
    expect(s).toMatchObject({ mixed_currency: true, revenue: null, orders: 1001, truncated: false })
    expect(s.currencies.map((c) => [c.currency_code, c.revenue])).toEqual([["bhd", "1.000"], ["usd", "0.10"]])
    expect(legacyAppReport("reports.sales_summary", s, "bhd")).toEqual({ updateRequired: true })
  })
})

describe("admin overview rows", () => {
  const row = (tenant_id: string, currency_code: string, gross: string) => ({ tenant_id, currency_code, gross })
  it("is mixed only when one business has two currencies", () => {
    expect(hasMixedBusiness([row("a", "bhd", "1.005"), row("b", "usd", "1000.00")])).toBe(false)
    expect(hasMixedBusiness([row("a", "bhd", "1.005"), row("a", "BHD", "2.000")])).toBe(false)
    expect(hasMixedBusiness([row("a", "bhd", "1.005"), row("a", "usd", "2.00")])).toBe(true)
  })
})
