/**
 * D15 QA mode (SEDRA_CUSTOMER_AUTH_V2=qa): every D15 behaviour applies ONLY to businesses flagged settings.test_business = true and to carts
 * made up only of them; every real business behaves exactly as with the switch off. "1" keeps its meaning; unset, "0" and anything else is off.
 * The matrix below drives every D15 entry point once per business kind and mode, and compares real businesses against the off answer.
 */
jest.mock("../scope", () => ({ TenantScope: {} }))
const carts: Record<string, string[]> = { cart_real: ["real"], cart_test: ["test"], cart_tests: ["test", "test2"], cart_mixed: ["test", "real"], cart_none: [] }
jest.mock("../onboarding/commercial-gate", () => ({
  tenantsOfCart: async (_c: any, id: string) => carts[id] ?? [],
  cartOfPaymentCollection: async (_c: any, id: string) => (id === "pc_cart_real" ? "cart_real" : id === "pc_cart_test" ? "cart_test" : null),
}))
const identities = jest.fn(async (..._a: any[]) => [] as any[])
jest.mock("../customer-auth", () => ({ customerHasVerifiedContact: async () => false, identitiesOf: (...a: any[]) => identities(...a) }))
jest.mock("../customer-auth-status", () => ({
  offeredSignInMethods: () => ({ email: true, apple: false, google: false, phone: false }),
  customerAuthStatus: () => ({ phone: { available: true, production: false, status: "test_only", proves: "phone" }, email: { available: true, production: true, status: "production", proves: "email" } }),
}))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { DEVICE_MODULE } from "../../../modules/device"
import { BOOKING_MODULE } from "../../../modules/booking"
import { checkoutPolicy, checkoutPolicyOfCart, cartCheckoutNotice, liveSignInMethods, mayCompleteCart, cartSignInCheck, setGuestCheckout } from "../checkout-policy"
import { customerAuthV2, customerAuthV2ForCart, customerAuthV2ForTenant, customerAuthV2ForTenantId, customerAuthV2ForTenants, customerAuthV2Mode, customerAuthV2Platform, customerPasswordRoutesClosed, assertCustomerEmailSignInOpen, runInQaContext } from "../customer-auth-v2"
import { checkoutSignInGuard, checkoutSignInSessionGuard } from "../checkout-sign-in-guards"
import { assertStillConfirmed, checkoutRevalidationGuard, checkoutRevalidationSessionGuard } from "../checkout-confirmation"
import { assertBookingCustomer, attachGuestBookingForCustomer } from "../booking/payment-sign-in"
import { startPayment, confirmHold } from "../booking/engine"
import { customerSessionTtl, assertSessionRefreshable } from "../customer-session"
const { customerProviders } = jest.requireActual("../customer-auth") as typeof import("../customer-auth")
import { POST as confirmationRoute } from "../../../api/store/foulad/carts/[id]/checkout-confirmation/route"
import { Modules } from "@medusajs/framework/utils"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })
const setMode = (m: string | undefined) => { if (m === undefined) delete process.env[FLAG]; else process.env[FLAG] = m }
beforeEach(() => { process.env[FLAG] = "0"; identities.mockReset(); identities.mockResolvedValue([]) })

const TENANTS: Record<string, any> = {
  real: { id: "real", handle: "foulad-store", name: "Foulad", settings: {} },
  real_guest: { id: "real_guest", handle: "midad", name: "Midad", settings: { checkout: { guest_checkout: true } } },
  test: { id: "test", handle: "qa-shop", name: "QA Shop", settings: { test_business: true } },
  test2: { id: "test2", handle: "qa-market", name: "QA Market", settings: { test_business: true } },
  handle_only: { id: "handle_only", handle: "qa-fake", name: "qa handle only", settings: {} },
}
const TEST_PHONE = { provider: "sedra_phone", user_metadata: { phone_e164: "+16505550123", phone_verified_at: "2026-12-02T00:00:00Z", phone_test_number: true } }
const container = (cart: any = { id: "x", customer_id: "cus_1", customer: { has_account: true } }, bookings: any[] = []) => ({
  resolve: (k: string) => {
    if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => TENANTS[id], listTenants: async ({ id }: any) => [TENANTS[id]] }
    if (k === DEVICE_MODULE) return { listVendTransactions: async () => [] }
    if (k === BOOKING_MODULE) return { listBookings: async () => bookings }
    if (k === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: cart ? [cart] : [] }) }
    throw new Error(`unexpected ${String(k)}`)
  },
})
const res = () => { const r: any = { status: jest.fn(() => r), json: jest.fn(), once: jest.fn(), headersSent: false }; return r }

describe("the switch", () => {
  it.each([[undefined, "on"], ["", "on"], ["0", "off"], ["true", "off"], ["QA", "off"], [" qa", "off"], ["1", "on"], ["qa", "qa"]])("%p is %s", (v, m) => {
    setMode(v as any)
    expect(customerAuthV2Mode()).toBe(m)
  })
  it("scoping helpers: on = everything, qa = flagged test businesses only (never a qa- handle alone), off = nothing", async () => {
    for (const [mode, real, test, mixed] of [["1", true, true, true], ["qa", false, true, false], ["0", false, false, false]] as const) {
      setMode(mode)
      expect(customerAuthV2ForTenant(TENANTS.real)).toBe(real)
      expect(customerAuthV2ForTenant(TENANTS.handle_only)).toBe(real)
      expect(customerAuthV2ForTenant(TENANTS.test)).toBe(test)
      expect(customerAuthV2ForTenants([TENANTS.test, TENANTS.test2])).toBe(test)
      expect(customerAuthV2ForTenants([TENANTS.test, TENANTS.real])).toBe(mixed)
      expect(await customerAuthV2ForTenantId(container(), "real")).toBe(real)
      expect(await customerAuthV2ForTenantId(container(), "test")).toBe(test)
      expect(await customerAuthV2ForCart(container(), "cart_mixed")).toBe(mixed)
      expect(await customerAuthV2ForCart(container(), "cart_tests")).toBe(test)
    }
    setMode("qa")
    expect(customerAuthV2ForTenants([])).toBe(false)
    expect(await customerAuthV2ForCart(container(), "cart_none")).toBe(false)
    expect(await customerAuthV2ForTenantId(container(), null)).toBe(false)
  })
  it("identity-level checks follow the QA context in qa mode only; platform-wide ones only follow \"1\"", () => {
    setMode("qa")
    expect(customerAuthV2()).toBe(false)
    expect(runInQaContext(true, () => customerAuthV2())).toBe(true)
    expect(runInQaContext(false, () => customerAuthV2())).toBe(false)
    expect(runInQaContext(true, () => customerAuthV2Platform())).toBe(false)
    setMode("1"); expect(customerAuthV2()).toBe(true); expect(customerAuthV2Platform()).toBe(true)
    setMode("0"); expect(runInQaContext(true, () => customerAuthV2())).toBe(false)
    setMode(undefined); expect(customerAuthV2()).toBe(true) // sign-in-first is the code default
  })
})

describe("checkout policy", () => {
  const strip = (p: any) => JSON.parse(JSON.stringify(p))
  it("qa: a real business's policy is identical to the off policy (guest default, its own choice honoured); a test business gets D15", () => {
    const NONE = liveSignInMethods()
    setMode("0")
    const off = { real: strip(checkoutPolicy(TENANTS.real, NONE)), guest: strip(checkoutPolicy(TENANTS.real_guest, NONE)), handle: strip(checkoutPolicy(TENANTS.handle_only, NONE)) }
    setMode("qa")
    expect(strip(checkoutPolicy(TENANTS.real, NONE))).toEqual(off.real)
    expect(strip(checkoutPolicy(TENANTS.real_guest, NONE))).toEqual(off.guest)
    expect(strip(checkoutPolicy(TENANTS.handle_only, NONE))).toEqual(off.handle)
    expect(off.real).toMatchObject({ guest_checkout: true, customer_auth_v2: false })
    expect(checkoutPolicy(TENANTS.test, NONE)).toMatchObject({ guest_checkout: false, sign_in_required: true, customer_auth_v2: true, source: "platform", policy: "sign_in_required", sign_in_methods: { email: false, phone: true }, sign_in_available: true })
    setMode("1")
    expect(checkoutPolicy(TENANTS.real, NONE)).toMatchObject({ sign_in_required: true, customer_auth_v2: true })
  })
  it("cart policy: only carts made up of test businesses are D15; real, mixed and empty carts stay as off", async () => {
    const policy = async (cart: string) => { const p: any = await checkoutPolicyOfCart(container(), cart); return p && { required: p.sign_in_required, v2: p.customer_auth_v2 } }
    setMode("0")
    const off: any = {}
    for (const c of Object.keys(carts)) off[c] = await policy(c)
    setMode("qa")
    expect(await policy("cart_real")).toEqual(off.cart_real)
    expect(await policy("cart_mixed")).toEqual(off.cart_mixed)
    expect(await policy("cart_none")).toEqual(off.cart_none); expect(off.cart_none).toBeNull()
    expect(await policy("cart_test")).toEqual({ required: true, v2: true })
    expect(await policy("cart_tests")).toEqual({ required: true, v2: true })
    setMode("1")
    expect(await policy("cart_real")).toEqual({ required: true, v2: true })
    expect(await policy("cart_none")).toEqual({ required: true, v2: true })
  })
  it("notice, completion and contact checks: a test number satisfies a test cart only", async () => {
    identities.mockResolvedValue([TEST_PHONE])
    setMode("qa")
    const testNotice: any = await cartCheckoutNotice(container(), "cart_test", "cus_1")
    expect(testNotice).toMatchObject({ customer_auth_v2: true, sign_in_required: true, may_checkout: true, password_registration: false })
    const realNotice: any = await cartCheckoutNotice(container(), "cart_real", null)
    expect(realNotice).toMatchObject({ customer_auth_v2: false, sign_in_required: false, may_checkout: true })
    const mixedNotice: any = await cartCheckoutNotice(container(), "cart_mixed", "cus_1")
    expect(mixedNotice).toMatchObject({ customer_auth_v2: false, sign_in_required: false })
    // Completion (webhook path): a real cart is not blocked, a test cart needs the verified contact.
    expect(await cartSignInCheck(container(), "cart_real")).toMatchObject({ ok: true })
    expect(await cartSignInCheck(container({ id: "cart_test", customer_id: "cus_1", customer: { has_account: true } }), "cart_test")).toMatchObject({ ok: true })
    identities.mockResolvedValue([])
    expect(await cartSignInCheck(container({ id: "cart_test", customer_id: "cus_1", customer: { has_account: true } }), "cart_test")).toMatchObject({ ok: false, reason: "contact_unverified" })
    expect(await cartSignInCheck(container({ id: "cart_test", customer_id: null }), "cart_test")).toMatchObject({ ok: false })
    expect(await cartSignInCheck(container({ id: "cart_real", customer_id: null }), "cart_real")).toMatchObject({ ok: true })
    const p: any = await checkoutPolicyOfCart(container(), "cart_test")
    expect(await mayCompleteCart(container(), "cart_test", p, null)).toMatchObject({ ok: false, reason: "sign_in_required" })
  })
  it("a QA Apple/Google sign-in (own provider namespace) verifies the contact for test-business carts only: a real or mixed cart is refused", async () => {
    const QA_OAUTH = { provider: "sedra_qa_google", user_metadata: { email: "a@gmail.com", email_authoritative: false, qa_email_proven: true, qa: true } }
    const check = (id: string) => cartSignInCheck(container({ id, customer_id: "cus_1", customer: { has_account: true } }), id)
    identities.mockResolvedValue([QA_OAUTH])
    setMode("qa")
    expect(await check("cart_test")).toMatchObject({ ok: true })
    expect(await check("cart_tests")).toMatchObject({ ok: true })
    // Platform on ("1"): real and mixed carts require sign-in, and a QA identity does not satisfy them.
    setMode("1")
    expect(await check("cart_real")).toMatchObject({ ok: false, reason: "contact_unverified" })
    expect(await check("cart_mixed")).toMatchObject({ ok: false, reason: "contact_unverified" })
    // An unproven provider email (qa_email_proven false) verifies nothing, even on a test cart.
    identities.mockResolvedValue([{ ...QA_OAUTH, user_metadata: { ...QA_OAUTH.user_metadata, qa_email_proven: false } }])
    setMode("qa")
    expect(await check("cart_test")).toMatchObject({ ok: false, reason: "contact_unverified" })
  })
  it("setGuestCheckout under qa: a test business can turn guests on (the merchant's choice wins, as under 1); a real business keeps its own switch", async () => {
    setMode("qa")
    // The settings write itself needs a database this unit test has none of: the old v2 refusal (guest_checkout_not_available) is gone,
    // so the call proceeds to the write for both a test and a real business.
    for (const id of ["test", "real"]) await expect(setGuestCheckout(container(), id, true)).rejects.not.toMatchObject({ details: expect.objectContaining({ reason: "guest_checkout_not_available" }) })
  })
})

describe("store guards", () => {
  const guard = async (fn: any, params: any, who: string | null, cart: any) => {
    const r = res(), next = jest.fn()
    await fn({ params, auth_context: who ? { actor_type: "customer", actor_id: who } : undefined, scope: container(cart) }, r, next)
    return { r, next }
  }
  it("POST /carts/:id/complete and payment sessions: a guest passes on a real cart and is refused on a test cart (qa)", async () => {
    setMode("qa")
    for (const [fn, params] of [[checkoutSignInGuard, { id: "cart_real" }], [checkoutSignInSessionGuard, { id: "pc_cart_real" }]] as const) {
      const real = await guard(fn, params, null, null); expect(real.next).toHaveBeenCalled(); expect(real.r.status).not.toHaveBeenCalled()
    }
    for (const [fn, params] of [[checkoutSignInGuard, { id: "cart_test" }], [checkoutSignInSessionGuard, { id: "pc_cart_test" }]] as const) {
      const t = await guard(fn, params, null, null); expect(t.next).not.toHaveBeenCalled(); expect(t.r.status).toHaveBeenCalledWith(401)
    }
    const mixed = await guard(checkoutSignInGuard, { id: "cart_mixed" }, null, null); expect(mixed.next).toHaveBeenCalled()
  })
  it("final-confirmation guards: untouched for real and mixed carts, engaged for test carts (qa)", async () => {
    setMode("qa")
    for (const cart of ["cart_real", "cart_mixed", "cart_none"]) {
      await expect(assertStillConfirmed(container(), cart)).resolves.toBeUndefined()
      const g = await guard(checkoutRevalidationGuard, { id: cart }, null, null); expect(g.next).toHaveBeenCalledTimes(1)
    }
    const s = await guard(checkoutRevalidationSessionGuard, { id: "pc_cart_real" }, null, null); expect(s.next).toHaveBeenCalledTimes(1)
    // A test cart goes on to revalidate (this container has no cart data, so it fails there: the proof it engaged).
    await expect(assertStillConfirmed(container(), "cart_test")).rejects.toBeDefined()
    const t = await guard(checkoutRevalidationSessionGuard, { id: "pc_cart_test" }, "cus_1", null)
    expect(t.next).not.toHaveBeenCalled()
  })
  it("POST /carts/:id/checkout-confirmation: not available for a real cart under qa, available (policy-checked) for a test cart", async () => {
    setMode("qa")
    const call = async (id: string) => { const r = res(); await confirmationRoute({ params: { id }, scope: container(), headers: {}, ip: "1.1.1.1" } as any, r); return r }
    const real = await call("cart_real")
    expect(real.status).toHaveBeenCalledWith(403)
    expect(JSON.stringify(real.json.mock.calls[0][0])).toContain("checkout_confirmation_not_available")
    const test = await call("cart_test")
    expect(test.status).toHaveBeenCalledWith(401)
  })
})

describe("bookings and booking deposits", () => {
  const booking = (tenant: string, over: any = {}) => ({ id: "bkg_1", tenant_id: tenant, status: "hold", payment_mode: "deposit", customer_id: null, guest: { name: "Sam" }, payment_collection_id: "pc_book", deposit_amount: "5", currency_code: "bhd", ...over })
  it("qa: guests still pay a real business's deposit exactly as before; a test business's deposit needs sign-in", async () => {
    setMode("qa")
    await expect(assertBookingCustomer(container(), booking("real"), null)).resolves.toBeUndefined()
    await expect(assertBookingCustomer(container(), booking("test"), null)).rejects.toMatchObject({ code: "unauthenticated" })
    await expect(assertBookingCustomer(container(), booking("test", { customer_id: "cus_1" }), "cus_2")).rejects.toMatchObject({ code: "not_found" })
    await expect(assertBookingCustomer(container(), booking("test", { customer_id: "cus_1" }), "cus_1")).resolves.toBeUndefined()
    await expect(assertBookingCustomer(container(), booking("test", { payment_mode: "none" }), null)).rejects.toMatchObject({ code: "unauthenticated" }) // owner 2026-12-04: free bookings too
    // A real business's guest hold is not attached to anybody.
    expect((await attachGuestBookingForCustomer(container(), booking("real"), "cus_1", "tok")).customer_id).toBeNull()
  })
  it("qa: the engine's last stop refuses a guest only on a test business", async () => {
    setMode("qa")
    const createPaymentSession = jest.fn().mockResolvedValue({ id: "ps", provider_id: "pp", status: "pending", data: {} })
    const mk = (t: string) => ({ tenantId: t, container: { ...container(), resolve: (k: string) => k === Modules.PAYMENT ? { createPaymentSession } : container().resolve(k) } })
    await expect(startPayment(mk("test") as any, booking("test"), "pp_sandbox", ["pp_sandbox"])).rejects.toMatchObject({ details: { reason: "sign_in_required" } })
    expect(createPaymentSession).not.toHaveBeenCalled()
    await expect(startPayment(mk("real") as any, booking("real"), "pp_x", ["pp_x"])).resolves.toMatchObject({ payment_collection_id: "pc_book" })
    const pay = jest.fn(), auth = jest.fn()
    const conf = (t: string) => ({ tenantId: t, container: { resolve: (k: string) => k === BOOKING_MODULE ? { listBookings: async () => [booking(t, { hold_expires_at: null, policy_snapshot: {} })] } : k === Modules.PAYMENT ? { listPaymentCollections: async () => [{ payment_sessions: [{ id: "ps" }] }], authorizePaymentSession: auth, capturePayment: pay } : container().resolve(k) } })
    await expect(confirmHold(conf("test") as any, "bkg_1", "guest", { acceptPolicy: true })).rejects.toMatchObject({ details: { reason: "sign_in_required" } })
    expect(auth).not.toHaveBeenCalled()
    await expect(confirmHold(conf("real") as any, "bkg_1", "guest", { acceptPolicy: true })).rejects.not.toMatchObject({ details: { reason: "sign_in_required" } })
  })
  it("qa: payment sessions on a cartless collection: a real business's booking passes untouched, a test business's needs its signed-in customer", async () => {
    setMode("qa")
    const run = async (tenant: string | null, who: string | null) => {
      const r = res(), next = jest.fn()
      const bookings = tenant ? [booking(tenant, { customer_id: "cus_1" })] : []
      await checkoutSignInSessionGuard({ params: { id: "pc_book" }, auth_context: who ? { actor_type: "customer", actor_id: who } : undefined, scope: container(null, bookings) } as any, r, next)
      return { r, next }
    }
    expect((await run("real", null)).next).toHaveBeenCalled()
    expect((await run(null, null)).next).toHaveBeenCalled()
    const g = await run("test", null); expect(g.next).not.toHaveBeenCalled(); expect(g.r.status).toHaveBeenCalledWith(401)
    const other = await run("test", "cus_2"); expect(other.r.status).toHaveBeenCalledWith(404)
    expect((await run("test", "cus_1")).next).toHaveBeenCalled()
    setMode("1"); expect((await run(null, "cus_1")).r.status).toHaveBeenCalledWith(404)
  })
})

describe("identity-level behaviour follows the QA context, never a real business", () => {
  const env = (v: string) => ({ [FLAG]: v })
  it("customer email and password routes: closed only inside a QA context (qa); always closed with \"1\"", () => {
    setMode("qa")
    const out = (qa: boolean) => { const r = res(), next = jest.fn(); runInQaContext(qa, () => customerPasswordRoutesClosed({} as any, r, next)); return { r, next } }
    expect(out(false).next).toHaveBeenCalled()
    expect(out(true).next).not.toHaveBeenCalled(); expect(out(true).r.status).toHaveBeenCalledWith(403)
    expect(() => assertCustomerEmailSignInOpen()).not.toThrow()
    expect(() => runInQaContext(true, () => assertCustomerEmailSignInOpen())).toThrow()
    setMode("1"); expect(() => assertCustomerEmailSignInOpen()).toThrow()
  })
  it("sessions: 30/90 days only in a QA context; Medusa's lifetime otherwise (and when off)", () => {
    const now = 1_800_000_000
    expect(customerSessionTtl(now, now, env("qa"))).toBeNull()
    expect(runInQaContext(true, () => customerSessionTtl(now, now, env("qa")))).toBe(30 * 86_400)
    expect(customerSessionTtl(now, now, env("1"))).toBe(30 * 86_400)
    expect(customerSessionTtl(now, now, env("0"))).toBeNull()
    expect(customerSessionTtl(now, now, {})).toBe(30 * 86_400) // unset is on
    expect(() => assertSessionRefreshable(now - 91 * 86_400, now, env("qa"))).not.toThrow()
    expect(() => runInQaContext(true, () => assertSessionRefreshable(now - 91 * 86_400, now, env("qa")))).toThrow()
  })
  it("sign-in methods: outside a QA context qa mode answers exactly as off; inside, email is off and the test-number phone shows", () => {
    const base = { NODE_ENV: "production", [FLAG]: "0" } as any
    const off = customerProviders(base)
    expect(customerProviders({ ...base, [FLAG]: "qa" })).toEqual(off)
    const q: any = runInQaContext(true, () => customerProviders({ ...base, [FLAG]: "qa" }))
    expect(q).toMatchObject({ customer_auth_v2: true, email: false, phone: true, qa_test_numbers_only: true })
    expect((off as any).customer_auth_v2).toBe(false)
    expect((customerProviders({ ...base, [FLAG]: "1" }) as any).phone).toBe(false)
  })
})
