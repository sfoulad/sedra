/** Build 15 (D8): batch payment_summary for orders.list and reconciliation paging, without a database. */
jest.mock("../scope", () => ({ TenantScope: { salesChannelIds: async () => ["sc_mine"] } }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { balanceOf, balanceView, orderPaymentSummaries } from "../offline-payments"
import { reconcile } from "../reconciliation"

const summary = (total: number, paid: number) => ({ current_order_total: total, original_order_total: total, paid_total: paid, refunded_total: 0, pending_difference: total - paid })
const orders: Record<string, any> = {
  order_a: { id: "order_a", status: "pending", currency_code: "bhd", sales_channel_id: "sc_mine", is_draft_order: false, summary: summary(12.5, 2.5), payment_collections: [] },
  order_b: { id: "order_b", status: "pending", currency_code: "bhd", sales_channel_id: "sc_mine", is_draft_order: false, summary: summary(3.25, 0), payment_collections: [] },
  order_other: { id: "order_other", status: "pending", currency_code: "bhd", sales_channel_id: "sc_other_business", is_draft_order: false, summary: summary(9, 9), payment_collections: [] },
  order_draft: { id: "order_draft", status: "pending", currency_code: "bhd", sales_channel_id: "sc_mine", is_draft_order: true, summary: summary(1, 0), payment_collections: [] },
}
const records = [
  { id: "rec_1", target_id: "order_a", kind: "payment", amount: 3 },
  { id: "rec_2", target_id: "order_a", kind: "reversal", amount: 0.5 },
]

function fakeContainer() {
  const calls = { graph: [] as any[], records: [] as any[] }
  const c = {
    resolve: (k: string) => {
      if (k === ContainerRegistrationKeys.QUERY) return { graph: async (q: any) => { calls.graph.push(q); return { data: ([] as string[]).concat(q.filters.id).map((id: string) => orders[id]).filter(Boolean) } } }
      if (k === MERCHANT_PAYMENTS_MODULE) return { listPaymentRecords: async (f: any) => { calls.records.push(f); const ids = ([] as string[]).concat(f.target_id); return records.filter((r) => ids.includes(r.target_id)) } }
      return {}
    },
  }
  return { c, calls }
}

describe("orderPaymentSummaries (orders.list payment_summary)", () => {
  it("is one orders query and one ledger query for the whole page, scoped to the tenant", async () => {
    const { c, calls } = fakeContainer()
    const ctx = { container: c, tenantId: "ten_1" }
    const out = await orderPaymentSummaries(ctx, ["order_a", "order_b", "order_other", "order_draft", "order_a"])
    expect(calls.graph).toHaveLength(1)
    expect(calls.records).toHaveLength(1)
    expect(calls.records[0]).toMatchObject({ tenant_id: "ten_1", target_type: "order", target_id: ["order_a", "order_b"] })
    // Another business's order and drafts are never summarised.
    expect([...out.keys()].sort()).toEqual(["order_a", "order_b"])
    expect(out.get("order_a")).toMatchObject({ target_id: "order_a", currency_code: "bhd", total: 12.5, paid: 2, outstanding: 10, payment_state: "partially_paid" })
  })

  it("gives exactly what orders.get's payment_summary (balanceView(balanceOf)) gives for each order", async () => {
    const { c } = fakeContainer()
    const ctx = { container: c, tenantId: "ten_1" }
    const out = await orderPaymentSummaries(ctx, ["order_a", "order_b"])
    for (const id of ["order_a", "order_b"]) expect(out.get(id)).toEqual(balanceView(await balanceOf(ctx, { type: "order", id })))
  })

  it("does nothing for an empty page", async () => {
    const { c, calls } = fakeContainer()
    expect((await orderPaymentSummaries({ container: c, tenantId: "ten_1" }, [])).size).toBe(0)
    expect(calls.graph).toHaveLength(0)
  })
})

describe("reconcile paging", () => {
  const pgFake = (total: number) => {
    const raw = jest.fn(async (sql: string, binds: any[]) => /from payment_session/.test(sql) ? { rows: [] } : (/count\(\*\)/.test(sql) ? { rows: [{ n: total }] } : { rows: Array.from({ length: Math.max(0, Math.min(binds[3], total - binds[4])) }, (_, i) => ({ id: `pay_${binds[4] + i}`, provider_id: "pp_tap_sedra", amount: "1", currency_code: "bhd", data: {}, created_at: new Date(), captured: "0", refunded: "0" })) }))
    return { raw, c: { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? { raw } : {}) } }
  }
  const period = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-12-01T00:00:00Z") }

  it("filters by tenant, orders stably, and returns count and next_cursor", async () => {
    const { raw, c } = pgFake(5)
    const p1: any = await reconcile(c, "ten_1", { ...period, limit: 2 })
    const [sql, binds] = raw.mock.calls[0]
    expect(sql).toMatch(/p\.data->>'tenant_id' = \?/)
    expect(sql).toMatch(/order by p\.created_at desc, p\.id desc limit \? offset \?/)
    expect(binds).toEqual(["ten_1", period.from.toISOString(), period.to.toISOString(), 2, 0])
    expect(raw.mock.calls[1][1]).toEqual(["ten_1", period.from.toISOString(), period.to.toISOString()])
    expect(p1).toMatchObject({ count: 5, summary: { checked: 2 } })
    expect(Buffer.from(p1.next_cursor, "base64url").toString()).toBe("2")
    const p3: any = await reconcile(c, "ten_1", { ...period, limit: 2, offset: 4 })
    expect(p3.items).toHaveLength(1)
    expect(p3.next_cursor).toBeNull()
  })

  it("keeps the earlier response fields", async () => {
    const { c } = pgFake(0)
    const r: any = await reconcile(c, "ten_1", { ...period, limit: 50 })
    expect(Object.keys(r).sort()).toEqual(["count", "description", "items", "next_cursor", "open_captures", "paid_without_order", "period", "summary"])
    expect(r).toMatchObject({ count: 0, next_cursor: null, items: [] })
  })
})
