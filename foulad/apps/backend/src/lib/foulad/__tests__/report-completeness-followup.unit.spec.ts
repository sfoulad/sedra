jest.mock("../scope", () => ({ TenantScope: {}, vendorOrderShares: jest.fn(async () => null) }))
jest.mock("../billing", () => ({ platformRevenue: async () => ({ live: [], sandbox_test: [] }) }))
jest.mock("../production-metrics", () => ({ ...jest.requireActual("../production-metrics"), operationsSplit: async () => ({}) }))
jest.mock("../dashboard", () => ({ buildDashboard: jest.fn() }))
jest.mock("../reporting", () => ({ reportMaxOrders: () => 20000 }))
jest.mock("../order-queries", () => ({ findOrderIds: jest.fn(async () => ({ ids: ["o1"], count: 1 })) }))
import { financeSummary, salesSeries } from "../analytics"
import { productPerformance, readOrdersConsistently } from "../capabilities/intelligence"

const pgWith = (rows: any[]) => ({ resolve: () => ({ raw: async (sql: string) => ({ rows: /foulad_vendor_order/.test(sql) ? [] : rows }) }) })
const period = { from: new Date(0), to: new Date() }
const stamps = (values: string[], data: any[] = []) => {
  const raw = jest.fn(async () => ({ rows: [{ stamp: values.shift() }] }))
  return { tenantId: "ten_1", vendorId: null, container: { resolve: (k: string) => (k === "query" ? { graph: async () => ({ data }) } : { raw }) } } as any
}

describe("platform analytics with an order that has no engine total", () => {
  const bad = { bucket: "2026-01-01T00:00:00Z", currency_code: "bhd", orders: 2, gross: "1", refunded: "0", net: "1", paid: "1", outstanding: "0", missing_totals: 1 }

  it("withholds the money of the series rows", async () => {
    const [r] = await salesSeries(pgWith([bad]), { ...period, interval: "day" })
    expect(r).toMatchObject({ orders: 2, gross: null, refunded: null, net: null, completeness: "incomplete" })
  })

  it("withholds the money of the finance summary and says so", async () => {
    const r = await financeSummary(pgWith([bad]), period)
    expect(r.merchant_sales.completeness).toBe("incomplete")
    expect(r.merchant_sales.by_currency[0]).toMatchObject({ orders: 2, gross: null, paid: null, refunded: null, outstanding: null })
  })
})

describe("order reports that hydrate orders", () => {
  it("repeat once when the orders change during the read, then refuse", async () => {
    const read = jest.fn(async () => 1)
    await expect(readOrdersConsistently(stamps(["a", "b", "b", "b"]), {}, read)).resolves.toMatchObject({ data: 1 })
    expect(read).toHaveBeenCalledTimes(2)
    await expect(readOrdersConsistently(stamps(["a", "b", "c", "d"]), {}, read)).rejects.toMatchObject({ code: "unavailable" })
  })

  it("give no ranking when an amount cannot be read", async () => {
    const data = [{ id: "o1", status: "pending", currency_code: "bhd", items: [{ product_id: "p1", title: "Tea", quantity: 1, total: "abc" }] }]
    const r = await productPerformance(stamps(["a", "a"], data), period.from, period.to, 5, "revenue")
    expect(r).toMatchObject({ products: [], completeness: "incomplete", truncated: true })
  })
})
