jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../billing", () => ({ platformRevenue: async () => ({}) }))
jest.mock("../production-metrics", () => ({ operationsSplit: async () => ({}) }))
import { timed } from "../sales-aggregates"
import { salesByBusiness } from "../analytics"

describe("report reads", () => {
  it("run every statement of an aggregate report in one repeatable-read, read-only snapshot", async () => {
    const seen: string[] = []
    const trx = { raw: async (sql: string) => { seen.push(sql); return { rows: [] } } }
    await timed({ transaction: (fn: any) => fn(trx) }, (q: any) => q.raw("select 1"))
    expect(seen[0]).toBe("set transaction isolation level repeatable read read only")
    expect(seen[seen.length - 1]).toBe("select 1")
  })

  it("platform sales by business never omits or zeroes a missing total", async () => {
    const rows = [
      { tenant_id: "a", currency_code: "bhd", orders: 2, gross: "1.000", refunded: "0", missing_totals: 1 },
      { tenant_id: "b", currency_code: "bhd", orders: 1, gross: "2.000", refunded: "0", missing_totals: 0 },
    ]
    let sql = ""
    // The first statement is the report's own; the later ones read returned goods (none here).
    const c = { resolve: () => ({ raw: async (s: string) => { if (!sql) { sql = s; return { rows } } return { rows: [] } } }) }
    const out = await salesByBusiness(c, { from: new Date(0), to: new Date() })
    expect(sql).toMatch(/left join \(select distinct on/)
    expect(out[0]).toEqual({ tenant_id: "a", currency_code: "bhd", orders: 2, gross: null, refunded: null, completeness: "incomplete" })
    expect(out[1]).toMatchObject({ gross: "2.000", completeness: "complete" })
  })
})
