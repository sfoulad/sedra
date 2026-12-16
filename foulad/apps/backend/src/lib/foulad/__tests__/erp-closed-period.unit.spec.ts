jest.mock("../scope", () => ({ TenantScope: {} }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { filedPeriodOf } from "../erp/outbox"

const container = (rows: any[]) => {
  const calls: any[] = []
  return {
    calls,
    resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { raw: async (sql: string, args: any[]) => (calls.push(args), { rows }) } : null),
  }
}

describe("late facts inside a filed VAT period", () => {
  it("finds the filed period that contains the posting date", async () => {
    const c = container([{ period_start: "2026-07-01", period_end: "2026-09-30" }])
    const r = await filedPeriodOf(c, "ten_1", "order.invoiced", { date: "2026-08-15T10:00:00Z" })
    expect(r).toEqual({ period_start: "2026-07-01", period_end: "2026-09-30", date: "2026-08-15" })
    expect(c.calls[0]).toEqual(["ten_1", "2026-08-15", "2026-08-15"])
  })
  it("returns null when no period is filed", async () => {
    expect(await filedPeriodOf(container([]), "ten_1", "payment.captured", { date: "2026-08-15" })).toBeNull()
  })
  it("never holds dateless or period events, and never queries for them", async () => {
    const c = container([{ period_start: "a", period_end: "b" }])
    for (const t of ["customer.upserted", "vat.period_closed", "bank.statement_imported"]) expect(await filedPeriodOf(c, "ten_1", t, { date: "2026-08-15" })).toBeNull()
    expect(c.calls).toHaveLength(0)
  })
  it("ignores an event without a usable date", async () => {
    expect(await filedPeriodOf(container([{}]), "ten_1", "order.invoiced", {})).toBeNull()
  })
})
