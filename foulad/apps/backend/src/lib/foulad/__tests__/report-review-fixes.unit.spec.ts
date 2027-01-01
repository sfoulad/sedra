jest.mock("../scope", () => ({
  TenantScope: { salesChannelIds: jest.fn(async () => ["sc_1"]) },
  tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(async () => null), vendorProductIds: jest.fn(async () => []),
}))
jest.mock("../capabilities/orders", () => ({ ...jest.requireActual("../capabilities/orders"), listTenantOrders: jest.fn(async () => ({ rows: [], count: 0 })) }))
jest.mock("../capabilities/inventory", () => ({ ...jest.requireActual("../capabilities/inventory"), tenantInventory: jest.fn(async () => []) }))
jest.mock("../qa-visibility", () => ({ testActivityHiddenFrom: jest.fn(async () => false) }))
import "../capabilities"
import { getCapability } from "../registry"
import { formatMoney } from "../../../admin/lib/format-money"
import { timed, withReportSlot, REPORT_SLOTS_GLOBAL, REPORT_SLOTS_PER_TENANT, reportSlotStats, payoutGroupsFromDb, vendorSalesGroupsFromDb, topUnitsFromDb } from "../sales-aggregates"
import { summariseSales, briefingFigures, briefingWindow, payoutLinesFromGroups, nullPayoutMoney, vendorSalesFromGroups, groupedClientWithoutCompleteness } from "../currency-reports"

const run = (name: string, ctx: any, input: any = {}) => (getCapability(name) as any).handler(ctx, input)

describe("S1 admin page: money formatting never throws", () => {
  it("unknown_currency and invalid codes are labelled, valid codes keep Intl formatting", () => {
    expect(() => formatMoney("12.50", "unknown_currency")).not.toThrow()
    expect(formatMoney("12.50", "unknown_currency")).toBe("12.50 (unknown currency)")
    expect(formatMoney(5, "")).toBe("5 (unknown currency)")
    expect(formatMoney(5, null)).toBe("5 (unknown currency)")
    expect(formatMoney(5, "XX")).toBe("5 (unknown currency)")
    expect(formatMoney(null, "usd")).toBe("–")
    expect(formatMoney("1.5", "bhd")).toMatch(/1\.500/)
    expect(formatMoney(5000, "jpy")).toMatch(/5,000/)
  })
})

describe("S2 pool: heavy report reads are serialised and bounded", () => {
  it("the daily briefing runs its four windows one at a time (never more than one open transaction)", async () => {
    let open = 0, peak = 0
    const raw = jest.fn(async (sql: string) => { if (/group by o\.currency_code/.test(String(sql))) { await new Promise((r) => setTimeout(r, 5)); return { rows: [{ currency_code: "bhd", orders: 1, revenue: "1.000", missing: 0 }] } } return { rows: [] } })
    const db = { raw, transaction: async (fn: any) => { open++; peak = Math.max(peak, open); try { return await fn({ raw }) } finally { open-- } } }
    const mk = { listVendors: jest.fn(async () => []) }
    const ctx: any = { tenantId: "ten_1", vendorId: null, actor: { type: "user", id: "u", memberships: {} }, container: { resolve: (k: string) => (k === "__pg_connection__" ? db : k === "foulad_marketplace" ? mk : k === "foulad_agent_governance" ? { listAndCountApprovalRequests: async () => [[], 0] } : { retrieveTenant: async () => ({ id: "ten_1", name: "T", default_currency_code: "bhd" }) }) } }
    const r = await run("reports.daily_briefing", ctx)
    expect(r.completeness).toBe("complete")
    expect(peak).toBe(1)
  })
  it("at most REPORT_SLOTS_PER_TENANT reads of one business run at once; others wait, then run", async () => {
    let active = 0, peak = 0
    const job = async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active--; return 1 }
    await Promise.all([1, 2, 3, 4].map(() => withReportSlot("ten_a", job)))
    expect(peak).toBe(REPORT_SLOTS_PER_TENANT)
    expect(reportSlotStats()).toMatchObject({ global: 0, tenants: 0 })
  })
  it("at most REPORT_SLOTS_GLOBAL reads run at once across businesses (the pool is 5 and shared)", async () => {
    let active = 0, peak = 0
    const job = async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active--; return 1 }
    await Promise.all(["a", "b", "c", "d", "e", "f"].map((t) => withReportSlot(t, job)))
    expect(peak).toBe(REPORT_SLOTS_GLOBAL)
  })
  it("a failing read releases its slot", async () => {
    await expect(withReportSlot("ten_x", async () => { throw new Error("boom") })).rejects.toThrow("boom")
    expect(reportSlotStats()).toMatchObject({ global: 0, tenants: 0 })
  })
})

describe("S3 list caps are declared, never silent", () => {
  const ctxFor = (over: any) => {
    const raw = jest.fn(async (sql: string) => (/group by o\.currency_code|filter \(where o\.status = 'canceled'\)/.test(String(sql)) ? { rows: [{ currency_code: "bhd", orders: 2, canceled: 0, revenue: "3.000", missing: 0 }] } : { rows: [] }))
    const tenants = Array.from({ length: over.tenants ?? 0 }, (_, i) => ({ id: `ten_${i}`, handle: `h${i}`, name: `T${i}`, default_currency_code: "bhd" }))
    const mk = { listVendors: jest.fn(async (_f: any, o: any) => Array.from({ length: Math.min(over.vendors ?? 0, o.take) }, (_, i) => ({ id: `v${i}`, handle: `v${i}`, name: `V${i}`, status: "active", commission_rate: 10 }))), listVendorOrders: jest.fn() }
    const memberships = Object.fromEntries(tenants.map((t) => [t.id, "owner"]))
    const ctx: any = { tenantId: "ten_0", vendorId: null, actor: { type: "user", id: "u", scopes: "*", platformAdmin: false, memberships }, container: { resolve: (k: string) => (k === "__pg_connection__" ? { raw, transaction: async (fn: any) => fn({ raw }) } : k === "foulad_marketplace" ? mk : k === "foulad_tenant" ? { listTenants: async (_f: any, o: any) => tenants.slice(0, o.take), retrieveTenant: async () => ({ id: "ten_0", mode: "marketplace" }) } : {}) } }
    return { ctx, mk }
  }
  it("compare_businesses over the cap: incomplete, null currency totals, reason and listed count", async () => {
    const { ctx } = ctxFor({ tenants: 101 })
    const r = await run("reports.compare_businesses", ctx)
    expect(r).toMatchObject({ completeness: "incomplete", truncated: true, completeness_reason: "business_list_cap", businesses_listed: 100 })
    expect(r.businesses).toHaveLength(100)
    expect(r.totals_by_currency.every((t: any) => t.revenue === null && t.completeness === "incomplete")).toBe(true)
  })
  it("compare_businesses at exactly the cap is complete with real totals", async () => {
    const { ctx } = ctxFor({ tenants: 100 })
    const r = await run("reports.compare_businesses", ctx)
    expect(r).toMatchObject({ completeness: "complete", truncated: false })
    expect(r.totals_by_currency[0].revenue).toBe("300.000")
  })
  it("vendors.list over 500 vendors: the list says so on every row; at 500 it does not", async () => {
    const over = ctxFor({ vendors: 600 })
    const rows = await run("marketplace.vendors.list", over.ctx)
    expect(rows).toHaveLength(500)
    expect(rows.every((v: any) => v.list_truncated === true && v.list_cap === 500)).toBe(true)
    expect(over.mk.listVendors.mock.calls[0][1].take).toBe(501)
    const exact = ctxFor({ vendors: 500 })
    const ok = await run("marketplace.vendors.list", exact.ctx)
    expect(ok).toHaveLength(500)
    expect(ok.some((v: any) => v.list_truncated)).toBe(false)
  })
})

describe("S4 invalid amounts are never presented as totals", () => {
  const ord = (cur: string, total: any, over: any = {}) => ({ id: `o${Math.random()}`, status: "pending", currency_code: cur, total, created_at: "2026-12-02T10:00:00.000Z", items: [], payment_collections: [], ...over })
  it("vendor-seat sales summary: a bad refund makes it incomplete with null money", () => {
    const s = summariseSales([ord("bhd", "1.000"), ord("bhd", "2.000", { payment_collections: [{ refunded_amount: "x" }] })], new Date(0), new Date())
    expect(s).toMatchObject({ completeness: "incomplete", revenue: null, net_revenue: null, truncated: true })
    const c0: any = { ...s.currencies[0] }; for (const k of Object.keys(c0)) if (k.startsWith("partial")) delete c0[k]
    expect(JSON.stringify(c0)).not.toMatch(/"(revenue|net_revenue|refunded|average_order_value)":"/)
  })
  it("briefing figures: a bad amount in any window makes the whole briefing incomplete", () => {
    const w = (rs: any[]) => briefingWindow(rs)
    const f = briefingFigures({ today: w([ord("bhd", "bad")]), yesterday: w([ord("bhd", "1.000")]), todayLw: w([]), yesterdayLw: w([]) }, "bhd")
    expect(f.completeness).toBe("incomplete")
    expect(f.yesterday.revenue).toBeNull()
  })
  it("payouts with an unreadable share amount: incomplete, null money, partial_* labelled; no 500", async () => {
    const rows = [{ vendor_id: "v1", currency_code: "bhd", orders: 2, sales: "10.000", commission: "1.000", payable: "5.000", pending: "0.000", invalid: 1 }]
    const raw = jest.fn(async (sql: string) => (/foulad_vendor_order/.test(String(sql)) ? { rows } : { rows: [] }))
    const mk = { listVendors: jest.fn(async () => [{ id: "v1", name: "V" }]) }
    const ctx: any = { tenantId: "ten_1", vendorId: null, actor: { type: "user", id: "u", memberships: {} }, container: { resolve: (k: string) => (k === "__pg_connection__" ? { raw, transaction: async (fn: any) => fn({ raw }) } : mk) } }
    const r = await run("marketplace.payouts.summary", ctx)
    expect(r).toMatchObject({ completeness: "incomplete", truncated: true, completeness_reason: "invalid_amounts", invalid_amounts: 1 })
    expect(r.vendors[0]).toMatchObject({ sales: null, commission: null, payable: null, pending: null })
    expect(r.vendors[0].currencies[0]).toMatchObject({ sales: null, partial: true, partial_sales: "10.000" })
    expect(r.totals_by_currency[0]).toMatchObject({ sales: null, partial_payable: "5.000" })
  })
  it("vendors.list: an unreadable share amount makes that vendor incomplete (null sales_30d)", () => {
    const v = vendorSalesFromGroups([{ currency_code: "bhd", orders: 3, sales: "5.000", invalid: 1 }])
    expect(v).toMatchObject({ completeness: "incomplete", truncated: true, sales_30d: null, invalid_amounts: 1 })
    expect(v.sales_30d_by_currency[0]).toMatchObject({ sales: null, partial_sales: "5.000" })
    expect(vendorSalesFromGroups([{ currency_code: "bhd", orders: 3, sales: "5.000" }])).toMatchObject({ completeness: "complete", truncated: false, sales_30d: 5 })
    expect(nullPayoutMoney([], [])).toEqual({ lines: [], totals_by_currency: [] })
    expect(payoutLinesFromGroups([]).lines).toEqual([])
  })
  it("the SQL never casts a jsonb money value unguarded (bad data cannot 500 a report)", async () => {
    const seen: string[] = []
    const raw = jest.fn(async (sql: string) => { seen.push(String(sql)); return { rows: [] } })
    const ctx: any = { tenantId: "ten_1", vendorId: null, container: { resolve: () => ({ raw, transaction: async (fn: any) => fn({ raw }) }) } }
    await payoutGroupsFromDb(ctx, { from: new Date(0), to: new Date() })
    await vendorSalesGroupsFromDb(ctx, new Date(0))
    await topUnitsFromDb(ctx, new Date(0), new Date())
    for (const q of seen.filter((s) => !/statement_timeout|^set transaction /.test(s))) {
      // every cast to numeric sits inside `case when <value> ~ '<number regex>' then (<value>)::numeric end`
      expect((q.match(/::numeric/g) ?? []).length).toBe((q.match(/then \(/g) ?? []).length)
      expect(q).toMatch(/~ '\^/)
    }
  })
  it("timed() fails closed: no transaction, no unbounded read", async () => {
    await expect(timed({ raw: jest.fn() }, async () => 1)).rejects.toMatchObject({ code: "unavailable" })
  })
})

describe("S6 grouped-only clients", () => {
  it("never receive null money beside real counts: refused (or briefing today/yesterday null)", () => {
    expect(groupedClientWithoutCompleteness("reports.sales_summary", { completeness: "incomplete" })).toEqual({ updateRequired: true })
    expect(groupedClientWithoutCompleteness("marketplace.payouts.summary", { completeness: "incomplete" })).toEqual({ updateRequired: true })
    expect(groupedClientWithoutCompleteness("marketplace.vendors.list", [{ completeness: "complete" }, { completeness: "incomplete" }])).toEqual({ updateRequired: true })
    expect(groupedClientWithoutCompleteness("marketplace.vendors.list", [{ completeness: "complete", list_truncated: true }])).toEqual({ updateRequired: true })
    expect(groupedClientWithoutCompleteness("reports.compare_businesses", { completeness: "incomplete", businesses: [] })).toEqual({ updateRequired: true })
    const complete = { completeness: "complete", revenue: 1 }
    expect(groupedClientWithoutCompleteness("reports.sales_summary", complete)).toEqual({ updateRequired: false, data: complete })
    const b: any = groupedClientWithoutCompleteness("reports.daily_briefing", { completeness: "incomplete", today: { orders: 1 }, yesterday: { orders: 1 } })
    expect(b.data).toMatchObject({ today: null, yesterday: null })
  })

  it("listTruncationMeta: only a truncated vendors.list gets the envelope signal", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { listTruncationMeta } = require("../currency-reports")
    expect(listTruncationMeta("marketplace.vendors.list", [{ id: "a", list_truncated: true, list_cap: 500 }])).toEqual({ list_truncated: true, list_cap: 500 })
    expect(listTruncationMeta("marketplace.vendors.list", [{ id: "a" }])).toEqual({})
    expect(listTruncationMeta("reports.sales_summary", [{ list_truncated: true }])).toEqual({})
    expect(listTruncationMeta("marketplace.vendors.list", { not: "array" })).toEqual({})
  })
})
