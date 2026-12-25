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
    container: { resolve: (key: string) => key === "__pg_connection__" ? { raw } : key === "foulad_marketplace" ? mk : key === "foulad_tenant" ? { retrieveTenant: async () => ({ id: "ten_1", name: "B", mode: "marketplace", default_currency_code: "bhd" }) } : key === "foulad_agent_governance" ? { listAndCountApprovalRequests: async () => [[], 0] } : ({} as any) },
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

describe("the capabilities go through the bounded path", () => {
  const run = (name: string, ctx: any, input: any = {}) => (getCapability(name) as any).handler(ctx, input)
  it("reports.sales_summary: one detection query and capped reads, truncated real", async () => {
    const { ctx, raw } = mkCtx(["bhd"])
    byCurrency({ bhd: many("b", "bhd", 1001) })
    const r = await run("reports.sales_summary", ctx, { from: "1970-01-01T00:00:00.000Z" })
    expect(raw).toHaveBeenCalledTimes(1)
    expect(list.mock.calls.every((c) => c[2] === 1001 && c[3] === 0)).toBe(true)
    expect(r).toMatchObject({ truncated: true, orders: 1000 })
    byCurrency({ bhd: many("b", "bhd", 10) })
    expect(await run("reports.sales_summary", ctx, {})).toMatchObject({ truncated: false, orders: 10 })
  })
  it("reports.daily_briefing: four exclusive-end windows, each bounded; no offset walk", async () => {
    const { ctx, raw } = mkCtx(["bhd"])
    list.mockImplementation(async (_c: any, f: any, take: number, skip: number) => ({ rows: f.currency_code === "bhd" ? many("b", "bhd", 2).slice(skip, skip + take) : [], count: 0 }))
    const r = await run("reports.daily_briefing", ctx, { low_stock_threshold: 5 })
    const windows = raw.mock.calls.filter((c) => /select distinct/.test(String(c[0])))
    expect(windows).toHaveLength(4)
    for (const w of windows) expect(String(w[0])).toMatch(/o\.created_at < \?/)
    expect(list.mock.calls.filter((c) => c[1].currency_code === "bhd").every((c) => c[2] === 1001 && c[3] === 0)).toBe(true)
    expect(r).toMatchObject({ truncated: false, mixed_currency: false })
  })
  it("marketplace.payouts.summary and vendors.list: page-size reads under a row cap, truncated when the cap is hit, never when not", async () => {
    const { ctx, mk } = mkCtx([])
    let n = 0
    mk.listVendorOrders.mockImplementation(async (_f: any, o: any) => Array.from({ length: o.take }, () => ({ id: `vo${n++}`, vendor_id: "v1", currency_code: "bhd", status: "open", subtotal: "1.000", commission: "0.100", payout: "0.900" })) as any)
    const p = await run("marketplace.payouts.summary", ctx, {})
    expect(p.truncated).toBe(true)
    expect(mk.listVendorOrders.mock.calls.length).toBeLessThanOrEqual(22)
    expect(mk.listVendorOrders.mock.calls.every((c: any[]) => (c[1] as any).take === 1000)).toBe(true)
    mk.listVendors.mockResolvedValue([{ id: "v1", handle: "v", name: "V", status: "active" }] as any)
    n = 0
    const v = await run("marketplace.vendors.list", ctx, {})
    expect(v[0]).toMatchObject({ sales_truncated: true })
    mk.listVendorOrders.mockReset(); mk.listVendorOrders.mockResolvedValue([{ id: "x", vendor_id: "v1", currency_code: "bhd", status: "open", subtotal: "1.000" }] as any)
    expect((await run("marketplace.payouts.summary", ctx, {})).truncated).toBe(false)
    expect((await run("marketplace.vendors.list", ctx, {}))[0]).not.toHaveProperty("sales_truncated")
  })
})
