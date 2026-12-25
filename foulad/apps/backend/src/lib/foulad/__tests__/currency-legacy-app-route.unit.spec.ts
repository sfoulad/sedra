/** Wiring: POST /sedra/app/invoke/:capability applies the older-build view only without the opt-in header. */
const data = { mixed_currency: true, currencies: [{ currency_code: "bhd", orders: 1, revenue: "1.000", refunded: "0.000", net_revenue: "1.000", average_order_value: "1.000", by_day: [], top_products: [] }, { currency_code: "usd", orders: 1, revenue: "2.00", by_day: [], top_products: [] }], revenue: null, by_day: [] }
jest.mock("../capabilities", () => ({}))
jest.mock("../app-auth", () => ({ appActor: async () => ({ actor: {}, sessionId: "s" }) }))
jest.mock("../authz", () => ({ withRequestContext: (a: any) => a }))
jest.mock("../act-as", () => ({ applyActAs: async (_s: any, a: any) => a }))
jest.mock("../registry", () => ({ getCapability: () => ({}) }))
jest.mock("../pipeline", () => ({ invoke: async () => ({ ok: true, status: "success", data }), resolveTenant: async () => ({ default_currency_code: "bhd" }) }))
jest.mock("../http", () => ({ sendError: (_r: any, e: any) => { throw e }, statusFor: () => 200 }))

import { POST } from "../../../api/foulad/app/invoke/[capability]/route"

async function call(headers: Record<string, string>) {
  let body: any
  const res: any = { setHeader: () => res, status: () => res, json: (b: any) => { body = b } }
  await POST({ params: { capability: "reports.sales_summary" }, headers, query: {}, body: { tenant: "x" }, scope: {} } as any, res)
  return body.data
}

describe("app invoke: currency reports", () => {
  it("fills legacy money for a build without the header", async () => {
    expect(await call({ "x-sedra-client": "ios", "x-sedra-app-build": "114" })).toMatchObject({ currency_code: "bhd", revenue: 1 })
  })
  it("passes the honest shape to a build that opts in", async () => {
    expect(await call({ "x-sedra-currency-reports": "grouped" })).toBe(data)
  })
})
