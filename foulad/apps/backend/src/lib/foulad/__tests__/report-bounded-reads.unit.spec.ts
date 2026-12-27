jest.mock("../scope", () => ({
  TenantScope: { salesChannelIds: jest.fn(async () => ["sc_1"]) },
  tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(async () => null), vendorProductIds: jest.fn(async () => []),
}))
jest.mock("../capabilities/orders", () => ({ ...jest.requireActual("../capabilities/orders"), listTenantOrders: jest.fn() }))
jest.mock("../capabilities/inventory", () => ({ ...jest.requireActual("../capabilities/inventory"), tenantInventory: jest.fn(async () => []) }))
jest.mock("../qa-visibility", () => ({ testActivityHiddenFrom: jest.fn(async () => false) }))
import "../capabilities"
import { getCapability } from "../registry"
import { vendorOrderShares } from "../scope"
import { listTenantOrders } from "../capabilities/orders"
import { boundedPeriodOrders, reportRowCap } from "../report-reads"
import { summariseSales } from "../currency-reports"

/**
 * S1/S3/S4: the money reports detect currencies with ONE bounded query and read at most the newest `reportRowCap()` orders
 * per currency; nothing pages through every order of an arbitrary period, and `truncated` is a real value.
 */
const list = listTenantOrders as jest.Mock
const shares = vendorOrderShares as jest.Mock
const order = (id: string, currency_code: string | null, total = "1.000", over: any = {}) => ({ id, status: "pending", currency_code, total, created_at: "2026-12-02T10:00:00.000Z", items: [], payment_collections: [], ...over })
const many = (prefix: string, cur: string | null, n: number) => Array.from({ length: n }, (_, i) => order(`${prefix}${i}`, cur, "0.001"))

function mkCtx(currencies: Array<string | null>, extra: Record<string, any> = {}) {
  const raw = jest.fn(async (_sql: string, _b?: any[]) => ({ rows: currencies.map((currency_code) => ({ currency_code })) }))
  const mk = { listVendorOrders: jest.fn(async (_f?: any, _o?: any): Promise<any[]> => []), listVendors: jest.fn(async (_f?: any, _o?: any): Promise<any[]> => []) }
  const ctx: any = {
    tenantId: "ten_1", vendorId: null, actor: { type: "user", id: "u1", memberships: {} },
    container: { resolve: (key: string) => key === "__pg_connection__" ? { raw, transaction: async (fn: any) => fn({ raw }) } : key === "foulad_marketplace" ? mk : key === "foulad_tenant" ? { retrieveTenant: async () => ({ id: "ten_1", name: "B", mode: "marketplace", default_currency_code: "bhd" }) } : key === "foulad_agent_governance" ? { listAndCountApprovalRequests: async () => [[], 0] } : ({} as any) },
    ...extra,
  }
  return { ctx, raw, mk }
}
const byCurrency = (rowsBy: Record<string, any[]>) => list.mockImplementation(async (_c: any, f: any, take: number, skip: number) => ({ rows: (rowsBy[String(f.currency_code)] ?? []).slice(skip, skip + take), count: 0 }))
beforeEach(() => { list.mockReset(); shares.mockReset(); shares.mockResolvedValue(null); delete process.env.SEDRA_REPORT_ROW_CAP })

describe("boundedPeriodOrders", () => {
  it("one distinct-currency query, then one capped read per currency (never an offset walk)", async () => {
    const { ctx, raw } = mkCtx(["bhd", "usd"])
    byCurrency({ bhd: many("b", "bhd", 3), usd: many("u", "usd", 2) })
    const r = await boundedPeriodOrders(ctx, { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-31T00:00:00Z"), fields: ["id"] })
    expect(raw).toHaveBeenCalledTimes(1)
    expect(String(raw.mock.calls[0][0])).toMatch(/select distinct o\.currency_code/)
    expect(String(raw.mock.calls[0][0])).toMatch(/o\.created_at <= \?/)
    expect(raw.mock.calls[0][1]![0]).toEqual(["sc_1"])
    expect(list).toHaveBeenCalledTimes(2)
    for (const c of list.mock.calls) { expect(c[2]).toBe(1001); expect(c[3]).toBe(0); expect(c[1]).toHaveProperty("currency_code"); expect(c[5]).toBeNull() }
    expect(r).toMatchObject({ truncated: false, truncated_currencies: [], currencies: ["bhd", "usd"] })
    expect(r.rows).toHaveLength(5)
  })
  it("over 1000 orders of one currency: the newest 1000 are read and truncated is true; a smaller currency is not marked", async () => {
    const { ctx } = mkCtx(["bhd", "usd"])
    byCurrency({ bhd: many("b", "bhd", 1005), usd: many("u", "usd", 1000) })
    const r = await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })
    expect(r.rows.filter((o) => o.currency_code === "bhd")).toHaveLength(1000)
    expect(r).toMatchObject({ truncated: true, truncated_currencies: ["bhd"] })
    const s = summariseSales(r.rows, new Date(0), new Date(), r)
    expect(s).toMatchObject({ truncated: true, mixed_currency: true })
    expect(s.currencies.find((c) => c.currency_code === "bhd")).toMatchObject({ orders: 1000, truncated: true })
    expect(s.currencies.find((c) => c.currency_code === "usd")).not.toHaveProperty("truncated")
  })
  it("exactly the cap is not truncated; the cap is configurable", async () => {
    const { ctx } = mkCtx(["bhd"])
    byCurrency({ bhd: many("b", "bhd", 1000) })
    expect((await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })).truncated).toBe(false)
    process.env.SEDRA_REPORT_ROW_CAP = "3"
    expect(reportRowCap()).toBe(3)
    byCurrency({ bhd: many("b", "bhd", 4) })
    expect(await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })).toMatchObject({ truncated: true })
    process.env.SEDRA_REPORT_ROW_CAP = "nope"
    expect(reportRowCap()).toBe(1000)
  })
  it("a currency sold only in an old order is detected even when another currency has 1000 newer orders", async () => {
    const { ctx } = mkCtx(["bhd", "usd"])
    byCurrency({ bhd: many("b", "bhd", 1000), usd: [order("old", "usd", "0.10")] })
    const r = await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })
    const s = summariseSales(r.rows, new Date(0), new Date(), r)
    expect(s.mixed_currency).toBe(true)
    expect(s.currencies.map((c) => [c.currency_code, c.revenue])).toEqual([["bhd", "1.000"], ["usd", "0.10"]])
    expect(s.truncated).toBe(false)
  })
  it("a null currency code is read (not dropped) and lands in unknown_currency, beside the real currency", async () => {
    const { ctx } = mkCtx(["bhd", null])
    byCurrency({ bhd: [order("a", "bhd")], null: [order("b", null, "2.000")] })
    const r = await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })
    expect(list.mock.calls.map((c) => c[1].currency_code)).toEqual(["bhd", null])
    const s = summariseSales(r.rows, new Date(0), new Date(), r)
    expect(s.currencies.map((c) => c.currency_code)).toEqual(["bhd", "unknown_currency"])
  })
  it("a canceled order in a second currency is read (counted as canceled) but does not make the business mixed", async () => {
    const { ctx } = mkCtx(["bhd", "usd"])
    byCurrency({ bhd: [order("a", "bhd")], usd: [order("c", "usd", "9.00", { status: "canceled" })] })
    const r = await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })
    const s = summariseSales(r.rows, new Date(0), new Date(), r)
    expect(s).toMatchObject({ mixed_currency: false, currency_code: "bhd", orders: 1, canceled_orders: 1 })
  })
  it("an exclusive end uses < in the detection query", async () => {
    const { ctx, raw } = mkCtx([])
    await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), exclusiveTo: true, fields: ["id"] })
    expect(String(raw.mock.calls[0][0])).toMatch(/o\.created_at < \?/)
    expect(list).not.toHaveBeenCalled()
  })
  it("a vendor seat reads its shares once, restricts detection to them and hands them to every currency read", async () => {
    const map: any = Object.assign(new Map([["o1", { order_id: "o1" }]]), { truncated: false })
    shares.mockResolvedValue(map)
    const { ctx, raw } = mkCtx(["bhd", "usd"], { vendorId: "ven_1" })
    byCurrency({ bhd: [order("o1", "bhd")], usd: [] })
    await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })
    expect(shares).toHaveBeenCalledTimes(1)
    expect(raw.mock.calls[0][1]![3]).toEqual(["o1"])
    expect(String(raw.mock.calls[0][0])).toMatch(/o\.id = any/)
    for (const c of list.mock.calls) expect(c[5]).toBe(map)
  })
  it("a vendor with no shares reads nothing; truncated shares make the report truncated", async () => {
    shares.mockResolvedValue(Object.assign(new Map(), { truncated: false }))
    const { ctx, raw } = mkCtx(["bhd"], { vendorId: "ven_1" })
    expect(await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })).toMatchObject({ rows: [], truncated: false })
    expect(raw).not.toHaveBeenCalled()
    shares.mockResolvedValue(Object.assign(new Map([["o1", {}]]), { truncated: true }))
    byCurrency({ bhd: [order("o1", "bhd")] })
    expect((await boundedPeriodOrders(ctx, { from: new Date(0), to: new Date(), fields: ["id"] })).truncated).toBe(true)
  })
})

describe("business reports are exact SQL aggregates: a fixed number of bounded statements, no order paging", () => {
  const run = (name: string, ctx: any, input: any = {}) => (getCapability(name) as any).handler(ctx, input)
  const plan = (over: Record<string, any[]> = {}) => (sql: string) => {
    const s = String(sql)
    if (/statement_timeout/.test(s)) return { rows: [] }
    if (/from "order" o left join lateral/.test(s) && /filter \(where o\.status = 'canceled'\)/.test(s)) return { rows: over.orders ?? [{ currency_code: "bhd", orders: 10000, canceled: 3, revenue: "12345.678", missing: 0 }, { currency_code: "usd", orders: 4, canceled: 0, revenue: "10.05", missing: 0 }] }
    if (/raw_return_received_quantity/.test(s)) return { rows: over.returned ?? [] }
    if (/payment_collection pc/.test(s)) return { rows: over.refunds ?? [{ currency_code: "bhd", refunded: "1.001" }] }
    if (/to_char/.test(s)) return { rows: over.days ?? [{ currency_code: "bhd", day: "2026-12-02", orders: 10000, revenue: "12345.678" }, { currency_code: "usd", day: "2026-12-02", orders: 4, revenue: "10.05" }] }
    if (/row_number\(\)/.test(s)) return { rows: over.products ?? [{ currency_code: "bhd", title: "Tea", units: "20000", revenue: "100.000" }] }
    return { rows: [] }
  }
  it("reports.sales_summary: 4 aggregate statements plus one bounded returned-goods probe in one timed transaction, no order is read, totals exact and complete", async () => {
    const { ctx, raw } = mkCtx([])
    raw.mockImplementation(async (sql: string) => plan()(sql) as any)
    const r = await run("reports.sales_summary", ctx, { from: "1970-01-01T00:00:00.000Z" })
    expect(list).not.toHaveBeenCalled()
    const sqls = raw.mock.calls.map((c) => String(c[0]))
    expect(sqls).toHaveLength(7)
    expect(sqls[0]).toBe("set transaction isolation level repeatable read read only")
    expect(sqls[1]).toMatch(/set local statement_timeout = 20000/)
    for (const q of sqls.slice(2)) { expect(q).toMatch(/o\.sales_channel_id = any\(\?\)/); expect(q).toMatch(/o\.created_at >= \? and o\.created_at <= \?/); expect(q).not.toMatch(/limit 10000|select \*/) }
    expect(sqls[5]).toMatch(/rn <= 10/)
    // Returned goods: only orders that have returned units, bounded (no returned units here, so no item/tax/adjustment statements follow).
    expect(sqls[6]).toMatch(/raw_return_received_quantity/); expect(sqls[6]).toMatch(/limit 2001/)
    expect(r).toMatchObject({ completeness: "complete", truncated: false, mixed_currency: true, revenue: null, orders: 10004, canceled_orders: 3 })
    const by = (c: string) => r.currencies.find((x: any) => x.currency_code === c)
    expect(by("bhd")).toMatchObject({ orders: 10000, revenue: "12345.678", refunded: "1.001", net_revenue: "12344.677", average_order_value: "1.235", canceled_orders: 3 })
    expect(by("usd")).toMatchObject({ orders: 4, revenue: "10.05", average_order_value: "2.51" })
    expect(by("bhd").top_products).toEqual([{ title: "Tea", units: 20000, revenue: "100.000" }])
  })
  it("a statement timeout fails the report with report_window_too_large and never returns a partial figure", async () => {
    const { ctx, raw } = mkCtx([])
    raw.mockImplementation(async (sql: string) => { if (/lateral/.test(String(sql))) throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }); return { rows: [] } })
    await expect(run("reports.sales_summary", ctx, {})).rejects.toMatchObject({ code: "report_window_too_large" })
  })
  it("orders whose engine totals are missing make the summary incomplete: null money, partial_* labelled, never a total", async () => {
    const { ctx, raw } = mkCtx([])
    raw.mockImplementation(async (sql: string) => plan({ orders: [{ currency_code: "bhd", orders: 5, canceled: 0, revenue: "4.000", missing: 1 }], refunds: [], days: [], products: [] })(sql) as any)
    const r = await run("reports.sales_summary", ctx, {})
    expect(r).toMatchObject({ completeness: "incomplete", completeness_reason: "order_totals_unavailable", truncated: true, revenue: null, refunded: null, net_revenue: null, average_order_value: null, covered: { orders: 4 } })
    expect(r.currencies[0]).toMatchObject({ revenue: null, partial: true, partial_revenue: "4.000", orders: 5 })
  })
  it("a vendor seat reads its shares under the cap and is declared incomplete (null totals) when the cap is hit", async () => {
    process.env.SEDRA_REPORT_ROW_CAP = "2"
    shares.mockResolvedValue(Object.assign(new Map([["o1", {}], ["o2", {}], ["o3", {}]]), { truncated: false }))
    const { ctx } = mkCtx(["bhd"], { vendorId: "ven_1" })
    byCurrency({ bhd: many("b", "bhd", 3) })
    const r = await run("reports.sales_summary", ctx, {})
    expect(r).toMatchObject({ completeness: "incomplete", truncated: true, revenue: null, net_revenue: null })
    expect(r.currencies[0]).toMatchObject({ revenue: null, partial_revenue: "0.002", partial: true })
    expect(JSON.stringify(r)).not.toMatch(/"revenue":0\.00/)
  })
  it("reports.daily_briefing: four window aggregates plus one best-seller query, no order reads for the figures", async () => {
    const { ctx, raw } = mkCtx([])
    raw.mockImplementation((async (sql: string) => {
      const s = String(sql)
      if (/set local/.test(s)) return { rows: [] }
      if (/group by o\.currency_code/.test(s)) return { rows: [{ currency_code: "bhd", orders: 2, revenue: "3.000", missing: 0 }] }
      if (/group by li\.title/.test(s)) return { rows: [{ title: "Tea", units: "4" }] }
      return { rows: [] }
    }) as any)
    list.mockResolvedValue({ rows: [], count: 0 })
    const r = await run("reports.daily_briefing", ctx, {})
    const agg = raw.mock.calls.map((c) => String(c[0])).filter((q) => /group by o\.currency_code/.test(q))
    expect(agg).toHaveLength(4)
    for (const q of agg) expect(q).toMatch(/o\.created_at < \?/)
    expect(list.mock.calls.every((c) => c[2] === 200)).toBe(true)
    expect(r).toMatchObject({ completeness: "complete", truncated: false, mixed_currency: false, today: { orders: 2, revenue: 3 }, yesterday: { top_products: [{ title: "Tea", units: 4 }] } })
  })
  it("reports.daily_briefing: a window with missing totals makes it incomplete, null money and percentages", async () => {
    const { ctx, raw } = mkCtx([])
    raw.mockImplementation(async (sql: string) => /group by o\.currency_code/.test(String(sql)) ? { rows: [{ currency_code: "bhd", orders: 2, revenue: "3.000", missing: 1 }] } : { rows: [] })
    list.mockResolvedValue({ rows: [], count: 0 })
    const r = await run("reports.daily_briefing", ctx, {})
    expect(r).toMatchObject({ completeness: "incomplete", truncated: true, today: { orders: 2, revenue: null, vs_last_week_pct: null }, yesterday: { revenue: null } })
    expect(r.today.by_currency[0]).toMatchObject({ revenue: null, partial_revenue: "3.000", vs_last_week_pct: null })
  })
  it("marketplace.payouts.summary and vendors.list: one grouped statement each over every share, exact", async () => {
    const { ctx, raw, mk } = mkCtx([])
    raw.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (/set local/.test(s)) return { rows: [] }
      if (/filter \(where status = 'fulfilled'\)/.test(s)) return { rows: [{ vendor_id: "v1", currency_code: "bhd", orders: 6000, sales: "100.005", commission: "10.000", payable: "60.000", pending: "30.000" }, { vendor_id: "v1", currency_code: "usd", orders: 1, sales: "2.00", commission: "0.20", payable: "0.00", pending: "1.80" }] }
      return { rows: [{ vendor_id: "v1", currency_code: "bhd", orders: 6000, sales: "100.005" }] }
    })
    mk.listVendors.mockResolvedValue([{ id: "v1", handle: "v", name: "V", status: "active" }] as any)
    const p = await run("marketplace.payouts.summary", ctx, {})
    expect(mk.listVendorOrders).not.toHaveBeenCalled()
    expect(raw.mock.calls.filter((c) => /foulad_vendor_order/.test(String(c[0])))).toHaveLength(1)
    expect(p).toMatchObject({ completeness: "complete", truncated: false })
    expect(p.vendors[0]).toMatchObject({ mixed_currency: true, sales: null })
    expect(p.vendors[0].currencies[0]).toMatchObject({ currency_code: "bhd", orders: 6000, sales: "100.005", commission: "10.000", payable: "60.000", pending: "30.000" })
    const v = await run("marketplace.vendors.list", ctx, {})
    expect(mk.listVendorOrders).not.toHaveBeenCalled()
    expect(v[0]).toMatchObject({ sales_30d: 100.005, orders_30d: 6000, completeness: "complete" })
    expect(v[0]).not.toHaveProperty("sales_truncated")
  })
})
