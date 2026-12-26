/** Wiring: POST /sedra/app/invoke/:capability applies the older-build view only without the opt-in header. */
const mockData: any = { mixed_currency: true, currencies: [{ currency_code: "bhd", orders: 1, revenue: "1.000", refunded: "0.000", net_revenue: "1.000", average_order_value: "1.000", by_day: [], top_products: [] }, { currency_code: "usd", orders: 1, revenue: "2.00", by_day: [], top_products: [] }], revenue: null, by_day: [] }
jest.mock("../capabilities", () => ({}))
jest.mock("../app-auth", () => ({ appActor: async () => ({ actor: {}, sessionId: "s" }) }))
jest.mock("../authz", () => ({ withRequestContext: (a: any) => a }))
jest.mock("../act-as", () => ({ applyActAs: async (_s: any, a: any) => a }))
const mockAudit = jest.fn()
jest.mock("../admin-audit", () => ({ audit: (...a: any[]) => mockAudit(...a) }))
jest.mock("../registry", () => ({ getCapability: () => ({}) }))
jest.mock("../pipeline", () => ({ invoke: async () => ({ ok: true, status: "success", data: (global as any).__legacyData ?? mockData }), resolveTenant: async () => ({ default_currency_code: "bhd" }) }))

beforeEach(() => mockAudit.mockClear())
import { POST } from "../../../api/foulad/app/invoke/[capability]/route"

async function call(headers: Record<string, string>, capability = "reports.sales_summary", scope: any = {}) {
  let body: any, status = 0
  const res: any = { setHeader: () => res, status: (s: number) => { status = s; return res }, json: (b: any) => { body = b } }
  await POST({ params: { capability }, headers, query: {}, body: { tenant: "x" }, scope } as any, res)
  return { status, body }
}

describe("app invoke: currency reports", () => {
  it("answers update-required to a build without the header", async () => {
    const r = await call({ "x-sedra-client": "ios", "x-sedra-app-build": "114" })
    expect(r.status).toBe(403)
    expect(r.body).toMatchObject({ ok: false, error: { code: "forbidden", details: { reason: "app_update_required" }, user_message: { en: expect.stringContaining("Update Sedra"), ar: expect.any(String) } } })
    expect(JSON.stringify(r.body)).not.toContain("1.000")
  })
  it("passes the grouped shape to a build that opts in", async () => {
    const r = await call({ "x-sedra-currency-reports": "grouped" })
    expect(r.body.data).toBe(mockData)
  })
})

describe("app invoke: refusal trace and the mixed daily briefing", () => {
  afterEach(() => { delete (global as any).__legacyData })
  it("logs the refusal (capability and tenant reference only, no amounts) so retirement can be counted", async () => {
    const info = jest.fn()
    const r = await call({}, "reports.sales_summary", { resolve: () => ({ info }) })
    expect(r.status).toBe(403)
    expect(info).toHaveBeenCalledTimes(1)
    const line = JSON.parse(info.mock.calls[0][0])
    expect(line).toEqual({ event: "legacy_currency_view_refused", capability: "reports.sales_summary", actor: undefined, tenant: "x", client_sends_grouped: false })
  })
  it("audits the refusal: actor, capability, tenant, reason, never an amount", async () => {
    const r = await call({}, "reports.sales_summary", { resolve: () => ({ info: jest.fn() }) })
    expect(r.status).toBe(403)
    expect(mockAudit).toHaveBeenCalledTimes(1)
    const [, , tenantId, action, cls, input, result] = mockAudit.mock.calls[0]
    expect(tenantId).toBeNull()
    expect([action, cls]).toEqual(["app.legacy_currency_view_refused", "read"])
    expect(input).toEqual({ capability: "reports.sales_summary", reason: "app_update_required", client_sends_grouped: false, client_sends_completeness: false })
    expect(result).toEqual({ refused: true })
    expect(JSON.stringify(mockAudit.mock.calls[0])).not.toMatch(/1\.000/)
  })
  it("a build that sends only `grouped` is refused an INCOMPLETE report (it cannot read completeness); one that sends `grouped, completeness` gets it", async () => {
    ;(global as any).__legacyData = { completeness: "incomplete", truncated: true, mixed_currency: false, revenue: null, orders: 40, currencies: [{ currency_code: "bhd", orders: 40, revenue: null, partial_revenue: "9.000" }] }
    const only = await call({ "x-sedra-currency-reports": "grouped" })
    expect(only.status).toBe(403)
    expect(only.body.error.details).toMatchObject({ reason: "app_update_required" })
    expect(JSON.stringify(only.body)).not.toMatch(/9\.000|"orders":40/)
    expect(mockAudit).toHaveBeenCalledTimes(1)
    expect(mockAudit.mock.calls[0][5]).toMatchObject({ client_sends_grouped: true, client_sends_completeness: false })
    const aware = await call({ "x-sedra-currency-reports": "grouped, completeness" })
    expect(aware.status).toBe(200)
    expect(aware.body.data.completeness).toBe("incomplete")
    expect(mockAudit).toHaveBeenCalledTimes(1)
    // a complete report passes unchanged to a grouped-only build
    ;(global as any).__legacyData = { completeness: "complete", truncated: false, mixed_currency: false, revenue: 1, orders: 1, currencies: [] }
    expect((await call({ "x-sedra-currency-reports": "grouped" })).status).toBe(200)
    // the briefing of a grouped-only build: today and yesterday null, never revenue null beside real counts
    ;(global as any).__legacyData = { completeness: "incomplete", truncated: true, mixed_currency: false, today: { orders: 3, revenue: null }, yesterday: { orders: 2, revenue: null }, to_fulfill: { count: 1 } }
    const b = await call({ "x-sedra-currency-reports": "grouped" }, "reports.daily_briefing")
    expect(b.body.data).toMatchObject({ today: null, yesterday: null, completeness: "incomplete", to_fulfill: { count: 1 } })
  })
  it("a failing logger never changes the answer", async () => {
    const r = await call({}, "reports.sales_summary", { resolve: () => { throw new Error("no logger") } })
    expect(r.status).toBe(403)
  })
  it("older build, mixed briefing: today and yesterday are null and the response is marked; a grouped build keeps the shape", async () => {
    const briefing = { mixed_currency: true, currency_code: null, today: { orders: 7, revenue: null, by_currency: [{ currency_code: "bhd", orders: 4, revenue: "4.000", vs_last_week_pct: null }] }, yesterday: { orders: 1, revenue: null, by_currency: [] }, pending_approvals: 0 }
    ;(global as any).__legacyData = briefing
    const old = await call({}, "reports.daily_briefing")
    expect(old.status).toBe(200)
    expect(old.body.data).toMatchObject({ mixed_currency: true, today: null, yesterday: null, pending_approvals: 0 })
    expect(old.body.meta).toMatchObject({ legacy_currency_view: true })
    const grouped = await call({ "x-sedra-currency-reports": "grouped" }, "reports.daily_briefing")
    expect(grouped.body.data).toBe(briefing)
  })
  it("older build, single-currency briefing: unchanged and unmarked", async () => {
    const briefing = { mixed_currency: false, currency_code: "bhd", today: { orders: 2, revenue: 5, by_currency: [] }, yesterday: { orders: 1, revenue: 1, by_currency: [] } }
    ;(global as any).__legacyData = briefing
    const r = await call({}, "reports.daily_briefing")
    expect(r.body.data).toBe(briefing)
    expect(r.body.meta?.legacy_currency_view).toBeUndefined()
  })
})
