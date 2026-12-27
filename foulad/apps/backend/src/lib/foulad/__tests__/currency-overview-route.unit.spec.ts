/** GET /sedra/app/admin/overview: older builds get no sales block when a business sold in two currencies. */
const mockState: { rows: any[] } = { rows: [] }
jest.mock("../../../api/foulad/app/_route", () => ({ appRoute: (_o: any, fn: any) => fn }))
jest.mock("../analytics", () => ({ salesByBusiness: async () => mockState.rows }))
jest.mock("../production-metrics", () => ({
  PROBLEM_BUCKETS: [], includeTestParam: () => false, recentActivity: async () => [],
  pendingApplicationsSplit: async () => ({ production: { pending: 0 }, qa: { pending: 0 } }),
  pendingApprovalsSplit: async () => ({ production: { pending: 0, actionable: 0 }, qa: { pending: 0 } }),
  auditSummary: async () => ({ operations: { production: [], qa: [] }, problems: { production: {}, qa: {} } }),
}))
jest.mock("../qa-isolation-monitor", () => ({ latestQaIsolation: async () => ({}) }))

import { GET } from "../../../api/foulad/app/admin/overview/route"

const list = new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : async () => []) })
const call = (headers: Record<string, string>) => (GET as any)({ headers, query: {}, scope: { resolve: () => list } })
const row = (currency_code: string, gross: string) => ({ tenant_id: "a", handle: "a", name: "A", currency_code, orders: 1, gross, refunded: "0" })

describe("admin overview sales for older builds", () => {
  it("is withheld for a mixed-currency business and served with the grouped header", async () => {
    mockState.rows = [row("bhd", "10.101"), row("usd", "20.20")]
    const legacy = await call({})
    expect(legacy.sales).toBeUndefined()
    expect(legacy.legacy_currency_view).toBe(true)
    const grouped = await call({ "x-sedra-currency-reports": "grouped" })
    expect(grouped.sales.by_business).toEqual(mockState.rows)
  })
  it("is unchanged for a single-currency business", async () => {
    mockState.rows = [row("bhd", "10.101")]
    expect((await call({})).sales.by_business).toEqual(mockState.rows)
  })
  it("withholds an incomplete block from every client, grouped header or not (null is never shown as zero)", async () => {
    mockState.rows = [{ ...row("bhd", "1"), gross: null, refunded: null, completeness: "incomplete" }]
    for (const headers of [{}, { "x-sedra-currency-reports": "grouped" }] as Record<string, string>[]) {
      const r = await call(headers)
      expect(r.sales).toBeUndefined()
      expect(r.sales_incomplete).toBe(true)
    }
  })
})
