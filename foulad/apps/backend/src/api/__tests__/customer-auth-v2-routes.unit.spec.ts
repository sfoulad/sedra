/**
 * Customer authentication v2 (D15, ADR 0019): the closed customer routes are registered in api/middlewares.ts, the
 * email code routes refuse with the flag on, and merchant authentication is never matched.
 */
import config from "../middlewares"
import { customerPasswordRoutesClosed } from "../../lib/foulad/customer-auth-v2"
import { storeCustomerMetadataGuard } from "../../lib/foulad/store-customer-metadata-guard"

const routes: any[] = (config as any).routes
const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterEach(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

describe("middleware registration", () => {
  it("closes the stock customer password routes and customer self-registration, before the metadata guard", () => {
    for (const m of ["/auth/customer/emailpass", "/auth/customer/emailpass/*"]) expect(routes.some((r) => r.matcher === m && r.middlewares.includes(customerPasswordRoutesClosed))).toBe(true)
    const reg = routes.find((r) => r.matcher === "/store/customers" && (r.methods ?? []).includes("POST"))
    expect(reg.middlewares.indexOf(customerPasswordRoutesClosed)).toBe(0)
    expect(reg.middlewares).toContain(storeCustomerMetadataGuard)
  })
  it("never matches the staff password route (/auth/user/emailpass: merchants, vendors, platform admins)", () => {
    expect(routes.filter((r) => String(r.matcher).includes("/auth/user"))).toEqual([])
    expect(routes.filter((r) => r.middlewares?.includes(customerPasswordRoutesClosed)).map((r) => r.matcher).sort()).toEqual(["/auth/customer/emailpass", "/auth/customer/emailpass/*", "/store/customers"])
  })
})

describe("customer email code routes", () => {
  const call = async (mod: string, body: any) => {
    const { POST } = require(mod)
    const out: any = { status: 200 }
    const res: any = { status: (s: number) => ((out.status = s), res), json: (b: any) => ((out.body = b), res), setHeader: () => res }
    await POST({ path: mod, headers: {}, body, params: {}, scope: { resolve: () => { throw new Error("must not be reached") } } }, res)
    return out
  }
  it("flag on: start and verify answer 403 customer_sign_in_method_retired before anything is sent or checked", async () => {
    process.env[FLAG] = "1"
    for (const [mod, body] of [["../foulad/customer/auth/email/start/route", { email: "a@example.com" }], ["../foulad/customer/auth/email/verify/route", { email: "a@example.com", code: "123456" }]] as const) {
      const o = await call(mod, body)
      expect(o.status).toBe(403)
      expect(JSON.stringify(o.body)).toMatch(/customer_sign_in_method_retired/)
    }
  })
  it("the Sedra path aliases are the same handlers", () => {
    expect(require("../sedra/customer/auth/email/start/route").POST).toBe(require("../foulad/customer/auth/email/start/route").POST)
    expect(require("../sedra/customer/auth/email/verify/route").POST).toBe(require("../foulad/customer/auth/email/verify/route").POST)
  })
})
