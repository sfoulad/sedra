/**
 * Wiring of the checkout authentication policy into the store routes (ADR 0016): payment-session creation and
 * cart completion. Checks the registered middleware chain in api/middlewares.ts and the guards' HTTP answers.
 */
const providers = jest.fn()
const proven = jest.fn(async (..._a: any[]) => true)
jest.mock("../../lib/foulad/customer-auth", () => ({ ...jest.requireActual("../../lib/foulad/customer-auth"), customerHasVerifiedContact: (...a: any[]) => proven(...a) }))
jest.mock("../../lib/foulad/customer-auth-status", () => ({ ...jest.requireActual("../../lib/foulad/customer-auth-status"), offeredSignInMethods: () => providers() }))
const tenantsOfCart = jest.fn()
const cartOfPaymentCollection = jest.fn()
jest.mock("../../lib/foulad/onboarding/commercial-gate", () => ({
  ...jest.requireActual("../../lib/foulad/onboarding/commercial-gate"),
  tenantsOfCart: (...a: any[]) => tenantsOfCart(...a),
  cartOfPaymentCollection: (...a: any[]) => cartOfPaymentCollection(...a),
}))

jest.mock("@medusajs/framework/http", () => {
  const actual = jest.requireActual("@medusajs/framework/http")
  return { ...actual, authenticate: (...a: any[]) => Object.assign(actual.authenticate(...a), { __authenticate: a }) }
})

import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { DEVICE_MODULE } from "../../modules/device"
import config from "../middlewares"
import { checkoutSignInGuard, checkoutSignInSessionGuard } from "../../lib/foulad/checkout-sign-in-guards"
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

const LIVE = { email: true, apple: false, google: false, phone: false }
const NONE = { email: false, apple: false, google: false, phone: false }
const SETTINGS: Record<string, any> = { shop: {}, strict: { checkout: { guest_checkout: false } }, guest_ok: { checkout: { guest_checkout: true } } }

const scope = (cart: any) => ({
  resolve: (k: string) => {
    if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => ({ id, handle: id, name: id, settings: SETTINGS[id] }) }
    if (k === DEVICE_MODULE) return { listVendTransactions: async () => [] }
    if (k === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: cart ? [cart] : [] }) }
    throw new Error(`unexpected ${k}`)
  },
})
function run(guard: any, req: any) {
  const out: any = { status: 200, body: undefined, next: false }
  const res: any = { status: (s: number) => ((out.status = s), res), json: (b: any) => ((out.body = b), res), setHeader: () => res }
  return Promise.resolve(guard(req, res, () => (out.next = true))).then(() => out)
}

beforeEach(() => {
  tenantsOfCart.mockReset()
  cartOfPaymentCollection.mockReset()
  providers.mockReturnValue(LIVE)
})

beforeEach(() => { proven.mockReset(); proven.mockResolvedValue(true) })

describe("registered middleware chain", () => {
  const routes: any[] = (config as any).routes
  const chain = (matcher: string) => routes.filter((r) => r.matcher === matcher && (r.methods ?? []).includes("POST")).flatMap((r) => r.middlewares)
  const authIndex = (c: any[]) => c.findIndex((m) => m.__authenticate?.[0] === "customer" && m.__authenticate?.[2]?.allowUnauthenticated === true)
  it("payment-session creation authenticates the customer, then runs the session guard", () => {
    const c = chain("/store/payment-collections/:id/payment-sessions")
    expect(c).toContain(checkoutSignInSessionGuard)
    expect(authIndex(c)).toBeGreaterThanOrEqual(0)
    expect(authIndex(c)).toBeLessThan(c.indexOf(checkoutSignInSessionGuard))
  })
  it("cart completion authenticates the customer first, then runs the completion guard", () => {
    const c = chain("/store/carts/:id/complete")
    expect(c).toContain(checkoutSignInGuard)
    expect(authIndex(c)).toBeGreaterThanOrEqual(0)
    expect(authIndex(c)).toBeLessThan(c.indexOf(checkoutSignInGuard))
  })
  it("the delivery option guard runs after the sign-in guards (the sign-in prompt comes first) and on adding a method", () => {
    const at = (c: any[]) => c.findIndex((m) => m.name === "deliveryOptionGuard")
    const done = chain("/store/carts/:id/complete")
    const session = chain("/store/payment-collections/:id/payment-sessions")
    expect(at(done)).toBeGreaterThan(done.indexOf(checkoutSignInGuard))
    expect(at(session)).toBeGreaterThan(session.indexOf(checkoutSignInSessionGuard))
    expect(at(chain("/store/carts/:id/shipping-methods"))).toBeGreaterThanOrEqual(0)
  })
})

describe("payment-session guard", () => {
  it("default business: a guest session starts", async () => {
    cartOfPaymentCollection.mockResolvedValue("cart_1")
    tenantsOfCart.mockResolvedValue(["shop"])
    expect((await run(checkoutSignInSessionGuard, { scope: scope({ id: "cart_1" }), params: { id: "pay_col_1" } })).next).toBe(true)
  })
  it("explicit require: a guest session is refused with 401 sign_in_required", async () => {
    cartOfPaymentCollection.mockResolvedValue("cart_1")
    tenantsOfCart.mockResolvedValue(["strict"])
    const o = await run(checkoutSignInSessionGuard, { scope: scope({ id: "cart_1", customer_id: null }), params: { id: "pay_col_1" } })
    expect(o).toMatchObject({ next: false, status: 401, body: { code: "sign_in_required", error: { details: { reason: "sign_in_required" } } } })
  })
  it("require + no sign-in method live: refused with 403 sign_in_unavailable, so no money is taken", async () => {
    cartOfPaymentCollection.mockResolvedValue("cart_1")
    tenantsOfCart.mockResolvedValue(["shop", "strict"])
    providers.mockReturnValue(NONE)
    const o = await run(checkoutSignInSessionGuard, { scope: scope({ id: "cart_1", customer_id: null }), params: { id: "pay_col_1" } })
    expect(o).toMatchObject({ next: false, status: 403, body: { code: "sign_in_required", error: { details: { reason: "sign_in_unavailable", businesses: [{ handle: "strict", name: "strict" }] } } } })
  })
  const sreq = (cart: any, actor?: string) => ({ scope: scope(cart), params: { id: "pay_col_1" }, auth_context: actor ? { actor_type: "customer", actor_id: actor } : undefined })
  const owned = { id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }
  it("explicit require: only the signed-in owner of the account cart starts a session", async () => {
    cartOfPaymentCollection.mockResolvedValue("cart_1")
    tenantsOfCart.mockResolvedValue(["strict"])
    expect((await run(checkoutSignInSessionGuard, sreq(owned, "cus_1"))).next).toBe(true)
    expect(await run(checkoutSignInSessionGuard, sreq(owned))).toMatchObject({ next: false, status: 401, body: { error: { details: { reason: "sign_in_required" } } } })
    expect(await run(checkoutSignInSessionGuard, sreq(owned, "cus_2"))).toMatchObject({ next: false, status: 403, body: { error: { details: { reason: "cart_not_signed_in" } } } })
  })
  it("owner decision: the signed-in owner of a password-only account cannot start a session (403 contact_unverified)", async () => {
    cartOfPaymentCollection.mockResolvedValue("cart_1")
    tenantsOfCart.mockResolvedValue(["strict"])
    proven.mockResolvedValueOnce(false)
    expect(await run(checkoutSignInSessionGuard, sreq(owned, "cus_1"))).toMatchObject({ next: false, status: 403, body: { code: "sign_in_required", error: { details: { reason: "contact_unverified" } } } })
  })
  it("a failed marketplace lookup fails closed (503), never lets the session start", async () => {
    cartOfPaymentCollection.mockResolvedValue("cart_1")
    const { FouladError } = jest.requireActual("../../lib/foulad/errors")
    tenantsOfCart.mockRejectedValue(new FouladError("unavailable", "x"))
    const o = await run(checkoutSignInSessionGuard, { scope: scope(null), params: { id: "pay_col_1" } })
    expect(o.next).toBe(false)
    expect(o.status).toBe(503)
  })
})

describe("cart completion guard", () => {
  const req = (cart: any, actor?: string) => ({ scope: scope(cart), params: { id: "cart_1" }, auth_context: actor ? { actor_type: "customer", actor_id: actor } : undefined })
  it("default business: a guest completes", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    expect((await run(checkoutSignInGuard, req({ id: "cart_1" }))).next).toBe(true)
  })
  it("explicit require: an anonymous request gets 401 sign_in_required", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    expect(await run(checkoutSignInGuard, req({ id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }))).toMatchObject({ next: false, status: 401, body: { code: "sign_in_required" } })
  })
  it("signed in as another customer: 403 cart_not_signed_in", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    expect(await run(checkoutSignInGuard, req({ id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }, "cus_2"))).toMatchObject({ next: false, status: 403, body: { error: { details: { reason: "cart_not_signed_in" } } } })
  })
  it("owner decision: the signed-in owner of a password-only account cannot complete (403 contact_unverified)", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    proven.mockResolvedValueOnce(false)
    expect(await run(checkoutSignInGuard, req({ id: "cart_1", customer_id: "cus_1", customer: { has_account: true, email: "a@x.com" } }, "cus_1"))).toMatchObject({ next: false, status: 403, body: { error: { details: { reason: "contact_unverified" } } } })
  })
  it("the signed-in owner completes", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    expect((await run(checkoutSignInGuard, req({ id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }, "cus_1"))).next).toBe(true)
  })
  it("require + no sign-in method live: a guest gets 403 sign_in_unavailable", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    providers.mockReturnValue(NONE)
    expect(await run(checkoutSignInGuard, req({ id: "cart_1", customer_id: null }))).toMatchObject({ next: false, status: 403, body: { error: { details: { reason: "sign_in_unavailable" } } } })
  })
})

describe("GET /store/sedra/carts/:id/checkout-policy (read before checkout details)", () => {
  const { GET } = require("../store/foulad/carts/[id]/checkout-policy/route")
  const alias = require("../store/sedra/carts/[id]/checkout-policy/route")
  const get = (cart: any, actor?: string) => run(GET, { scope: scope(cart), params: { id: "cart_1" }, auth_context: actor ? { actor_type: "customer", actor_id: actor } : undefined, headers: {}, socket: {} })
  it("the /store/sedra path serves the same handler", () => {
    expect(alias.GET).toBe(GET)
  })
  it("marketplace cart with one vendor requiring sign-in: reason marketplace_strictest, explicit public fields only", async () => {
    tenantsOfCart.mockResolvedValue(["shop", "strict"])
    const o = await get({ id: "cart_1", customer_id: null })
    expect(o.body).toEqual({ checkout: { sign_in_required: true, sign_in_available: true, reason: "marketplace_strictest", businesses: [{ handle: "strict", name: "strict" }], sign_in_methods: LIVE, verified_contact_required: true, password_registration: true, customer_auth_v2: false, may_checkout: false, refusal_reason: "sign_in_required", user_message: { en: "Sign in to place your order", ar: "سجّل الدخول لإتمام طلبك" }, registration_note: { en: "You can create an account with a password, but you need to verify an email or phone number before you order.", ar: "يمكنك إنشاء حساب بكلمة مرور، لكن يلزم تأكيد بريد إلكتروني أو رقم هاتف قبل الطلب." } } })
  })
  it("default business: guest checkout, no notice", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    expect((await get({ id: "cart_1" })).body.checkout).toMatchObject({ sign_in_required: false, reason: null, may_checkout: true })
  })
  it("signed-in password-only owner: contact_unverified before any checkout details", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    proven.mockResolvedValueOnce(false)
    const o = await get({ id: "cart_1", customer_id: "cus_1", customer: { has_account: true, email: "a@x.com" } }, "cus_1")
    expect(o.body.checkout).toMatchObject({ may_checkout: false, refusal_reason: "contact_unverified", verified_contact_required: true, user_message: { en: expect.stringMatching(/^Verify your email/) } })
  })
  it("no sign-in method live: reason sign_in_unavailable", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    providers.mockReturnValue(NONE)
    expect((await get({ id: "cart_1", customer_id: null })).body.checkout).toMatchObject({ sign_in_required: true, sign_in_available: false, reason: "sign_in_unavailable", may_checkout: false, refusal_reason: "sign_in_unavailable" })
  })
})

describe("customer authentication v2 (D15, ADR 0019)", () => {
  const PHONE = { email: false, apple: false, google: false, phone: true }
  beforeEach(() => { process.env.SEDRA_CUSTOMER_AUTH_V2 = "1"; providers.mockReturnValue(PHONE) })
  afterEach(() => { process.env.SEDRA_CUSTOMER_AUTH_V2 = "0" })
  const req = (cart: any, actor?: string) => ({ scope: scope(cart), params: { id: "cart_1" }, auth_context: actor ? { actor_type: "customer", actor_id: actor } : undefined })
  it("completion: an anonymous request is refused with 401 on a business with no setting and on one that requires sign-in", async () => {
    for (const t of ["shop", "strict"]) {
      tenantsOfCart.mockResolvedValue([t])
      expect(await run(checkoutSignInGuard, req({ id: "cart_1" }))).toMatchObject({ next: false, status: 401, body: { code: "sign_in_required" } })
    }
  })
  it("completion and payment sessions: a stored guest_checkout=true is ignored, the anonymous request is refused with 401 (owner 2026-12-04)", async () => {
    tenantsOfCart.mockResolvedValue(["guest_ok"])
    expect(await run(checkoutSignInGuard, req({ id: "cart_1" }))).toMatchObject({ next: false, status: 401, body: { code: "sign_in_required" } })
    cartOfPaymentCollection.mockResolvedValue("cart_1")
    expect(await run(checkoutSignInSessionGuard, { scope: scope({ id: "cart_1", customer_id: null }), params: { id: "pay_col_1" } })).toMatchObject({ next: false, status: 401 })
  })
  it("completion: a marketplace cart with one guest-allowing business and one default business still needs sign-in", async () => {
    tenantsOfCart.mockResolvedValue(["guest_ok", "shop"])
    expect(await run(checkoutSignInGuard, req({ id: "cart_1" }))).toMatchObject({ next: false, status: 401, body: { code: "sign_in_required" } })
  })
  it("completion: the signed-in owner with a verified contact completes", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    expect((await run(checkoutSignInGuard, req({ id: "cart_1", customer_id: "cus_1", customer: { has_account: true } }, "cus_1"))).next).toBe(true)
  })
  it("completion: with no method live the refusal is 403 sign_in_unavailable, never a pass", async () => {
    providers.mockReturnValue(NONE)
    tenantsOfCart.mockResolvedValue(["shop"])
    expect(await run(checkoutSignInGuard, req({ id: "cart_1" }))).toMatchObject({ next: false, status: 403, body: { error: { details: { reason: "sign_in_unavailable" } } } })
  })
  it("payment sessions: a guest session is refused, so no payment is taken for a cart that completion would refuse", async () => {
    cartOfPaymentCollection.mockResolvedValue("cart_1")
    tenantsOfCart.mockResolvedValue(["shop"])
    expect(await run(checkoutSignInSessionGuard, { scope: scope({ id: "cart_1", customer_id: null }), params: { id: "pay_col_1" } })).toMatchObject({ next: false, status: 401, body: { code: "sign_in_required" } })
  })
})
