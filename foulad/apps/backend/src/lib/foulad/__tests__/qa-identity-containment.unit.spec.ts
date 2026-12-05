/**
 * Guardian condition 3 (QA test numbers under SEDRA_CUSTOMER_AUTH_V2=1): containment is on the IDENTITY, not the request. A customer whose only
 * proof is a fictional test number (QA_CUSTOMER_FLAG, set by phoneSignIn / id-token / handoff-created accounts) can never sign in at (handoff),
 * be linked to, check out at, pay at or book at a real business, and can never reach a real customer's central account (claim). One test per
 * route family, in every V2 mode, including "1" (production).
 */
const hasCustomer = jest.fn(async () => false)
jest.mock("../scope", () => ({ TenantScope: { hasCustomer: (...a: any[]) => (hasCustomer as any)(...a), tenantOfSalesChannel: async () => "real" } }))
jest.mock("../customer-auth", () => ({
  ...jest.requireActual("../customer-auth"),
  assertCustomerTokenCurrent: async () => undefined,
  assertHandoffCurrent: () => undefined,
}))

import jwt from "jsonwebtoken"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { WEBSITE_MODULE } from "../../../modules/website"
import { BOOKING_MODULE } from "../../../modules/booking"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { startHandoff, exchangeHandoff } from "../customers"
import { claimEarlierAccount } from "../customer-claim"
import { assertQaBookingPaymentAllowed, assertQaCheckoutAllowed } from "../qa-customer"
import { QA_CUSTOMER_FLAG } from "../qa-auth"
import { POST as linkRoute } from "../../../api/store/foulad/customers/link/route"

jest.mock("../../../api/store/foulad/_tenant", () => ({ storeTenant: async (req: any) => ({ tenant: req.__tenant }) }))

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })
const setMode = (m: string | undefined) => { if (m === undefined) delete process.env[FLAG]; else process.env[FLAG] = m }

const TENANTS: Record<string, any> = {
  real: { id: "real", handle: "foulad-store", settings: {} },
  test: { id: "test", handle: "qa-shop", settings: { test_business: true } },
}
const CUSTOMERS: Record<string, any> = {
  cus_qa: { id: "cus_qa", email: "phone.x@customers.sedra.invalid", has_account: true, metadata: { [QA_CUSTOMER_FLAG]: true } },
  cus_real: { id: "cus_real", email: "r@example.com", has_account: true, metadata: {} },
}
const created: any[] = []
const authIdentity = (customerId: string) => ({ id: "ai_1", app_metadata: { customer_id: customerId }, provider_identities: [{ provider: "sedra_phone", user_metadata: {} }] })
const cacheStore = new Map<string, any>()

function container() {
  return {
    resolve: (k: any) => {
      if (k === Modules.CUSTOMER) return { retrieveCustomer: async (id: string) => CUSTOMERS[id], listCustomers: async (f: any) => (CUSTOMERS[f.id] ? [CUSTOMERS[f.id]] : []) }
      if (k === TENANT_MODULE) return { listTenants: async (f: any) => (f.id ? [TENANTS[f.id]].filter(Boolean) : Object.values(TENANTS).filter((t: any) => t.handle === f.handle)) }
      if (k === WEBSITE_MODULE) return { listDomains: async () => [] }
      if (k === BOOKING_MODULE) return { listBookings: async () => [{ customer_id: "cus_qa", guest: null, tenant_id: "real" }] }
      if (k === Modules.CACHE) return { set: async (key: string, v: any) => { cacheStore.set(key, v) }, get: async (key: string) => cacheStore.get(key), invalidate: async (key: string) => { cacheStore.delete(key) } }
      if (k === Modules.AUTH) return { retrieveAuthIdentity: async () => authIdentity(currentCustomer) }
      if (k === ContainerRegistrationKeys.CONFIG_MODULE) return { projectConfig: { http: { jwtSecret: "s".repeat(32), jwtExpiresIn: "1h" } } }
      if (k === ContainerRegistrationKeys.LINK) return { create: async (x: any) => { created.push(x) } }
      if (k === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: [{ id: "cart_1", email: null, customer_id: "cus_qa", sales_channel_id: "sc_1" }] }) }
      if (k === AGENT_GOVERNANCE_MODULE) return { createAuditLogs: async () => undefined }
      if (k === "logger") return { error: jest.fn(), warn: jest.fn(), info: jest.fn() }
      throw new Error(`no ${String(k)}`)
    },
  } as any
}
let currentCustomer = "cus_qa"
const verifier = "v".repeat(43)
const challenge = require("crypto").createHash("sha256").update(verifier).digest("base64url")

beforeEach(() => { created.length = 0; cacheStore.clear(); hasCustomer.mockReset(); hasCustomer.mockResolvedValue(false); currentCustomer = "cus_qa"; TENANTS.real.settings = {} })

describe.each([undefined, "1", "qa"])("identity containment of a test-number-only customer (switch %s)", (mode) => {
  beforeEach(() => setMode(mode))

  it("handoff (start): the session cannot be carried to a real business's host, and can to a test business's", async () => {
    const c = container()
    const claims = { actor_id: "cus_qa", auth_identity_id: "ai_1" }
    await expect(startHandoff(c, claims, "foulad-store.sedra.one", challenge)).rejects.toMatchObject({ details: { reason: "qa_identity_test_businesses_only" } })
    await expect(startHandoff(c, claims, "qa-shop.sedra.one", challenge)).resolves.toMatchObject({ code: expect.stringMatching(/^sdr_ho_/) })
  })

  it("handoff (exchange): no session and no business link at a real business, even for a code that was issued", async () => {
    const c = container()
    const claims = { actor_id: "cus_qa", auth_identity_id: "ai_1" }
    // A code issued while the customer was a test business visitor; the exchange is attempted at the real business.
    const { code } = await startHandoff(c, claims, "qa-shop.sedra.one", challenge)
    cacheStore.set(`sedra:handoff:${require("crypto").createHash("sha256").update(code).digest("base64url")}`, { customer_id: "cus_qa", auth_identity_id: "ai_1", host: "foulad-store.sedra.one", challenge, auth_time: null, sf_since: null })
    await expect(exchangeHandoff(c, "real", code, verifier, "foulad-store.sedra.one")).rejects.toMatchObject({ details: { reason: "qa_identity_test_businesses_only" } })
    expect(created).toEqual([])
  })

  it("handoff (exchange): at a test business the session is minted and the business link is created", async () => {
    const c = container()
    const claims = { actor_id: "cus_qa", auth_identity_id: "ai_1" }
    const { code } = await startHandoff(c, claims, "qa-shop.sedra.one", challenge)
    const out: any = await exchangeHandoff(c, "test", code, verifier, "qa-shop.sedra.one")
    expect(out).toMatchObject({ token_type: "Bearer", customer_id: "cus_qa" })
    expect(created).toHaveLength(1)
  })

  it("a real customer's handoff is unaffected", async () => {
    currentCustomer = "cus_real"
    const c = container()
    const { code } = await startHandoff(c, { actor_id: "cus_real", auth_identity_id: "ai_1" }, "foulad-store.sedra.one", challenge)
    await expect(exchangeHandoff(c, "real", code, verifier, "foulad-store.sedra.one")).resolves.toMatchObject({ customer_id: "cus_real" })
  })

  it("customers/link: a real business is never linked; a test business is", async () => {
    const req = (tenant: any) => ({ scope: container(), auth_context: { actor_id: "cus_qa" }, __tenant: tenant }) as any
    const res = () => { const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) }; return r }
    const refused = res()
    await linkRoute(req(TENANTS.real), refused)
    expect(created).toEqual([])
    expect(refused.status).toHaveBeenCalledWith(403)
    const ok = res()
    await linkRoute(req(TENANTS.test), ok)
    expect(created).toHaveLength(1)
    expect(ok.json).toHaveBeenCalledWith({ linked: true, tenant: "qa-shop" })
  })

  it("claim: a test-number-only session never reaches a real customer's central account (no merge by email or phone)", async () => {
    setMode("1")
    const c = container()
    const auth = `Bearer ${jwt.sign({ actor_id: "cus_qa", auth_time: Math.floor(Date.now() / 1000) }, "x")}`
    await expect(claimEarlierAccount(c, "cus_qa", auth, "ai_1", { kind: "password", email: "r@example.com", password: "correct horse battery" })).rejects.toMatchObject({ details: { reason: "qa_identity_test_businesses_only" } })
  })

  it("checkout and payment sessions: a cart or a booking deposit of the identity at a real business is refused, at a test business allowed", async () => {
    const c = container()
    await expect(assertQaCheckoutAllowed(c, "cart_1")).rejects.toMatchObject({ details: { reason: "qa_identity_test_businesses_only" } })
    await expect(assertQaBookingPaymentAllowed(c, "pay_1")).rejects.toMatchObject({ details: { reason: "qa_identity_test_businesses_only" } })
    const tc = container()
    const orig = tc.resolve
    tc.resolve = (k: any) => (k === BOOKING_MODULE ? { listBookings: async () => [{ customer_id: "cus_qa", guest: null, tenant_id: "test" }] } : orig(k))
    await expect(assertQaBookingPaymentAllowed(tc, "pay_1")).resolves.toBeUndefined()
  })
})
