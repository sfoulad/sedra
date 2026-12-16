/**
 * Customer authentication v2 (D15, ADR 0019): the release flag SEDRA_CUSTOMER_AUTH_V2 in both states. Flag off = the
 * ADR 0016 behaviour, unchanged (guest checkout is the platform default, email codes and passwords work). Flag on =
 * sign-in required by default (guest checkout only where the business explicitly sets guest_checkout=true, owner
 * 2026-12-03), mobile number / Apple / Google only, closed email and password routes.
 */
const providers = jest.fn()
const proven = jest.fn(async (..._a: any[]) => true)
jest.mock("../customer-auth", () => ({ customerHasVerifiedContact: (...a: any[]) => proven(...a) }))
jest.mock("../customer-auth-status", () => ({ offeredSignInMethods: () => providers() }))
const writeKeys = jest.fn()
jest.mock("../tenant-settings", () => ({ ...jest.requireActual("../tenant-settings"), writeTenantSettingKeys: (...a: any[]) => writeKeys(...a) }))
const tenantsOfCart = jest.fn()
jest.mock("../onboarding/commercial-gate", () => ({ tenantsOfCart: (...a: any[]) => tenantsOfCart(...a) }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { DEVICE_MODULE } from "../../../modules/device"
import { assertCustomerEmailSignInOpen, customerAuthV2, customerPasswordRoutesClosed } from "../customer-auth-v2"
import { cartCheckoutNotice, cartSignInCheck, checkoutPolicy, checkoutPolicyOfCart, liveSignInMethods, mayCompleteCart, resolveCheckoutPolicy, setGuestCheckout, signInRefusal } from "../checkout-policy"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const ON = { [FLAG]: "1" }
const OFF = { [FLAG]: "0" } // the explicit opt-out (development and tests only); sign-in-first is the default
const M = (o: Partial<Record<"email" | "apple" | "google" | "phone", boolean>>) => ({ email: false, apple: false, google: false, phone: false, ...o })
const SETTINGS: Record<string, any> = { shop: {}, guest_ok: { checkout: { guest_checkout: true } }, strict: { checkout: { guest_checkout: false } } }

const container = (cart: any, opts: { vends?: any[] } = {}) => ({
  resolve: (k: string) => {
    if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => ({ id, handle: id, name: id, settings: SETTINGS[id] }) }
    if (k === DEVICE_MODULE) return { listVendTransactions: async (f: any) => (opts.vends ?? []).filter((v) => v.cart_id === f.cart_id) }
    if (k === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: cart ? [cart] : [] }) }
    throw new Error(`unexpected ${k}`)
  },
})

const saved = process.env[FLAG]
beforeEach(() => { process.env[FLAG] = "0"; proven.mockReset(); proven.mockResolvedValue(true); tenantsOfCart.mockReset(); providers.mockReturnValue(M({ email: true, phone: true })) })
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })

describe("release flag", () => {
  it("is on by default (unset, empty or 1); only an explicit opt-out such as 0 turns it off", () => {
    expect(customerAuthV2({})).toBe(true)
    for (const v of ["", "1"]) expect(customerAuthV2({ [FLAG]: v })).toBe(true)
    for (const v of ["0", "true", "yes", " 1", "2"]) expect(customerAuthV2({ [FLAG]: v })).toBe(false)
    expect(customerAuthV2(ON)).toBe(true)
  })
})

describe("explicit opt-out (SEDRA_CUSTOMER_AUTH_V2=0): the legacy behaviour is unchanged", () => {
  it("guest checkout stays the platform default and a business choice wins", () => {
    expect(checkoutPolicy({ settings: {} }, M({ email: true }), OFF)).toMatchObject({ guest_checkout: true, sign_in_required: false, source: "platform_default", customer_auth_v2: false })
    expect(checkoutPolicy({ settings: SETTINGS.guest_ok }, M({ email: true }), OFF)).toMatchObject({ guest_checkout: true, source: "business" })
    expect(checkoutPolicy({ settings: SETTINGS.strict }, M({ email: true }), OFF)).toMatchObject({ sign_in_required: true, source: "business" })
  })
  it("email and phone both count as a method in the legacy path", () => {
    expect(resolveCheckoutPolicy(SETTINGS.strict, M({ email: true }), false).sign_in_available).toBe(true)
    expect(resolveCheckoutPolicy(SETTINGS.strict, M({ phone: true }), false).sign_in_available).toBe(true)
  })
  it("live methods are Core's offered methods; guests complete; the notice does not mention v2", async () => {
    expect(liveSignInMethods(OFF)).toEqual(M({ email: true, phone: true }))
    tenantsOfCart.mockResolvedValue(["shop"])
    expect(await cartSignInCheck(container({ id: "c1" }), "c1")).toMatchObject({ ok: true })
    expect(await cartCheckoutNotice(container({ id: "c1" }), "c1", null)).toMatchObject({ sign_in_required: false, may_checkout: true, password_registration: true, customer_auth_v2: false })
  })
  it("email and password routes stay open", async () => {
    expect(() => assertCustomerEmailSignInOpen(OFF)).not.toThrow()
    const next = jest.fn()
    customerPasswordRoutesClosed({} as any, {} as any, next)
    expect(next).toHaveBeenCalled()
  })
})

describe("flag ON: sign-in is ALWAYS required, guest checkout is prohibited (owner 2026-12-04)", () => {
  beforeEach(() => { process.env[FLAG] = "1" })
  it("every business requires sign-in whatever its stored setting; the source is the platform", () => {
    for (const st of [{}, SETTINGS.strict, SETTINGS.guest_ok]) {
      const p: any = checkoutPolicy({ settings: st }, M({ phone: true }), ON)
      expect(p).toMatchObject({ guest_checkout: false, sign_in_required: true, sign_in_available: true, platform_default: "sign_in_required", source: "platform", business_setting: null, policy: "sign_in_required", guest_checkout_prohibited: true, customer_auth_v2: true })
    }
  })
  it("a stored guest_checkout=true is ignored by the server and reported as ignored", () => {
    expect(checkoutPolicy({ settings: SETTINGS.guest_ok }, M({ phone: true }), ON)).toMatchObject({ guest_checkout: false, sign_in_required: true, source: "platform", stored_guest_setting_ignored: true })
    expect(checkoutPolicy({ settings: SETTINGS.strict }, M({ phone: true }), ON)).toMatchObject({ stored_guest_setting_ignored: false })
  })
  it("methods: phone, Apple and Google count; email never does", () => {
    for (const m of ["phone", "apple", "google"] as const) expect(checkoutPolicy({ settings: {} }, M({ [m]: true }), ON).sign_in_available).toBe(true)
    expect(checkoutPolicy({ settings: {} }, M({ email: true }), ON).sign_in_available).toBe(false)
    expect(liveSignInMethods(ON)).toEqual(M({ phone: true }))
  })
  it("fails closed with no method live: blocked, never opened to guests, warning names the real methods", () => {
    const p: any = checkoutPolicy({ settings: {} }, M({ email: true }), ON)
    expect(p).toMatchObject({ sign_in_required: true, sign_in_available: false, checkout_blocked_reason: "sign_in_unavailable" })
    expect(p.warning).toMatch(/mobile number, Apple or Google/)
    expect(p.warning_user_message.ar).toMatch(/رقم الهاتف المحمول/)
  })
  it("guest carts are refused at completion (401 without a customer) on a business with no setting or guest_checkout=false", async () => {
    for (const id of ["shop", "strict"]) {
      tenantsOfCart.mockResolvedValue([id])
      const pol: any = await checkoutPolicyOfCart(container({ id: "c1" }), "c1", M({ phone: true }))
      expect(await mayCompleteCart(container({ id: "c1" }), "c1", pol, null)).toEqual({ ok: false, reason: "sign_in_required" })
      expect(signInRefusal("sign_in_required", pol.sign_in_methods).status).toBe(401)
      expect(await cartSignInCheck(container({ id: "c1", customer_id: null }), "c1")).toMatchObject({ ok: false, reason: "sign_in_required" })
    }
  })
  it("v2 + stored guest_checkout=true: the guest cart is refused (401), by the route guard and by the webhook rule", async () => {
    tenantsOfCart.mockResolvedValue(["guest_ok"])
    const pol: any = await checkoutPolicyOfCart(container({ id: "c1" }), "c1", M({ phone: true }))
    expect(pol).toMatchObject({ guest_checkout: false, sign_in_required: true, customer_auth_v2: true })
    expect(pol.requiring.map((r: any) => r.id)).toEqual(["guest_ok"])
    expect(await mayCompleteCart(container({ id: "c1" }), "c1", pol, null)).toEqual({ ok: false, reason: "sign_in_required" })
    expect(await cartSignInCheck(container({ id: "c1", customer_id: null }), "c1")).toMatchObject({ ok: false, reason: "sign_in_required" })
  })
  it("v2 + stored guest_checkout=true but no method live: refused with sign_in_unavailable, never opened to guests", async () => {
    providers.mockReturnValue(M({ email: true }))
    tenantsOfCart.mockResolvedValue(["guest_ok"])
    expect(await cartSignInCheck(container({ id: "c1", customer_id: null }), "c1")).toMatchObject({ ok: false, reason: "sign_in_unavailable" })
  })
  it("v2 + marketplace cart: every business requires sign-in, a stored guest setting changes nothing", async () => {
    tenantsOfCart.mockResolvedValue(["guest_ok", "shop"])
    const pol: any = await checkoutPolicyOfCart(container({ id: "c1" }), "c1", M({ phone: true }))
    expect(pol).toMatchObject({ sign_in_required: true, guest_checkout: false })
    expect(pol.requiring.map((r: any) => r.id)).toEqual(["guest_ok", "shop"])
    expect(await mayCompleteCart(container({ id: "c1" }), "c1", pol, null)).toEqual({ ok: false, reason: "sign_in_required" })
    tenantsOfCart.mockResolvedValue(["guest_ok", "guest_ok"])
    expect(await cartSignInCheck(container({ id: "c1", customer_id: null }), "c1")).toMatchObject({ ok: false, reason: "sign_in_required" })
  })
  it("no method live: completion is refused with sign_in_unavailable (no guest fallback)", async () => {
    providers.mockReturnValue(M({ email: true }))
    tenantsOfCart.mockResolvedValue(["shop"])
    expect(await cartSignInCheck(container({ id: "c1", customer_id: null }), "c1")).toMatchObject({ ok: false, reason: "sign_in_unavailable" })
    const pol: any = await checkoutPolicyOfCart(container({ id: "c1" }), "c1")
    expect(await mayCompleteCart(container({ id: "c1" }), "c1", pol, "cus_1")).toMatchObject({ ok: false })
  })
  it("a signed-in owner with a verified contact completes; an unverified one does not", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    const cart = { id: "c1", customer_id: "cus_1", customer: { has_account: true } }
    const pol: any = await checkoutPolicyOfCart(container(cart), "c1")
    expect(await mayCompleteCart(container(cart), "c1", pol, "cus_1")).toEqual({ ok: true })
    proven.mockResolvedValueOnce(false)
    expect(await mayCompleteCart(container(cart), "c1", pol, "cus_1")).toEqual({ ok: false, reason: "contact_unverified" })
    expect(await mayCompleteCart(container(cart), "c1", pol, "cus_2")).toEqual({ ok: false, reason: "cart_not_signed_in" })
  })
  it("a cart that belongs to no business is held to the same rule", async () => {
    tenantsOfCart.mockResolvedValue([])
    const pol: any = await checkoutPolicyOfCart(container({ id: "c1" }), "c1")
    expect(pol).toMatchObject({ sign_in_required: true, tenant_ids: [], requiring: [] })
    expect(await cartSignInCheck(container({ id: "c1", customer_id: null }), "c1")).toMatchObject({ ok: false, reason: "sign_in_required" })
  })
  it("in-person device vending carts stay exempt (Core completes them for a device)", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    const cart = { id: "c1", customer_id: null }
    expect(await cartSignInCheck(container(cart), "c1")).toMatchObject({ ok: false })
    expect(await cartSignInCheck(container(cart, { vends: [{ id: "v1", cart_id: "c1" }] }), "c1")).toMatchObject({ ok: true })
  })
  it("the storefront notice carries the v2 facts: no password registration, no registration note", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    const n: any = await cartCheckoutNotice(container({ id: "c1", customer_id: null }), "c1", null)
    expect(n).toMatchObject({ sign_in_required: true, may_checkout: false, refusal_reason: "sign_in_required", password_registration: false, registration_note: null, customer_auth_v2: true })
    expect(n.sign_in_methods.email).toBe(false)
  })
  it("nobody can turn guest checkout on under v2: true is refused (guest_checkout_prohibited); false and null are accepted and change nothing the server honours", async () => {
    let settings: any = SETTINGS.strict
    const tenants = { retrieveTenant: async () => ({ id: "t1", settings }) }
    const c = { resolve: () => tenants }
    // The settings write needs a database; the policy logic is what is under test, so it is stubbed to the merged settings.
    writeKeys.mockReset()
    writeKeys.mockImplementation(async (_c: any, _id: any, keys: any) => (settings = { ...settings, ...keys }))
    await expect(setGuestCheckout(c, "t1", true, M({ phone: true }))).rejects.toMatchObject({ details: { reason: "guest_checkout_prohibited" } })
    expect(writeKeys).not.toHaveBeenCalled()
    expect(await setGuestCheckout(c, "t1", null, M({ phone: true }))).toMatchObject({ guest_checkout: false, sign_in_required: true, source: "platform" })
    expect(await setGuestCheckout(c, "t1", false, M({ phone: true }))).toMatchObject({ guest_checkout: false, sign_in_required: true, source: "platform" })
  })
  it("retired customer email and password routes are refused", async () => {
    expect(() => assertCustomerEmailSignInOpen()).toThrow(/not available for customers/)
    try { assertCustomerEmailSignInOpen() } catch (e: any) { expect(e).toMatchObject({ code: "forbidden", status: 403, details: { reason: "customer_sign_in_method_retired" } }); expect(e.toJSON().user_message.ar).toMatch(/Apple/) }
    const out: any = {}
    const res: any = { status: (s: number) => ((out.status = s), res), json: (b: any) => ((out.body = b), res) }
    const next = jest.fn()
    customerPasswordRoutesClosed({} as any, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(out).toMatchObject({ status: 403, body: { code: "customer_sign_in_method_retired", error: { details: { reason: "customer_sign_in_method_retired", method: "password" } } } })
  })
})
