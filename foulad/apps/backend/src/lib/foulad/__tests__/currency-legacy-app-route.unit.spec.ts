/** Wiring: POST /sedra/app/invoke/:capability applies the older-build view only without the opt-in header. */
const mockData: any = { mixed_currency: true, currencies: [{ currency_code: "bhd", orders: 1, revenue: "1.000", refunded: "0.000", net_revenue: "1.000", average_order_value: "1.000", by_day: [], top_products: [] }, { currency_code: "usd", orders: 1, revenue: "2.00", by_day: [], top_products: [] }], revenue: null, by_day: [] }
jest.mock("../capabilities", () => ({}))
jest.mock("../app-auth", () => ({ appActor: async () => ({ actor: {}, sessionId: "s" }) }))
jest.mock("../authz", () => ({ withRequestContext: (a: any) => a }))
jest.mock("../act-as", () => ({ applyActAs: async (_s: any, a: any) => a }))
jest.mock("../registry", () => ({ getCapability: () => ({}) }))
jest.mock("../pipeline", () => ({ invoke: async () => ({ ok: true, status: "success", data: (global as any).__legacyData ?? mockData }), resolveTenant: async () => ({ default_currency_code: "bhd" }) }))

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
    expect(line).toEqual({ event: "legacy_currency_view_refused", capability: "reports.sales_summary", tenant: "x" })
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
