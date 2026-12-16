import { WEBSITE_MODULE } from "../../../modules/website"
import { TENANT_MODULE } from "../../../modules/tenant"

/**
 * Only an active custom domain is routed, handed off to, or accepted as a payment return, and only for its own business.
 * Fakes only: no network, no database.
 */
jest.mock("../scope", () => ({ TenantScope: { publishableKeyIds: jest.fn(async () => ["apk_1"]) } }))
jest.mock("../website-address", () => ({ ROOT_HOST: "sedra.one", addressUrl: (a: string) => `https://sedra.one/${a}`, resolveAddress: jest.fn(async () => null), websiteUrl: jest.fn(async () => "https://www.shop.com") }))
jest.mock("../website", () => ({ publicSite: jest.fn() }))
jest.mock("../qa-context", () => ({ qaLinkBusiness: jest.fn() }))
jest.mock("../rate-limit", () => ({ rateLimit: () => ({ allowed: true }) }))

import { GET as resolveRoute } from "../../../api/foulad/sites/resolve/route"
import { tenantOfHost } from "../customers"
import { assertReturnUrl } from "../gateway-runtime"

type Row = Record<string, any>
const rows: Row[] = []
const match = (r: Row, f: Row): boolean => Object.entries(f).every(([k, v]) => {
  if (k === "$or") return (v as Row[]).some((x) => match(r, x))
  if (Array.isArray(v)) return v.includes(r[k])
  return r[k] === v
})
const keys = { listApiKeys: jest.fn(async () => [{ token: "pk_shop" }]) }
const scope: any = {
  resolve: (k: string) => {
    if (k === WEBSITE_MODULE) return { listDomains: jest.fn(async (f: Row) => rows.filter((r) => match(r, f))) }
    if (k === TENANT_MODULE) return { retrieveTenant: jest.fn(async (id: string) => ({ id, handle: "shop", status: "active" })), listTenants: jest.fn(async () => []) }
    if (k === "api_key") return keys
    throw new Error(`unexpected resolve ${k}`)
  },
}
const call = async (host: string) => {
  const res: any = { statusCode: 200, headers: {}, setHeader(k: string, v: string) { this.headers[k] = v }, status(n: number) { this.statusCode = n; return this }, json(b: any) { this.body = b; return this } }
  await resolveRoute({ ip: "1.1.1.1", query: { host }, scope } as any, res)
  return res
}
const dom = (status: string, extra: Row = {}) => ({ tenant_id: "ten_a", hostname: "www.shop.com", kind: "custom", status, ...extra })
beforeEach(() => { rows.length = 0 })

describe("sites resolve: which hostnames the Worker may serve", () => {
  it("serves an active custom domain, naming its kind and status", async () => {
    rows.push(dom("active"))
    const r = await call("www.shop.com")
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ host: "www.shop.com", publishable_key: "pk_shop", domain_kind: "custom", domain_status: "active" })
  })
  it.each(["pending_verification", "verified", "provisioning", "failed", "removed"])("answers 404 for a %s custom domain", async (status) => {
    rows.push(dom(status))
    expect((await call("www.shop.com")).statusCode).toBe(404)
  })
  it("answers 404 for an unknown host and for a custom row on a platform host", async () => {
    expect((await call("www.nobody.com")).statusCode).toBe(404)
    rows.push(dom("active", { hostname: "evil.workers.dev" }))
    expect((await call("evil.workers.dev")).statusCode).toBe(404)
  })
  it("keeps serving an existing legacy Sedra subdomain row", async () => {
    rows.push(dom("verified", { hostname: "old.sedra.one", kind: "sedra_subdomain" }))
    expect((await call("old.sedra.one")).statusCode).toBe(200)
  })
})

describe("central sign-in handoff target", () => {
  it("is the business of an ACTIVE custom domain only", async () => {
    rows.push(dom("active"), dom("verified", { hostname: "www.pending.com", tenant_id: "ten_b" }), dom("provisioning", { hostname: "www.prov.com", tenant_id: "ten_c" }))
    expect(await tenantOfHost(scope, "www.shop.com")).toBe("ten_a")
    expect(await tenantOfHost(scope, "www.pending.com")).toBeNull()
    expect(await tenantOfHost(scope, "www.prov.com")).toBeNull()
    expect(await tenantOfHost(scope, "www.unknown.com")).toBeNull()
  })
  it("never targets a business other than the domain's owner", async () => {
    rows.push(dom("active"), dom("active", { hostname: "www.other.com", tenant_id: "ten_b" }))
    expect(await tenantOfHost(scope, "www.other.com")).toBe("ten_b")
    expect(await tenantOfHost(scope, "www.other.com")).not.toBe("ten_a")
  })
})

describe("payment return URLs", () => {
  it("accepts this business's own active domain and refuses others, inactive ones and look-alikes", async () => {
    rows.push(dom("active"), dom("provisioning", { hostname: "www.prov.com" }), dom("active", { hostname: "www.other.com", tenant_id: "ten_b" }))
    await expect(assertReturnUrl(scope, "ten_a", "https://www.shop.com/checkout/done")).resolves.toContain("www.shop.com")
    await expect(assertReturnUrl(scope, "ten_a", "https://www.prov.com/x")).rejects.toMatchObject({ details: { reason: "return_url" } })
    await expect(assertReturnUrl(scope, "ten_a", "https://www.other.com/x")).rejects.toMatchObject({ details: { reason: "return_url" } })
    await expect(assertReturnUrl(scope, "ten_a", "https://www.shop.com.evil.com/x")).rejects.toMatchObject({ details: { reason: "return_url" } })
    await expect(assertReturnUrl(scope, "ten_a", "http://www.shop.com/x")).rejects.toMatchObject({ details: { reason: "return_url" } })
  })
})
