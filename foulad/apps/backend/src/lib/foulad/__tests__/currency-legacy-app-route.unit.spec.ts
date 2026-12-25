/** Wiring: POST /sedra/app/invoke/:capability applies the older-build view only without the opt-in header. */
const mockData: any = { mixed_currency: true, currencies: [{ currency_code: "bhd", orders: 1, revenue: "1.000", refunded: "0.000", net_revenue: "1.000", average_order_value: "1.000", by_day: [], top_products: [] }, { currency_code: "usd", orders: 1, revenue: "2.00", by_day: [], top_products: [] }], revenue: null, by_day: [] }
jest.mock("../capabilities", () => ({}))
jest.mock("../app-auth", () => ({ appActor: async () => ({ actor: {}, sessionId: "s" }) }))
jest.mock("../authz", () => ({ withRequestContext: (a: any) => a }))
jest.mock("../act-as", () => ({ applyActAs: async (_s: any, a: any) => a }))
jest.mock("../registry", () => ({ getCapability: () => ({}) }))
jest.mock("../pipeline", () => ({ invoke: async () => ({ ok: true, status: "success", data: mockData }), resolveTenant: async () => ({ default_currency_code: "bhd" }) }))

import { POST } from "../../../api/foulad/app/invoke/[capability]/route"

async function call(headers: Record<string, string>) {
  let body: any, status = 0
  const res: any = { setHeader: () => res, status: (s: number) => { status = s; return res }, json: (b: any) => { body = b } }
  await POST({ params: { capability: "reports.sales_summary" }, headers, query: {}, body: { tenant: "x" }, scope: {} } as any, res)
  return { status, body }
}

describe("app invoke: currency reports", () => {
  it("answers update-required to a build without the header", async () => {
    const r = await call({ "x-sedra-client": "ios", "x-sedra-app-build": "114" })
    expect(r.status).toBe(422)
    expect(r.body).toMatchObject({ ok: false, error: { code: "unprocessable", details: { reason: "app_update_required" }, user_message: { en: expect.stringContaining("Update Sedra"), ar: expect.any(String) } } })
    expect(JSON.stringify(r.body)).not.toContain("1.000")
  })
  it("passes the grouped shape to a build that opts in", async () => {
    const r = await call({ "x-sedra-currency-reports": "grouped" })
    expect(r.body.data).toBe(mockData)
  })
})
