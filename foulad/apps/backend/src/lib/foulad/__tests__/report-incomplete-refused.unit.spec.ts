/** A build that cannot read `completeness` is refused (403) instead of an incomplete report it would show as final. */
const mockState: { data: any; series: any[]; finance: string } = { data: {}, series: [], finance: "complete" }
jest.mock("../capabilities", () => ({}))
jest.mock("../app-auth", () => ({ appActor: async () => ({ actor: {}, sessionId: "s" }) }))
jest.mock("../authz", () => ({ withRequestContext: (a: any) => a }))
jest.mock("../act-as", () => ({ applyActAs: async (_s: any, a: any) => a }))
jest.mock("../admin-audit", () => ({ audit: jest.fn() }))
jest.mock("../registry", () => ({ getCapability: () => ({}) }))
jest.mock("../pipeline", () => ({ invoke: async () => ({ ok: true, status: "success", data: mockState.data }), resolveTenant: async () => ({ id: "t" }) }))
jest.mock("../../../api/foulad/app/_route", () => ({ appRoute: (_o: any, fn: any) => fn }))
jest.mock("../analytics", () => ({ salesSeries: async () => mockState.series, salesByBusiness: async () => [], financeSummary: async () => ({ merchant_sales: { completeness: mockState.finance } }) }))
jest.mock("../reporting", () => ({ parseFilters: async () => ({}), salesReport: async () => ({}), adminFinanceReports: async () => ({}) }))

import { POST } from "../../../api/foulad/app/invoke/[capability]/route"
import { GET as analytics } from "../../../api/foulad/app/admin/analytics/route"
import { GET as finance } from "../../../api/foulad/app/admin/finance/route"

const AWARE = { "x-sedra-currency-reports": "grouped, completeness" }
const OLD: Record<string, string>[] = [{}, { "x-sedra-currency-reports": "grouped" }]

async function invoke(capability: string, headers: Record<string, string>) {
  let body: any, status = 0
  const res: any = { setHeader: () => res, status: (s: number) => { status = s; return res }, json: (b: any) => { body = b } }
  await POST({ params: { capability }, headers, query: {}, body: { tenant: "x" }, scope: {} } as any, res)
  return { status, body }
}

describe("incomplete reports and builds without the completeness header", () => {
  for (const capability of ["reports.product_performance", "promotions.performance", "finance.offline_summary"]) {
    it(`${capability}: 403 with no figures; passed to a build that reads completeness`, async () => {
      mockState.data = { completeness: "incomplete", products: [], promotions: [], partial_marker: "9.999" }
      for (const headers of OLD) {
        const r = await invoke(capability, headers)
        expect(r.status).toBe(403)
        expect(r.body.error.details).toMatchObject({ reason: "report_incomplete" })
        expect(r.body.error.code).toBe("forbidden") // shipped builds drop an earlier period's figures only on 403/404
        expect(r.body.error.user_message.en).not.toMatch(/currenc|update/i)
        expect(r.body.error.user_message.ar).toBeTruthy()
        expect(JSON.stringify(r.body)).not.toContain("9.999")
      }
      expect((await invoke(capability, AWARE)).status).toBe(200)
      mockState.data = { completeness: "complete" }
      expect((await invoke(capability, {})).status).toBe(200)
    })
  }

  it("platform analytics and finance: 403 for older builds", async () => {
    const call = (route: any, headers: Record<string, string>) => route({ headers, query: {}, scope: {} })
    mockState.series = [{ completeness: "incomplete" }]
    mockState.finance = "incomplete"
    for (const route of [analytics, finance]) {
      for (const headers of OLD) await expect(call(route, headers)).rejects.toMatchObject({ code: "forbidden", details: { reason: "report_incomplete" } })
      await expect(call(route, AWARE)).resolves.toBeDefined()
    }
  })

  it("stays refused with the legacy layer switched off; the briefing returns no day figures", async () => {
    process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK = "false"
    try {
      let post: any
      jest.isolateModules(() => { post = require("../../../api/foulad/app/invoke/[capability]/route").POST })
      const run = async (capability: string, headers: Record<string, string>) => {
        let body: any, status = 0
        const res: any = { setHeader: () => res, status: (s: number) => { status = s; return res }, json: (b: any) => { body = b } }
        await post({ params: { capability }, headers, query: {}, body: { tenant: "x" }, scope: {} } as any, res)
        return { status, body }
      }
      const incomplete: Record<string, any> = {
        "reports.sales_summary": { completeness: "incomplete", revenue: null },
        "reports.compare_businesses": { businesses: [{ completeness: "incomplete", revenue: null }] },
        "marketplace.payouts.summary": { completeness: "incomplete", vendors: [] },
        "marketplace.vendors.list": [{ completeness: "incomplete", sales_30d: null }],
      }
      for (const [capability, data] of Object.entries(incomplete)) {
        mockState.data = data
        for (const headers of OLD) expect((await run(capability, headers)).status).toBe(403)
        expect((await run(capability, AWARE)).status).toBe(200)
      }
      mockState.data = { completeness: "incomplete", today: { revenue: null, orders: 3 }, yesterday: { revenue: null } }
      for (const headers of OLD) expect((await run("reports.daily_briefing", headers)).body.data).toMatchObject({ today: null, yesterday: null })
    } finally { delete process.env.SEDRA_LEGACY_CURRENCY_REPORTS_FALLBACK }
  })
})
