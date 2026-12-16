jest.mock("../../../api/foulad/app/_route", () => ({ appRoute: (_o: unknown, fn: any) => fn }))
jest.mock("../actor", () => ({ actorFromUser: jest.fn() }))
jest.mock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: async (_c: any, sc: string) => (sc === "sc_qa" ? "t_qa" : "t_real") } }))
import crypto from "crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { APP_ACCESS_MODULE } from "../../../modules/app-access"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { MERCHANT_PAYMENTS_MODULE } from "../../../modules/merchant-payments"
import { startEmailSignIn, verifyEmailCode } from "../customer-auth"
import { superAdminBootstrapAllowed } from "../app-auth"
import { assertQaCheckoutAllowed } from "../qa-customer"
import { rebuildRequester } from "../pipeline"
import { createAccount, storefrontProviders } from "../merchant-payments"
import { actorFromUser } from "../actor"
import { POST as appEmailVerify } from "../../../api/foulad/app/auth/email/verify/route"

/** Fixes from the security review of the QA-scoped credential. */
const QA = "q".repeat(48)
const DEV = "d".repeat(40)
const HASH = crypto.createHash("sha256").update(QA).digest("hex")
const saved = { ...process.env }
function setEnv(vars: Record<string, string>) {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
  Object.assign(process.env, saved)
  for (const k of ["FOULAD_DEV_AUTH_SECRET", "SEDRA_QA_AUTH_SECRET_SHA256", "FOULAD_SUPERADMIN_EMAILS", "RAILWAY_ENVIRONMENT", "RAILWAY_PROJECT_ID"]) delete process.env[k]
  Object.assign(process.env, vars)
}
afterAll(() => setEnv({}))
const TENANTS: Record<string, any> = { t_qa: { id: "t_qa", handle: "qa-shop", settings: { test_business: true } }, t_real: { id: "t_real", handle: "midad-store", settings: {} } }
const tenantModule = { listTenants: async (f: any) => (Array.isArray(f.id) ? f.id : [f.id]).map((id: string) => TENANTS[id]).filter(Boolean), retrieveTenant: async (id: string) => { if (!TENANTS[id]) throw Object.assign(new Error("Tenant not found"), { type: "not_found" }); return TENANTS[id] }, listPlatformAdmins: async () => [], createPlatformAdmins: jest.fn() }

describe("QA-obtained email codes, merchant app", () => {
  function container(user = { id: "u1", email: "qa-owner@example.com" }) {
    const createAppSessions = jest.fn(async (r: any) => ({ id: "s1", ...r }))
    const createAuditLogs = jest.fn(async () => ({}))
    const updateUsers = jest.fn(async (u: any) => u)
    const access = { listAppIdentities: async () => [{ id: "idn_1", user_id: user.id }], updateAppIdentities: async () => ({}), listInvitations: async () => [], createAppSessions }
    const c = { resolve: (k: string) => {
      if (k === Modules.CACHE) throw new Error("no cache")
      return ({ [APP_ACCESS_MODULE]: access, [TENANT_MODULE]: tenantModule, [AGENT_GOVERNANCE_MODULE]: { createAuditLogs }, [Modules.USER]: { listUsers: async () => [user], updateUsers }, } as any)[k]
    } }
    return { c, createAppSessions, createAuditLogs, updateUsers }
  }
  it("issue a confined, tagged QA session and never run the super-admin bootstrap", async () => {
    setEnv({ NODE_ENV: "development", SEDRA_QA_AUTH_SECRET_SHA256: HASH, FOULAD_SUPERADMIN_EMAILS: "qa-owner@example.com", APP_JWT_SECRET: "a".repeat(64) })
    const { c, createAppSessions, createAuditLogs, updateUsers } = container()
    const s = await startEmailSignIn(c, "qa-owner@example.com", "en", QA, "app")
    expect(s.delivery).toBe("test")
    await (appEmailVerify as any)({ scope: c }, { email: "qa-owner@example.com", code: (s as any).test_code })
    expect(createAppSessions).toHaveBeenCalledWith(expect.objectContaining({ provider: "qa" }))
    expect(tenantModule.createPlatformAdmins).not.toHaveBeenCalled()
    expect((createAuditLogs.mock.calls as any[])[0][0]).toMatchObject({ capability: "auth.qa_session.create", channel: "app.qa" })
    expect(updateUsers).toHaveBeenCalledWith({ id: "u1", metadata: { sedra_qa_identity: true } })
  })
  it("a development-obtained code locally keeps the ordinary email session", async () => {
    setEnv({ NODE_ENV: "development", FOULAD_DEV_AUTH_SECRET: DEV, APP_JWT_SECRET: "a".repeat(64) })
    const { c, createAppSessions, updateUsers } = container()
    const s = await startEmailSignIn(c, "qa-owner@example.com", "en", DEV, "app")
    await (appEmailVerify as any)({ scope: c }, { email: "qa-owner@example.com", code: (s as any).test_code })
    expect(createAppSessions).toHaveBeenCalledWith(expect.objectContaining({ provider: "email" }))
    expect(updateUsers).not.toHaveBeenCalled() // an ordinary email session never sets the test-identity flag
  })
  it("a QA code is never returned for a real address", async () => {
    setEnv({ NODE_ENV: "production", SEDRA_QA_AUTH_SECRET_SHA256: HASH })
    const { c } = container()
    await expect(startEmailSignIn(c, "owner@realshop.com", "en", QA, "app")).rejects.toThrow(/not available/)
  })
})

describe("super-admin bootstrap", () => {
  it("refuses reserved test addresses on production for every provider, and every QA sign-in anywhere", () => {
    setEnv({ NODE_ENV: "production" })
    for (const provider of ["apple", "google", "email", "phone", "dev"]) {
      expect(superAdminBootstrapAllowed({ provider, subject: "s", email: "superadmin@foulad-os.test", emailVerified: true, privateRelay: false })).toBe(false)
    }
    expect(superAdminBootstrapAllowed({ provider: "apple", subject: "s", email: "owner@realshop.com", emailVerified: true, privateRelay: false })).toBe(true)
    setEnv({ NODE_ENV: "development" })
    expect(superAdminBootstrapAllowed({ provider: "email", subject: "s", email: "a@example.com", emailVerified: true, privateRelay: false, credential: "qa" })).toBe(false)
    expect(superAdminBootstrapAllowed({ provider: "dev", subject: "s", email: "superadmin@foulad-os.test", emailVerified: true, privateRelay: false, credential: "dev" })).toBe(true) // local CI admin
  })
})

describe("QA shoppers", () => {
  it("are flagged when they sign in with a QA-obtained code", async () => {
    setEnv({ NODE_ENV: "development", SEDRA_QA_AUTH_SECRET_SHA256: HASH })
    const updateCustomers = jest.fn()
    const c = { resolve: (k: string) => {
      if (k === Modules.CACHE) throw new Error("no cache")
      if (k === Modules.AUTH) return { listProviderIdentities: async () => [{ auth_identity_id: "ai_1" }], retrieveAuthIdentity: async () => ({ app_metadata: { customer_id: "cus_1" } }) }
      if (k === Modules.CUSTOMER) return { retrieveCustomer: async () => ({ id: "cus_1", metadata: {} }), updateCustomers }
      if (k === ContainerRegistrationKeys.CONFIG_MODULE) return { projectConfig: { http: { jwtSecret: "j".repeat(32), jwtExpiresIn: "1h" } } }
      return {}
    } }
    const s = await startEmailSignIn(c, "buyer@example.com", "en", QA, "cust")
    await verifyEmailCode(c, "buyer@example.com", (s as any).test_code)
    expect(updateCustomers).toHaveBeenCalledWith("cus_1", { metadata: { sedra_qa_identity: true } })
  })
  function cartContainer(cart: any, customer: any) {
    return { resolve: (k: string) => ({
      [ContainerRegistrationKeys.QUERY]: { graph: async () => ({ data: [cart] }) },
      [Modules.CUSTOMER]: { retrieveCustomer: async () => customer },
      [TENANT_MODULE]: tenantModule,
    } as any)[k] }
  }
  it("cannot check out at a non-test business, anywhere", async () => {
    setEnv({ NODE_ENV: "development" })
    const flagged = { id: "cus_1", email: "buyer@example.com", metadata: { sedra_qa_identity: true } }
    await expect(assertQaCheckoutAllowed(cartContainer({ id: "c1", customer_id: "cus_1", sales_channel_id: "sc_real" }, flagged), "c1")).rejects.toThrow(/test businesses/)
    await expect(assertQaCheckoutAllowed(cartContainer({ id: "c1", customer_id: "cus_1", sales_channel_id: "sc_qa" }, flagged), "c1")).resolves.toBeUndefined()
  })
  it("on production, any reserved test address is held to test businesses (guest carts too)", async () => {
    setEnv({ NODE_ENV: "production" })
    await expect(assertQaCheckoutAllowed(cartContainer({ id: "c2", email: "guest@example.com", sales_channel_id: "sc_real" }, null), "c2")).rejects.toThrow(/test businesses/)
    await expect(assertQaCheckoutAllowed(cartContainer({ id: "c3", email: "shopper@gmail.com", sales_channel_id: "sc_real" }, null), "c3")).resolves.toBeUndefined()
    setEnv({ NODE_ENV: "development" })
    await expect(assertQaCheckoutAllowed(cartContainer({ id: "c2", email: "guest@example.com", sales_channel_id: "sc_real" }, null), "c2")).resolves.toBeUndefined()
  })
})

describe("approvals requested by a QA session", () => {
  it("run confined when approved", async () => {
    ;(actorFromUser as jest.Mock).mockResolvedValue({ type: "user", id: "u1", scopes: "*", platformAdmin: true, memberships: { t_real: "owner", t_qa: "owner" }, vendorScopes: {} })
    const c = { resolve: () => tenantModule }
    const r = await rebuildRequester(c, { capability: "unknown.capability", requested_by_type: "user.qa", requested_by_id: "u1" }, {} as any)
    expect(r).toMatchObject({ platformAdmin: false, memberships: { t_qa: "owner" }, qaSession: true })
    const plain = await rebuildRequester(c, { capability: "unknown.capability", requested_by_type: "user", requested_by_id: "u1" }, {} as any)
    expect(plain.platformAdmin).toBe(true)
  })
})

describe("payment gateways on test businesses", () => {
  const c = { resolve: (k: string) => (k === TENANT_MODULE ? tenantModule : k === MERCHANT_PAYMENTS_MODULE ? { listMerchantPaymentAccounts: async () => [{ provider: "tap", mode: "live", status: "enabled" }, { provider: "tap", mode: "sandbox", status: "enabled" }] } : {}) }
  it("refuse live accounts explicitly", async () => {
    await expect(createAccount(c, "t_qa", "u1", { provider: "tap", mode: "live", config: {} })).rejects.toThrow(/sandbox payment accounts/)
  })
  it("never offer a live gateway at checkout", async () => {
    expect((await storefrontProviders(c, "t_qa")).every((p: any) => p.mode === "sandbox")).toBe(true)
  })
})
