/**
 * Private QA storefront link: the signed, expiring token (qa-link.ts), the issuer (qa-storefront-link.ts), the QA request context
 * (qa-context.ts) and the public resolver (sites/resolve). The link opens ONE flagged test business and nothing else.
 */
jest.mock("../scope", () => ({ TenantScope: { tenantOfApiKey: async (_c: any, id: string) => (id === "key_real" ? "real" : id === "key_test" ? "test" : null) } }))
const sites = new Map<string, any>([["real", { address: "foulad" }], ["test", { address: "qashop" }]])
jest.mock("../pipeline", () => ({ resolveTenant: async (c: any, ref: string) => c.__tenants[ref] ?? Object.values(c.__tenants).find((t: any) => t.handle === ref) ?? null }))
const reviewer = jest.fn()
jest.mock("../onboarding/qa", () => ({ qaReviewer: (...a: any[]) => reviewer(...a) }))
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { WEBSITE_MODULE } from "../../../modules/website"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { issueQaLinkToken, verifyQaLinkToken, QA_LINK_MAX_TTL_S, QA_LINK_HEADER } from "../qa-link"
import { issueQaStorefrontLink, mayIssueQaLink } from "../qa-storefront-link"
import { isQaContext, qaContextMiddleware, qaLinkBusiness, clearQaContextCache } from "../qa-context"
import { inQaContext } from "../customer-auth-v2"

const SECRET = "s".repeat(48)
const T0 = 1_800_000_000_000
const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

describe("the token", () => {
  it("round-trips, names one business and expires", () => {
    const { token, expires_at } = issueQaLinkToken(SECRET, "test", 3600, T0)
    expect(token).toMatch(/^qa_[A-Za-z0-9_-]{60,300}$/)
    expect(Date.parse(expires_at)).toBe(Math.floor(T0 / 1000) * 1000 + 3600_000)
    expect(verifyQaLinkToken(SECRET, token, T0 + 1000)).toMatchObject({ tenantId: "test" })
    expect(verifyQaLinkToken(SECRET, token, T0 + 3601_000)).toBeNull()
  })
  it("is refused when tampered with, signed with another secret, truncated, or not a QA token", () => {
    const { token } = issueQaLinkToken(SECRET, "test", 3600, T0)
    const forged = issueQaLinkToken(SECRET, "real", 3600, T0).token
    expect(verifyQaLinkToken("t".repeat(48), token, T0)).toBeNull()
    // The payload of another business with this token's signature.
    const swapped = forged.slice(0, -43) + token.slice(-43)
    expect(verifyQaLinkToken(SECRET, swapped, T0)).toBeNull()
    expect(verifyQaLinkToken(SECRET, token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), T0)).toBeNull()
    expect(verifyQaLinkToken(SECRET, token.slice(0, 40), T0)).toBeNull()
    for (const bad of [null, undefined, 42, "", "qa_", "pk_" + "a".repeat(80), "preview-token-1234567890"]) expect(verifyQaLinkToken(SECRET, bad, T0)).toBeNull()
    expect(verifyQaLinkToken(undefined, token, T0)).toBeNull()
  })
  it("lifetime is clamped to 1 minute..24 hours and a secret is required", () => {
    expect(Date.parse(issueQaLinkToken(SECRET, "t", 10 ** 9, T0).expires_at) - Math.floor(T0 / 1000) * 1000).toBe(QA_LINK_MAX_TTL_S * 1000)
    expect(Date.parse(issueQaLinkToken(SECRET, "t", 1, T0).expires_at) - Math.floor(T0 / 1000) * 1000).toBe(60_000)
    expect(() => issueQaLinkToken("", "t")).toThrow()
  })
  it("a JWT or preview token signed with the same secret is not a QA link (domain-separated key)", () => {
    const jwt = require("jsonwebtoken").sign({ t: "test", e: Math.floor(T0 / 1000) + 3600, v: 1 }, SECRET)
    expect(verifyQaLinkToken(SECRET, jwt, T0)).toBeNull()
  })
})

const TENANTS: Record<string, any> = {
  real: { id: "real", handle: "foulad-store", name: "Foulad", status: "active", settings: {} },
  test: { id: "test", handle: "qa-shop", name: "QA Shop", status: "active", settings: { test_business: true } },
  handle_only: { id: "handle_only", handle: "qa-fake", name: "x", status: "active", settings: {} },
  suspended: { id: "suspended", handle: "qa-old", name: "x", status: "suspended", settings: { test_business: true } },
}
const audits: any[] = []
const container = (over: Record<string, any> = {}): any => ({
  __tenants: TENANTS,
  resolve: (k: string) => {
    if (k === ContainerRegistrationKeys.CONFIG_MODULE) return { projectConfig: { http: { jwtSecret: SECRET } } }
    if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => { if (!TENANTS[id]) throw new Error("not found"); return TENANTS[id] } }
    if (k === WEBSITE_MODULE) return { listWebsites: async ({ tenant_id }: any) => (sites.has(tenant_id) ? [sites.get(tenant_id)] : []), listDomains: async () => [] }
    if (k === AGENT_GOVERNANCE_MODULE) return { createAuditLogs: async (r: any) => { audits.push(r) } }
    if (k === Modules.API_KEY) return { listApiKeys: async ({ token }: any) => (token === PK_REAL ? [{ id: "key_real" }] : token === PK_TEST ? [{ id: "key_test" }] : []) }
    if (k in over) return over[k]
    throw new Error(`unexpected ${String(k)}`)
  },
})
const PK_REAL = "pk_" + "r".repeat(30), PK_TEST = "pk_" + "t".repeat(30)

describe("who may issue a link, and for what", () => {
  beforeEach(() => { audits.length = 0; reviewer.mockReset().mockRejectedValue(new Error("no")) })
  const admin: any = { type: "user", id: "usr_1", platformAdmin: true, memberships: {} }
  it("platform admins and QA identities may; a merchant, an API client and a non-QA user may not", async () => {
    expect(await mayIssueQaLink(container(), admin)).toBe("platform_admin")
    expect(await mayIssueQaLink(container(), { type: "user", id: "u", qaSession: true, memberships: {} } as any)).toBe("qa_identity")
    expect(await mayIssueQaLink(container(), { type: "user", id: "u", testConfined: true, memberships: {} } as any)).toBe("qa_identity")
    reviewer.mockResolvedValue({})
    expect(await mayIssueQaLink(container(), { type: "user", id: "u", memberships: {} } as any)).toBe("qa_reviewer")
    reviewer.mockRejectedValue(new Error("no"))
    await expect(mayIssueQaLink(container(), { type: "user", id: "u", memberships: { real: "owner" } } as any)).rejects.toMatchObject({ details: { reason: "qa_link_not_allowed" } })
    await expect(mayIssueQaLink(container(), { type: "api_client", id: "k", memberships: {} } as any)).rejects.toMatchObject({ details: { reason: "qa_link_not_allowed" } })
  })
  it("a real business, a qa- handle that is not flagged and a suspended test business all look like 'not found'", async () => {
    for (const b of ["foulad-store", "real", "qa-fake", "handle_only", "qa-old", "nope"]) await expect(issueQaStorefrontLink(container(), admin, { business: b })).rejects.toMatchObject({ code: "not_found" })
    expect(audits).toEqual([])
  })
  it("issues a link for the flagged test business: its sedra.one address, an expiry, an audit row without the token", async () => {
    const out = await issueQaStorefrontLink(container(), admin, { business: "qa-shop", ttl_minutes: 60 })
    expect(out.business).toEqual({ id: "test", handle: "qa-shop", name: "QA Shop" })
    expect(out.url).toMatch(/^https:\/\/sedra\.one\/qashop\?qa=qa_[A-Za-z0-9_-]+$/)
    const token = out.url.split("qa=")[1]
    expect(verifyQaLinkToken(SECRET, token)).toMatchObject({ tenantId: "test" })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ tenant_id: "test", actor_id: "usr_1", capability: "qa.storefront_link.issued", channel: "app.qa" })
    expect(JSON.stringify(audits[0])).not.toContain(token)
  })
  it("a test business without a sedra.one address is a conflict, not a broken link", async () => {
    sites.delete("test")
    await expect(issueQaStorefrontLink(container(), admin, { business: "test" })).rejects.toMatchObject({ details: { reason: "qa_link_no_address" } })
    sites.set("test", { address: "qashop" })
  })
})

describe("the QA request context (qa mode)", () => {
  const link = (tenant = "test") => issueQaLinkToken(SECRET, tenant, 3600).token
  const req = (headers: Record<string, string>) => ({ headers, scope: container() }) as any
  beforeEach(() => { clearQaContextCache(); process.env[FLAG] = "qa" })
  it("a store request with a flagged test business's key is QA; a real business's key never is, even with a valid link", async () => {
    expect(await isQaContext(req({ "x-publishable-api-key": PK_TEST }))).toBe(true)
    expect(await isQaContext(req({ "x-publishable-api-key": PK_REAL }))).toBe(false)
    expect(await isQaContext(req({ "x-publishable-api-key": PK_REAL, [QA_LINK_HEADER]: link() }))).toBe(false)
    expect(await isQaContext(req({ "x-publishable-api-key": "pk_unknown" + "x".repeat(20) }))).toBe(false)
    expect(await isQaContext(req({ "x-publishable-api-key": "garbage" }))).toBe(false)
  })
  it("a central request is QA only with a genuine link for a still-flagged, active test business", async () => {
    expect(await isQaContext(req({}))).toBe(false)
    expect(await isQaContext(req({ [QA_LINK_HEADER]: link() }))).toBe(true)
    expect(await isQaContext(req({ [QA_LINK_HEADER]: link("real") }))).toBe(false)
    expect(await isQaContext(req({ [QA_LINK_HEADER]: link("handle_only") }))).toBe(false)
    expect(await isQaContext(req({ [QA_LINK_HEADER]: link("suspended") }))).toBe(false)
    expect(await isQaContext(req({ [QA_LINK_HEADER]: "qa_" + "A".repeat(100) }))).toBe(false)
    // Unflagging the business kills every link already issued for it.
    TENANTS.test.settings = {}
    expect(await qaLinkBusiness(container(), link())).toBeNull()
    TENANTS.test.settings = { test_business: true }
  })
  it("the middleware runs the request inside the context in qa and on modes (production runs 1), never when opted out (0)", async () => {
    const seen = async (headers: Record<string, string>) => { let v: boolean | null = null; await qaContextMiddleware(req(headers), {} as any, () => { v = inQaContext() }); return v }
    expect(await seen({ "x-publishable-api-key": PK_TEST })).toBe(true)
    expect(await seen({ "x-publishable-api-key": PK_REAL })).toBe(false)
    process.env[FLAG] = "1"; expect(await seen({ "x-publishable-api-key": PK_TEST })).toBe(true)
    process.env[FLAG] = "0"; expect(await seen({ "x-publishable-api-key": PK_TEST })).toBe(false)
  })
  it("condition 2 under mode on: only a flagged test business's key or a signed, unexpired link sets it; a key alone grants nothing at a real business", async () => {
    const seen = async (headers: Record<string, string>) => { let v: boolean | null = null; await qaContextMiddleware(req(headers), {} as any, () => { v = inQaContext() }); return v }
    process.env[FLAG] = "1"
    expect(await seen({ "x-publishable-api-key": PK_REAL })).toBe(false)
    expect(await seen({ "x-publishable-api-key": PK_REAL, [QA_LINK_HEADER]: link() })).toBe(false)
    expect(await seen({ "x-publishable-api-key": "pk_unknown" + "x".repeat(20) })).toBe(false)
    expect(await seen({ [QA_LINK_HEADER]: link() })).toBe(true)
    expect(await seen({ [QA_LINK_HEADER]: link("real") })).toBe(false)
    const fresh = link()
    const spy = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 3600 * 1000)
    try { expect(await seen({ [QA_LINK_HEADER]: fresh })).toBe(false) } finally { spy.mockRestore() }
    expect(await seen({ [QA_LINK_HEADER]: "qa_" + "A".repeat(100) })).toBe(false)
    expect(await seen({})).toBe(false)
  })
})
