/** A build that cannot read `completeness` is refused (422) instead of an incomplete report it would show as final. */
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
    it(`${capability}: 422 with no figures; passed to a build that reads completeness`, async () => {
      mockState.data = { completeness: "incomplete", products: [], promotions: [], partial_marker: "9.999" }
      for (const headers of OLD) {
        const r = await invoke(capability, headers)
        expect(r.status).toBe(422)
        expect(r.body.error.details).toMatchObject({ reason: "app_update_required" })
        expect(JSON.stringify(r.body)).not.toContain("9.999")
      }
      expect((await invoke(capability, AWARE)).status).toBe(200)
      mockState.data = { completeness: "complete" }
      expect((await invoke(capability, {})).status).toBe(200)
    })
  }

  it("platform analytics and finance: 422 for older builds", async () => {
    const call = (route: any, headers: Record<string, string>) => route({ headers, query: {}, scope: {} })
    mockState.series = [{ completeness: "incomplete" }]
    mockState.finance = "incomplete"
    for (const route of [analytics, finance]) {
      for (const headers of OLD) await expect(call(route, headers)).rejects.toMatchObject({ code: "unprocessable", details: { reason: "app_update_required" } })
      await expect(call(route, AWARE)).resolves.toBeDefined()
    }
  })
})
