/**
 * Server-side enforcement of suspension and of the enforcement policy on native Medusa checkout routes (the publishable
 * key alone reaches them): commercialCartGuard, the registered guard of cart completion and payment-session creation,
 * runs the real commercialState. A suspended business (tenant.status other than "active") never completes a cart or
 * starts a payment session, whatever its verification says, and a policy change is seen by the very next call (no memo).
 */
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ONBOARDING_MODULE } from "../../modules/onboarding"
import { TENANT_MODULE } from "../../modules/tenant"
import { WEBSITE_MODULE } from "../../modules/website"
import { DEVICE_MODULE } from "../../modules/device"
import { MARKETPLACE_MODULE } from "../../modules/marketplace"
import { BOOKING_MODULE } from "../../modules/booking"
import config from "../middlewares"
import { commercialState } from "../../lib/foulad/onboarding/verification"

jest.mock("../../lib/foulad/scope", () => {
  const actual = jest.requireActual("../../lib/foulad/scope")
  return { ...actual, TenantScope: { ...actual.TenantScope, tenantOfSalesChannel: async () => "ten_1" } }
})
jest.mock("@medusajs/framework/http", () => {
  const actual = jest.requireActual("@medusajs/framework/http")
  return { ...actual, authenticate: (...a: any[]) => actual.authenticate(...a) }
})

let tenant: any
let settings: Array<{ key: string; value: { value: unknown } }>
let verification: any
let policyReads = 0
let tenantReads = 0
let cartExtra: any = {}
let cartOfCollection: string | null = "cart_1"
let booking: any = null
let orderLinks: any[] = []
let site: any = null
let vends: any[] = []
let websiteReadError = false
const LIVE = { id: "web_1", published_version: 1, unpublished_at: null }

const scope: any = {
  resolve: (k: string) => {
    if (k === ONBOARDING_MODULE) return { listOnboardingSettings: async () => { policyReads++; return settings }, listBusinessVerifications: async () => (verification ? [verification] : []) }
    if (k === TENANT_MODULE) return { retrieveTenant: async () => { tenantReads++; return tenant } }
    if (k === WEBSITE_MODULE) return { listWebsites: async () => { if (websiteReadError) throw new Error("db down"); return site ? [site] : [] } }
    if (k === DEVICE_MODULE) return { listVendTransactions: async () => vends }
    if (k === MARKETPLACE_MODULE) return { listMarketplaceListings: async () => [] }
    if (k === BOOKING_MODULE) return { listBookings: async () => (booking ? [booking] : []) }
    if (k === ContainerRegistrationKeys.QUERY) {
      return {
        graph: async ({ entity }: any) => {
          if (entity === "cart_payment_collection") return { data: cartOfCollection ? [{ cart_id: cartOfCollection }] : [] }
          if (entity === "order_cart") return { data: orderLinks }
          return { data: [{ id: "cart_1", sales_channel_id: "sc_1", items: [{ product_id: "prod_1" }], completed_at: null, metadata: {}, payment_collection: null, ...cartExtra }] }
        },
      }
    }
    throw new Error(`unexpected ${String(k)}`)
  },
}

const guardOf = (matcher: string) => {
  const routes: any[] = (config as any).routes
  const chain = routes.filter((r) => r.matcher === matcher && (r.methods ?? []).includes("POST")).flatMap((r) => r.middlewares)
  const g = chain.find((m: any) => m.name === "commercialCartGuard")
  if (!g) throw new Error(`commercialCartGuard is not registered on ${matcher}`)
  return g
}
function run(guard: any, req: any) {
  const out: any = { status: 200, body: undefined, next: false }
  const res: any = { status: (s: number) => ((out.status = s), res), json: (b: any) => ((out.body = b), res), setHeader: () => res }
  return Promise.resolve(guard(req, res, () => (out.next = true))).then(() => out)
}
const complete = () => run(guardOf("/store/carts/:id/complete"), { scope, params: { id: "cart_1" }, path: "/store/carts/cart_1/complete", body: {}, headers: {} })
const paymentSession = (provider = "pp_tap_tap") => run(guardOf("/store/payment-collections/:id/payment-sessions"), { scope, params: { id: "pc_1" }, path: "/store/payment-collections/pc_1/payment-sessions", body: { provider_id: provider }, headers: {} })

const beforeEachReset = () => {
  tenant = { id: "ten_1", handle: "shop", status: "active", settings: { onboarding: { self_service: true } } }
  settings = [{ key: "verification_enforcement", value: { value: "all" } }]
  verification = { id: "ver_1", tenant_id: "ten_1", status: "verified", grace_until: null }
  policyReads = 0
  tenantReads = 0
  cartExtra = {}
  cartOfCollection = "cart_1"
  booking = null
  orderLinks = []
  site = LIVE
  vends = []
  websiteReadError = false
}
beforeEach(beforeEachReset)

describe("suspension is enforced by Core on the native checkout routes", () => {
  it("an active verified business completes carts and starts payment sessions (control)", async () => {
    expect((await complete()).next).toBe(true)
    expect((await paymentSession()).next).toBe(true)
  })

  it("a suspended business with a verified row is refused on cart completion and on payment-session creation", async () => {
    tenant = { ...tenant, status: "suspended" }
    for (const run_ of [complete, () => paymentSession()]) {
      const r = await run_()
      expect(r.next).toBe(false)
      expect(r.status).toBe(403)
      expect(r.body).toMatchObject({ error: { details: { reason: "business_suspended", code: "business_not_commercially_active" } } })
    }
  })

  it("fails closed for any status that is not exactly active, including a missing one", async () => {
    for (const status of ["suspended", "closed", "", undefined, null]) {
      tenant = { ...tenant, status }
      expect((await complete()).next).toBe(false)
    }
  })

  it("suspension wins over the test-business, enforcement-off and legacy-transition exemptions", async () => {
    tenant = { ...tenant, status: "suspended" }
    for (const [s, pol] of [[{ test_business: true, onboarding: { self_service: true } }, "all"], [{}, "off"], [{}, "new_businesses"]] as const) {
      tenant = { ...tenant, settings: s }
      settings = [{ key: "verification_enforcement", value: { value: pol } }]
      expect((await commercialState(scope, tenant)).can_transact).toBe(false)
    }
  })

  it("the sandbox payment-session and test-checkout paths (outside the verification lock) refuse a suspended test business too", async () => {
    tenant = { ...tenant, settings: { test_business: true, qa_created: true } }
    expect((await paymentSession("pp_sandbox_tap")).next).toBe(true)
    tenant = { ...tenant, status: "suspended" }
    const r = await paymentSession("pp_sandbox_tap")
    expect(r.next).toBe(false)
    expect(r.body).toMatchObject({ error: { details: { reason: "business_suspended" } } })
  })

  it("a sandbox test checkout completes for an active test business and is refused once it is suspended", async () => {
    cartExtra = { metadata: { sedra_test_checkout: true }, payment_collection: { payment_sessions: [{ provider_id: "pp_sandbox_tap" }] } }
    tenant = { ...tenant, settings: { test_business: true, qa_created: true } }
    expect((await complete()).next).toBe(true)
    tenant = { ...tenant, status: "suspended" }
    const r = await complete()
    expect(r.next).toBe(false)
    expect(r.body).toMatchObject({ error: { details: { reason: "business_suspended" } } })
  })

  it("a booking deposit's payment session (a collection with no cart) is refused for a suspended business, for any provider", async () => {
    cartOfCollection = null
    booking = { id: "book_1", tenant_id: "ten_1" }
    expect((await paymentSession("pp_tap_tap")).next).toBe(true)
    tenant = { ...tenant, status: "suspended" }
    for (const provider of ["pp_tap_tap", "pp_offline_sedra"]) {
      const r = await paymentSession(provider)
      expect(r.next).toBe(false)
      expect(r.body).toMatchObject({ error: { details: { reason: "business_suspended", channel: "booking" } } })
    }
  })

  it("reinstating the business (status active) allows it again at once", async () => {
    tenant = { ...tenant, status: "suspended" }
    expect((await complete()).next).toBe(false)
    tenant = { ...tenant, status: "active" }
    expect((await complete()).next).toBe(true)
  })
})

describe("a cart already paid completes after suspension or a commercial lock (completion only)", () => {
  const paid = (status = "authorized", provider_id = "pp_tap_tap") => ({ payment_collection: { payment_sessions: [{ status, provider_id }] } })
  const suspend = () => { tenant = { ...tenant, status: "suspended" } }
  const lock = () => { verification = null }

  it("a cart whose payment is authorized or captured completes for a suspended business", async () => {
    suspend()
    for (const status of ["authorized", "captured"]) {
      cartExtra = paid(status)
      expect((await complete()).next).toBe(true)
    }
  })

  it("authorized on the offline or system-default provider is not money: refused after suspension and after a lock", async () => {
    for (const apply of [suspend, lock]) {
      apply()
      for (const provider of ["pp_offline_sedra", "pp_offline_sedra_cash", "pp_system_default", ""]) {
        cartExtra = paid("authorized", provider)
        const r = await complete()
        expect(r.next).toBe(false)
        expect(r.status).toBe(403)
        expect(r.body).toMatchObject({ error: { details: { code: "business_not_commercially_active" } } })
      }
      beforeEachReset()
    }
  })

  it("authorized on an online gateway (tap, credimax, sandbox) and captured on any provider still complete", async () => {
    for (const apply of [suspend, lock]) {
      apply()
      for (const provider of ["pp_tap_sedra", "pp_credimax_sedra", "pp_sedra_sandbox"]) {
        cartExtra = paid("authorized", provider)
        expect((await complete()).next).toBe(true)
      }
      for (const provider of ["pp_tap_sedra", "pp_offline_sedra"]) {
        cartExtra = paid("captured", provider)
        expect((await complete()).next).toBe(true)
      }
      beforeEachReset()
    }
  })

  it("a retry or redirect replay of a completed cart that has its order reaches Medusa (existing order) during suspension and lock", async () => {
    for (const apply of [suspend, lock]) {
      apply()
      cartExtra = { ...paid(), completed_at: new Date() }
      orderLinks = [{ order_id: "order_1" }]
      expect((await complete()).next).toBe(true)
      // Never a path to a new order: completed without an order link, or an open cart, stays refused.
      orderLinks = []
      expect((await complete()).next).toBe(false)
      orderLinks = [{ order_id: "order_1" }]
      cartExtra = paid("pending")
      expect((await complete()).next).toBe(false)
      beforeEachReset()
    }
  })

  it("the order-replay pass applies to completion only, not to payment sessions", async () => {
    suspend()
    cartExtra = { ...paid(), completed_at: new Date() }
    orderLinks = [{ order_id: "order_1" }]
    expect((await paymentSession()).next).toBe(false)
  })

  it("a cart whose payment is authorized or captured completes for a commercially locked (unverified) business", async () => {
    lock()
    for (const status of ["authorized", "captured"]) {
      cartExtra = paid(status)
      expect((await complete()).next).toBe(true)
    }
  })

  it("an unpaid cart (no collection, pending, requires_more, error) is still refused 403 when suspended and when locked", async () => {
    for (const apply of [suspend, lock]) {
      apply()
      for (const extra of [{}, paid("pending"), paid("requires_more"), paid("error")]) {
        cartExtra = extra
        const r = await complete()
        expect(r.next).toBe(false)
        expect(r.status).toBe(403)
        expect(r.body).toMatchObject({ error: { details: { code: "business_not_commercially_active" } } })
      }
      beforeEachReset()
    }
  })

  it("a completed cart without an order, or a cart without a business, is never exempt", async () => {
    suspend()
    cartExtra = { ...paid(), completed_at: new Date() }
    expect((await complete()).next).toBe(false)
    cartExtra = { ...paid(), sales_channel_id: null }
    expect((await complete()).next).toBe(false)
  })

  it("every non-completion entry point stays refused, even for a cart that is already paid", async () => {
    cartExtra = paid()
    suspend()
    expect((await paymentSession()).next).toBe(false)
    expect((await paymentSession("pp_sandbox_tap")).next).toBe(false)
    beforeEachReset()
    lock()
    cartExtra = paid()
    const r = await paymentSession()
    expect(r.next).toBe(false)
    expect(r.status).toBe(403)
  })

  it("the test-checkout path is consistent: a paid sandbox test cart completes after suspension, an unpaid one is refused", async () => {
    tenant = { ...tenant, status: "suspended", settings: { test_business: true, qa_created: true } }
    cartExtra = { metadata: { sedra_test_checkout: true }, payment_collection: { payment_sessions: [{ status: "pending", provider_id: "pp_sandbox_tap" }] } }
    expect((await complete()).next).toBe(false)
    cartExtra = { metadata: { sedra_test_checkout: true }, payment_collection: { payment_sessions: [{ status: "authorized", provider_id: "pp_sandbox_tap" }] } }
    expect((await complete()).next).toBe(true)
  })

  it("the completion hook (payment webhooks and server-side completions) applies the same exemption", async () => {
    const { assertCartMayComplete } = require("../../lib/foulad/address/checkout-guard")
    suspend()
    cartExtra = paid()
    await expect(assertCartMayComplete(scope, "cart_1")).resolves.toBeUndefined()
    cartExtra = paid("pending")
    await expect(assertCartMayComplete(scope, "cart_1")).rejects.toThrow(/not accepting orders/)
    cartExtra = paid("authorized", "pp_offline_sedra")
    await expect(assertCartMayComplete(scope, "cart_1")).rejects.toThrow(/not accepting orders/)
    beforeEachReset()
    lock()
    cartExtra = paid("captured")
    await expect(assertCartMayComplete(scope, "cart_1")).resolves.toBeUndefined()
    cartExtra = {}
    await expect(assertCartMayComplete(scope, "cart_1")).rejects.toThrow(/not accepting orders/)
  })
})

describe("the enforcement policy is read live (no process memo)", () => {
  it("two successive commercialState calls see a policy flip", async () => {
    verification = null
    settings = [{ key: "verification_enforcement", value: { value: "all" } }]
    expect(await commercialState(scope, tenant)).toMatchObject({ can_transact: false, reason: "business_not_verified" })
    settings = [{ key: "verification_enforcement", value: { value: "off" } }]
    expect(await commercialState(scope, tenant)).toMatchObject({ can_transact: true, reason: "enforcement_off" })
    settings = [{ key: "verification_enforcement", value: { value: "all" } }]
    expect(await commercialState(scope, tenant)).toMatchObject({ can_transact: false })
    expect(policyReads).toBe(3)
  })

  it("the checkout guard sees the flip on the next request", async () => {
    verification = null
    expect((await complete()).next).toBe(false)
    settings = [{ key: "verification_enforcement", value: { value: "off" } }]
    expect((await complete()).next).toBe(true)
  })
})

describe("N5: a storefront that was never published takes no public orders (fail closed, generic refusal)", () => {
  const NEVER = [null, { id: "web_1", published_version: 0, unpublished_at: null }, { id: "web_1", published_version: null, unpublished_at: null }, { id: "web_1" }]

  it("cart completion and payment-session creation are refused with the same generic locked-business error, and disclose no publication state", async () => {
    for (const s of NEVER) {
      site = s
      for (const run_ of [complete, () => paymentSession(), () => paymentSession("pp_offline_sedra")]) {
        const r = await run_()
        expect(r.next).toBe(false)
        expect(r.status).toBe(403)
        expect(r.body).toMatchObject({ error: { message: "This business is not accepting orders, payments or reservations yet.", details: { code: "business_not_commercially_active" } } })
        expect(JSON.stringify(r.body)).not.toMatch(/publish|never_published|website_unpublished|verif|billing|subscription/i)
      }
    }
  })

  it("is the same message and code as another locked state (unverified business)", async () => {
    site = NEVER[0]
    const never = await complete()
    site = LIVE
    verification = null
    const locked = await complete()
    expect(never.status).toBe(locked.status)
    expect(never.body.error.message).toBe(locked.body.error.message)
    expect(never.body.error.details.code).toBe(locked.body.error.details.code)
  })

  it("a published storefront is unaffected, and a once-published one that is unpublished keeps its own offline refusal", async () => {
    expect((await complete()).next).toBe(true)
    expect((await paymentSession()).next).toBe(true)
    site = { ...LIVE, unpublished_at: new Date() }
    const r = await complete()
    expect(r.body).toMatchObject({ error: { details: { reason: "website_unpublished", code: "store_unavailable" } } })
  })

  it("fails closed: an unreadable publication state refuses and never lets the order through", async () => {
    websiteReadError = true
    expect((await complete()).next).toBe(false)
    expect((await paymentSession()).next).toBe(false)
  })

  it("a verified, active but never-published business is still refused (publication is its own condition, not the lock)", async () => {
    site = NEVER[0]
    expect((await commercialState(scope, tenant)).can_transact).toBe(true)
    expect((await complete()).next).toBe(false)
  })

  it("test businesses (sandbox and QA checkout on an unpublished preview) are unchanged", async () => {
    site = NEVER[0]
    tenant = { ...tenant, settings: { test_business: true, qa_created: true } }
    expect((await complete()).next).toBe(true)
    expect((await paymentSession("pp_sandbox_tap")).next).toBe(true)
    cartExtra = { metadata: { sedra_test_checkout: true }, payment_collection: { payment_sessions: [{ provider_id: "pp_sandbox_tap" }] } }
    expect((await complete()).next).toBe(true)
    tenant = { ...tenant, handle: "qa-shop", settings: {} }
    expect((await complete()).next).toBe(true)
  })

  it("a suspended never-published business is refused as suspended (suspension still wins on the test-checkout path)", async () => {
    site = NEVER[0]
    tenant = { ...tenant, status: "suspended", settings: { test_business: true } }
    cartExtra = { metadata: { sedra_test_checkout: true }, payment_collection: { payment_sessions: [{ provider_id: "pp_sandbox_tap" }] } }
    expect((await complete()).body).toMatchObject({ error: { details: { reason: "business_suspended" } } })
  })

  it("device vending carts are not website orders and are unaffected", async () => {
    site = NEVER[0]
    vends = [{ id: "vend_1" }]
    expect((await complete()).next).toBe(true)
  })

  it("paid-cart exemption and completed-cart replay are unchanged (a shopper who paid before this rule still gets the order; nothing new can be paid)", async () => {
    site = NEVER[0]
    cartExtra = { payment_collection: { payment_sessions: [{ status: "authorized", provider_id: "pp_tap_tap" }] } }
    expect((await complete()).next).toBe(true)
    expect((await paymentSession()).next).toBe(false)
    cartExtra = { payment_collection: { payment_sessions: [{ status: "authorized", provider_id: "pp_offline_sedra" }] } }
    expect((await complete()).next).toBe(false)
    cartExtra = { completed_at: new Date() }
    orderLinks = [{ order_id: "order_1" }]
    expect((await complete()).next).toBe(true)
  })

  it("the completion hook (payment webhooks, server-side completion) refuses a never-published store with the generic text only", async () => {
    const { assertCartMayComplete } = require("../../lib/foulad/address/checkout-guard")
    site = NEVER[0]
    await expect(assertCartMayComplete(scope, "cart_1")).rejects.toThrow(/^This business is not accepting orders, payments or reservations yet\.$/)
    websiteReadError = true
    await expect(assertCartMayComplete(scope, "cart_1")).rejects.toThrow()
    websiteReadError = false
    site = LIVE
    await expect(assertCartMayComplete(scope, "cart_1")).resolves.toBeUndefined()
  })
})
