/**
 * GET /store/sedra/tenant under load: the catalog stamp is computed only when a caller asks for it (`?stamp=1`; the
 * storefront Worker never does), and shoppers behind one NAT address are never rate limited at checkout.
 */
import crypto from "crypto"

jest.mock("../scope", () => ({ tenantCategoryIds: async () => [], TenantScope: {} }))
const stamp = jest.fn(async () => "stamp-1")
jest.mock("../storefront-cache-version", () => ({ ...jest.requireActual("../storefront-cache-version"), storefrontCacheVersion: (...a: any[]) => (stamp as any)(...a) }))
jest.mock("../../../api/store/foulad/_tenant", () => ({
  storeTenant: async () => ({ tenant: { id: "ten_1", handle: "shop", name: "Shop", status: "active", default_currency_code: "bhd", default_locale: "en", supported_locales: { locales: ["en"] }, timezone: "Asia/Bahrain", settings: {}, theme: {}, content: {} }, salesChannelIds: ["sc_1"] }),
}))
jest.mock("../website-address", () => ({ websiteUrl: async () => "https://sedra.one/shop" }))
jest.mock("../vat", () => ({ chargesVat: async () => false, vatRegistrationOf: () => ({ registered: false }) }))

import { GET } from "../../../api/store/foulad/tenant/route"
import { TENANT_RATE_LIMIT } from "../storefront-cache-version"

const SECRET = "s".repeat(32)
const signedHeaders = (ip: string) => {
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = crypto.createHmac("sha256", SECRET).update(`storefront:${ip}.${ts}`).digest("base64url")
  return { "x-publishable-api-key": "pk_tenant_load", "x-sedra-client-ip": ip, "x-sedra-client-ip-ts": ts, "x-sedra-client-ip-sig": sig, "x-forwarded-for": "198.51.100.9" }
}
async function read(query: any, headers: Record<string, string>) {
  const out: any = { code: 200 }
  const res: any = { setHeader: () => {}, status: (n: number) => { out.code = n; return res }, json: (b: any) => { out.body = b; return res } }
  const req: any = { query, headers, scope: { resolve: () => ({ listRegions: async () => [{ id: "reg_1" }] }) } }
  await GET(req, res)
  return out
}

beforeEach(() => { stamp.mockClear(); process.env.SEDRA_STOREFRONT_IP_SECRET = SECRET })
afterAll(() => { delete process.env.SEDRA_STOREFRONT_IP_SECRET })

describe("GET /store/sedra/tenant", () => {
  it("does not compute the catalog stamp unless asked: cache_version is null and the stamp query never runs", async () => {
    const r = await read({}, signedHeaders("203.0.113.50"))
    expect(r.code).toBe(200)
    expect(r.body.tenant.cache_version).toBeNull()
    expect(stamp).not.toHaveBeenCalled()
  })

  it("computes it only with ?stamp=1", async () => {
    const r = await read({ stamp: "1" }, signedHeaders("203.0.113.51"))
    expect(r.body.tenant.cache_version).toEqual(expect.any(String))
    expect(stamp).toHaveBeenCalledTimes(1)
    expect((await read({ stamp: "0" }, signedHeaders("203.0.113.51"))).body.tenant.cache_version).toBeNull()
  })

  it("many shoppers on one NAT address reading the tenant at checkout are never 429 (live reads, same signed IP)", async () => {
    for (let i = 0; i < TENANT_RATE_LIMIT * 5; i++) expect((await read({}, signedHeaders("203.0.113.60"))).code).toBe(200)
    expect(stamp).not.toHaveBeenCalled()
  })

  it("stamp reads from one signed IP are still limited per IP", async () => {
    let last = 200
    for (let i = 0; i < TENANT_RATE_LIMIT + 5; i++) { try { last = (await read({ stamp: "1" }, signedHeaders("203.0.113.70"))).code } catch { last = 429 } }
    expect(last).not.toBe(200)
  })
})
