const providers = jest.fn(() => ({ email: true, apple: false, google: false, phone: false }))
const proven = jest.fn(async (..._a: any[]) => true)
jest.mock("../customer-auth", () => ({ customerHasVerifiedContact: (...a: any[]) => proven(...a) }))
jest.mock("../customer-auth-status", () => ({ offeredSignInMethods: () => providers() }))
const tenantsOfCart = jest.fn()
jest.mock("../onboarding/commercial-gate", () => ({ tenantsOfCart: (...a: any[]) => tenantsOfCart(...a) }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { DEVICE_MODULE } from "../../../modules/device"
import { CHECKOUT_AUTH_COPY, checkoutPolicySummary, cartCheckoutNotice, cartSignInCheck, checkoutPolicy, checkoutPolicyOfCart, mayCompleteCart, resolveCheckoutPolicy, setGuestCheckout, signInRefusal, signInRefusalMessage, signInRequiredBody } from "../checkout-policy"

const LIVE = { email: true, apple: false, google: false, phone: false }
const NONE = { email: false, apple: false, google: false, phone: false }
// Legacy (opt-out) path: sign-in-first is the code default now (owner 2026-12-05), so these tests pin SEDRA_CUSTOMER_AUTH_V2=0.
const OFF = { SEDRA_CUSTOMER_AUTH_V2: "0" }
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

beforeEach(() => { proven.mockReset(); proven.mockResolvedValue(true) })

describe("checkout sign-in policy", () => {
  it("platform default is guest checkout allowed (no behaviour change)", () => {
    const p = checkoutPolicy({ settings: {} }, LIVE, OFF)
    expect(p).toMatchObject({ guest_checkout: true, sign_in_required: false, source: "platform_default", business_setting: null, platform_default: "guest_allowed" })
  })
  it("SEDRA_SIGN_IN_REQUIRED_DEFAULT=1 changes only businesses without a choice", () => {
    const env = { ...OFF, SEDRA_SIGN_IN_REQUIRED_DEFAULT: "1" }
    expect(checkoutPolicy({ settings: {} }, LIVE, env)).toMatchObject({ sign_in_required: true, source: "platform_default", platform_default: "sign_in_required" })
    expect(checkoutPolicy({ settings: { checkout: { guest_checkout: true } } }, LIVE, env)).toMatchObject({ guest_checkout: true, source: "business" })
    expect(checkoutPolicy({ settings: {} }, LIVE, { ...OFF, SEDRA_SIGN_IN_REQUIRED_DEFAULT: "true" }).sign_in_required).toBe(false)
  })
  it("a business can require sign-in; settings stored as a JSON string are read too", () => {
    expect(checkoutPolicy({ settings: JSON.stringify({ checkout: { guest_checkout: false } }) }, LIVE, OFF)).toMatchObject({ sign_in_required: true, business_setting: false })
  })
  it("a requirement is never dropped while no sign-in method is live: checkout is blocked instead (decision 2)", () => {
    const p: any = resolveCheckoutPolicy({ checkout: { guest_checkout: false } }, NONE, false)
    expect(p).toMatchObject({ guest_checkout: false, sign_in_required: true, sign_in_available: false, checkout_blocked_reason: "sign_in_unavailable" })
    expect(p.warning).toBe(CHECKOUT_AUTH_COPY.merchant_unavailable.en)
    expect(p.warning).toMatch(/new or unverified shoppers can't check out\. Signed-in customers with a verified email or phone still can/)
    expect(p.warning_user_message).toEqual(CHECKOUT_AUTH_COPY.merchant_unavailable)
    expect(p.warning_user_message.ar).toMatch(/لا يستطيع المتسوقون الجدد أو غير الموثّقين إتمام الشراء/)
    expect(p.not_enforced_reason).toBeUndefined()
  })
  it("phone counts as a method in the legacy (opted-out) path: phone alone makes sign-in available", async () => {
    const phoneOnly = { email: false, apple: false, google: false, phone: true }
    const p: any = resolveCheckoutPolicy({ checkout: { guest_checkout: false } }, phoneOnly, false)
    expect(p).toMatchObject({ sign_in_required: true, sign_in_available: true })
    expect(p.checkout_blocked_reason).toBeUndefined()
    // ...and phone still counts next to another method
    expect(resolveCheckoutPolicy({ checkout: { guest_checkout: false } }, { ...phoneOnly, google: true }, false).sign_in_available).toBe(true)
  })
  it("operational methods come from Core: in production, test-number-only phone does not count (decision 2)", () => {
    const real = jest.requireActual("../customer-auth-status")
    const prod = { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "production", FIREBASE_PROJECT_ID: "p", CUSTOMER_PHONE_SIGNIN: "1" }
    expect(real.customerAuthStatus(prod).phone.status).toBe("test_only")
    expect(real.offeredSignInMethods(prod).phone).toBe(false)
    // ADR 0018: the owner's switch alone is not enough; Core's keys and the platform admin's SMS activation are needed.
    expect(real.offeredSignInMethods({ ...prod, SEDRA_PHONE_PRODUCTION: "1" }, null).phone).toBe(false)
    const ready = { ...prod, SEDRA_PHONE_PRODUCTION: "1", FIREBASE_AUTH_SERVER_API_KEY: "k", SEDRA_PHONE_RECAPTCHA_SITE_KEY: "r", SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40), FIREBASE_WEB_API_KEY: "public-web-key" }
    const probe = jest.requireActual("../shopper-phone/key-probe")
    probe.setKeyLockdownForTests("locked", ready)
    try { expect(real.offeredSignInMethods(ready, { loaded_at: Date.now(), sms_enabled: true, daily_limit: 10, monthly_limit: 300, breaker_open_until: null }).phone).toBe(true) } finally { probe.setKeyLockdownForTests(null) }
  })
  it("default for a new business is guest checkout, also with no sign-in method live (decision 1)", () => {
    for (const m of [LIVE, NONE]) expect(checkoutPolicy({ settings: {} }, m, OFF)).toMatchObject({ guest_checkout: true, sign_in_required: false, source: "platform_default" })
    expect((checkoutPolicy({ settings: {} }, NONE, OFF) as any).checkout_blocked_reason).toBeUndefined()
  })
  it("existing explicit configurations keep their meaning (no migration, settings read as stored)", () => {
    expect(checkoutPolicy({ settings: { checkout: { guest_checkout: true } } }, LIVE, OFF)).toMatchObject({ guest_checkout: true, sign_in_required: false, source: "business", business_setting: true })
    expect(checkoutPolicy({ settings: { checkout: { guest_checkout: false } } }, LIVE, OFF)).toMatchObject({ guest_checkout: false, sign_in_required: true, source: "business", business_setting: false })
    const stored = { name_ar: "متجر", checkout: { guest_checkout: false, other: 1 } }
    const copy = JSON.parse(JSON.stringify(stored))
    checkoutPolicy({ settings: stored }, LIVE, OFF)
    expect(stored).toEqual(copy)
  })
})

describe("setGuestCheckout", () => {
  const fake = (settings: any) => {
    // Settings writes go through writeTenantSettingKeys (one statement, only the written keys): the fake applies the
    // patch the way Postgres' jsonb || does and records what was sent.
    const updates: any[] = []
    const tenants = { retrieveTenant: async () => ({ id: "t1", settings }), updateTenants: jest.fn() }
    const pg = { raw: async (_sql: string, [patch, remove, id]: any[]) => {
      const p = JSON.parse(patch)
      const next: any = { ...settings, ...p }
      for (const k of remove) delete next[k]
      updates.push({ id, keys: Object.keys(p), settings: next })
      return { rows: [{ settings: next }] }
    } }
    return { updates, tenants, c: { resolve: (k: string) => (k === "__pg_connection__" ? pg : tenants) } }
  }
  it("stores the choice and keeps other settings", async () => {
    const f = fake({ name_ar: "متجر", checkout: { other: 1 } })
    const p = await setGuestCheckout(f.c, "t1", false, LIVE)
    expect(f.updates[0].settings).toEqual({ name_ar: "متجر", checkout: { other: 1, guest_checkout: false } })
    expect(f.updates[0].keys).toEqual(["checkout"]) // never a stale copy of other keys (e.g. vat)
    expect(f.tenants.updateTenants).not.toHaveBeenCalled()
    expect(p.sign_in_required).toBe(true)
  })
  it("legacy path: phone alone is an eligible method, so requiring sign-in is accepted", async () => {
    const f = fake({})
    await expect(setGuestCheckout(f.c, "t1", false, { email: false, apple: false, google: false, phone: true })).resolves.toMatchObject({ sign_in_required: true })
    expect(f.updates).toHaveLength(1)
  })
  it("null returns to the platform default", async () => {
    const f = fake({ checkout: { guest_checkout: false } })
    await setGuestCheckout(f.c, "t1", null, LIVE)
    expect(f.updates[0].settings.checkout).toEqual({})
  })
  it("decision 4: requiring sign-in while no eligible method is operational is refused, nothing stored", async () => {
    const f = fake({ checkout: { guest_checkout: true } })
    await expect(setGuestCheckout(f.c, "t1", false, NONE)).rejects.toMatchObject({ code: "conflict", details: { reason: "no_eligible_sign_in_method" } })
    expect(f.updates).toEqual([])
    try { await setGuestCheckout(f.c, "t1", false, NONE) } catch (e: any) {
      const j = e.toJSON()
      expect(j.user_message.en).toMatch(/can't require customers to sign in yet/)
      expect(j.user_message.ar).toMatch(/لا يمكنك اشتراط تسجيل دخول العملاء/)
    }
  })
  it("owner 2026-12-04: guest_checkout=true is refused in every mode with guest_checkout_prohibited (en and ar), nothing is stored", async () => {
    for (const flag of [undefined, "qa", "1"]) {
      const prev = process.env.SEDRA_CUSTOMER_AUTH_V2
      if (flag) process.env.SEDRA_CUSTOMER_AUTH_V2 = flag; else delete process.env.SEDRA_CUSTOMER_AUTH_V2
      try {
        const f = fake({ checkout: { guest_checkout: false } })
        await expect(setGuestCheckout(f.c, "t1", true, LIVE)).rejects.toMatchObject({ code: "forbidden", details: { reason: "guest_checkout_prohibited" } })
        await expect(setGuestCheckout(f.c, "t1", true, NONE)).rejects.toMatchObject({ details: { reason: "guest_checkout_prohibited" } })
        expect(f.updates).toEqual([])
        const j = (await setGuestCheckout(f.c, "t1", true, LIVE).catch((e) => e)).toJSON()
        expect(j.user_message.en).toMatch(/Guest checkout is not allowed on Sedra/); expect(j.user_message.ar).toMatch(/الشراء كضيف غير مسموح/)
      } finally { if (prev === undefined) delete process.env.SEDRA_CUSTOMER_AUTH_V2; else process.env.SEDRA_CUSTOMER_AUTH_V2 = prev }
    }
  })
  it("false (sign-in required) and null (clear an old value) are still accepted, also with no method operational once v2 is on", async () => {
    const f = fake({ checkout: { guest_checkout: false } })
    process.env.SEDRA_CUSTOMER_AUTH_V2 = "1"
    try {
      expect((await setGuestCheckout(f.c, "t1", false, NONE)).guest_checkout).toBe(false)
      await setGuestCheckout(f.c, "t1", null, NONE)
      expect(f.updates).toHaveLength(2)
    } finally { process.env.SEDRA_CUSTOMER_AUTH_V2 = "0" }
  })
  it("owner 2026-12-04: v2 ignores a stored guest_checkout=true everywhere in the policy; flag off keeps it (rollback)", () => {
    const stored = { checkout: { guest_checkout: true } }
    const v2: any = resolveCheckoutPolicy(stored, LIVE, false, true)
    expect(v2).toMatchObject({ guest_checkout: false, sign_in_required: true, source: "platform", business_setting: null, policy: "sign_in_required", guest_checkout_prohibited: true, stored_guest_setting_ignored: true, customer_auth_v2: true })
    expect(resolveCheckoutPolicy({}, LIVE, false, true)).toMatchObject({ source: "platform", stored_guest_setting_ignored: false })
    expect(resolveCheckoutPolicy({ checkout: { guest_checkout: false } }, LIVE, false, true).source).toBe("platform")
    // The rollback path: unchanged, plus the additive fields.
    expect(resolveCheckoutPolicy(stored, LIVE, false, false)).toMatchObject({ guest_checkout: true, sign_in_required: false, source: "business", business_setting: true, policy: "guest_allowed_until_v2", guest_checkout_prohibited: true, stored_guest_setting_ignored: false })
    // With no method live v2 refuses (never opens to guests) whatever was stored.
    expect(resolveCheckoutPolicy(stored, NONE, false, true)).toMatchObject({ checkout_blocked_reason: "sign_in_unavailable", sign_in_required: true })
  })
  it("decision 4: platform admins see the persistent warning on the business detail", () => {
    expect(checkoutPolicySummary({ settings: { checkout: { guest_checkout: false } } }, NONE)).toEqual({ sign_in_required: true, sign_in_available: false, source: "business", checkout_blocked_reason: "sign_in_unavailable", warning: CHECKOUT_AUTH_COPY.merchant_unavailable.en, warning_user_message: CHECKOUT_AUTH_COPY.merchant_unavailable })
    expect(checkoutPolicySummary({ settings: {} }, NONE)).toMatchObject({ sign_in_required: false, checkout_blocked_reason: null, warning: null, warning_user_message: null })
  })
  it("decision 4: an existing stored requirement is kept as is and reported with a persistent warning (never rewritten)", () => {
    const stored = { checkout: { guest_checkout: false } }
    const p: any = checkoutPolicy({ settings: stored }, NONE, OFF)
    expect(stored).toEqual({ checkout: { guest_checkout: false } })
    expect(p).toMatchObject({ sign_in_required: true, sign_in_available: false, checkout_blocked_reason: "sign_in_unavailable", warning: CHECKOUT_AUTH_COPY.merchant_unavailable.en, warning_user_message: CHECKOUT_AUTH_COPY.merchant_unavailable })
  })
})

describe("mayCompleteCart", () => {
  const required = resolveCheckoutPolicy({ checkout: { guest_checkout: false } }, LIVE, false)
  const guest = resolveCheckoutPolicy({}, LIVE, false)
  const container = (cart: any) => ({ resolve: () => ({ graph: async () => ({ data: cart ? [cart] : [] }) }) })
  it("guests pass when guest checkout is allowed", async () => {
    expect((await mayCompleteCart(container(null), "c1", guest, null)).ok).toBe(true)
  })
  it("anonymous requests are refused when sign-in is required", async () => {
    expect(await mayCompleteCart(container({ id: "c1", customer_id: "cus_1", customer: { has_account: true } }), "c1", required, null)).toEqual({ ok: false, reason: "sign_in_required" })
  })
  it("no sign-in method live: refused with sign_in_unavailable, never let through as a guest", async () => {
    const blocked = resolveCheckoutPolicy({ checkout: { guest_checkout: false } }, NONE, false)
    expect(await mayCompleteCart(container({ id: "c1", customer_id: null }), "c1", blocked, null)).toEqual({ ok: false, reason: "sign_in_unavailable" })
    expect(await mayCompleteCart(container({ id: "c1", customer_id: "cus_2", customer: { has_account: true } }), "c1", blocked, "cus_1")).toEqual({ ok: false, reason: "sign_in_unavailable" })
  })
  it("owner decision: a signed-in owner whose email is not proven (password-only) is refused with contact_unverified", async () => {
    proven.mockResolvedValueOnce(false)
    const cart = { id: "c1", customer_id: "cus_1", customer: { has_account: true, email: "a@outlook.com" } }
    expect(await mayCompleteCart(container(cart), "c1", required, "cus_1")).toEqual({ ok: false, reason: "contact_unverified" })
    expect(proven).toHaveBeenLastCalledWith(expect.anything(), "cus_1")
  })
  it("only the signed-in owner of the cart, with an account, passes", async () => {
    expect((await mayCompleteCart(container({ id: "c1", customer_id: "cus_1", customer: { has_account: true } }), "c1", required, "cus_1")).ok).toBe(true)
    expect(await mayCompleteCart(container({ id: "c1", customer_id: "cus_2", customer: { has_account: true } }), "c1", required, "cus_1")).toEqual({ ok: false, reason: "cart_not_signed_in" })
    expect(await mayCompleteCart(container({ id: "c1", customer_id: "cus_1", customer: { has_account: false } }), "c1", required, "cus_1")).toEqual({ ok: false, reason: "cart_not_signed_in" })
  })
})

describe("cart-level rule (payment webhooks, payment sessions)", () => {
  const settings: Record<string, any> = { shop: {}, strict: { checkout: { guest_checkout: false } }, market: {} }
  const make = (cart: any, vends: any[] = []) => {
    const calls = { graph: 0 }
    const c = {
      resolve: (k: string) => {
        if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => ({ id, handle: id, name: id.toUpperCase(), settings: settings[id] }) }
        if (k === DEVICE_MODULE) return { listVendTransactions: async (f: any) => vends.filter((v) => v.cart_id === f.cart_id) }
        if (k === ContainerRegistrationKeys.QUERY) return { graph: async () => { calls.graph++; return { data: cart ? [cart] : [] } } }
        throw new Error(k)
      },
    }
    return { c, calls }
  }
  beforeEach(() => { tenantsOfCart.mockReset(); providers.mockReturnValue(LIVE) })

  it("no business, or every business allows guests: allowed without reading the cart (default unchanged)", async () => {
    tenantsOfCart.mockResolvedValue([])
    expect(await checkoutPolicyOfCart(make(null).c, "c1")).toBeNull()
    tenantsOfCart.mockResolvedValue(["shop"])
    const f = make({ id: "c1", customer_id: null })
    expect((await cartSignInCheck(f.c, "c1")).ok).toBe(true)
    expect(f.calls.graph).toBe(0)
  })
  it("a marketplace cart follows the strictest business in it (a vendor that requires sign-in)", async () => {
    tenantsOfCart.mockResolvedValue(["market", "shop", "strict"])
    expect((await checkoutPolicyOfCart(make(null).c, "c1"))?.sign_in_required).toBe(true)
  })
  it("owner decision: a registered account cart without a proven email is refused with contact_unverified (webhook path)", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    proven.mockResolvedValue(false)
    expect(await cartSignInCheck(make({ id: "c1", customer_id: "cus_1", customer: { has_account: true, email: "a@x.com" } }).c, "c1")).toMatchObject({ ok: false, reason: "contact_unverified" })
    // a vend transaction for this cart still exempts it (no shopper)
    expect((await cartSignInCheck(make({ id: "c1", customer_id: "cus_1", customer: { has_account: true } }, [{ id: "v1", cart_id: "c1" }]).c, "c1")).ok).toBe(true)
    proven.mockResolvedValue(true)
  })
  it("guest carts are refused; carts of a registered customer account pass", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    expect(await cartSignInCheck(make({ id: "c1", customer_id: "cus_g", customer: { has_account: false } }).c, "c1")).toMatchObject({ ok: false, reason: "sign_in_required" })
    expect(await cartSignInCheck(make({ id: "c1", customer_id: null }).c, "c1")).toMatchObject({ ok: false })
    expect((await cartSignInCheck(make({ id: "c1", customer_id: "cus_1", customer: { has_account: true } }).c, "c1")).ok).toBe(true)
  })
  it("device vending carts (created by Core for a machine) are exempt", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    expect((await cartSignInCheck(make({ id: "c1", customer_id: "cus_g", customer: { has_account: false } }, [{ id: "vend_1", cart_id: "c1" }]).c, "c1")).ok).toBe(true)
  })
  it("the vending exemption needs a server-stored vend transaction for THIS cart; cart metadata never claims it", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    const meta = { id: "c1", customer_id: null, metadata: { channel: "vending", foulad_device_id: "dev_1" } }
    expect(await cartSignInCheck(make(meta).c, "c1")).toMatchObject({ ok: false, reason: "sign_in_required" })
    expect(await cartSignInCheck(make(meta, [{ id: "vend_9", cart_id: "c_other" }]).c, "c1")).toMatchObject({ ok: false, reason: "sign_in_required" })
  })
  it("listings lookups fail closed: tenantsOfCart is called strict", async () => {
    tenantsOfCart.mockResolvedValue(["shop"])
    await checkoutPolicyOfCart(make(null).c, "c1")
    expect(tenantsOfCart).toHaveBeenCalledWith(expect.anything(), "c1", { strict: true })
    tenantsOfCart.mockRejectedValue(Object.assign(new Error("x"), { code: "unavailable" }))
    await expect(cartSignInCheck(make(null).c, "c1")).rejects.toMatchObject({ code: "unavailable" })
  })
  it("a failed listings read is retried once before failing closed", async () => {
    const { FouladError } = jest.requireActual("../errors")
    tenantsOfCart.mockRejectedValueOnce(new FouladError("unavailable", "x")).mockResolvedValueOnce(["strict"])
    expect((await checkoutPolicyOfCart(make(null).c, "c1"))?.sign_in_required).toBe(true)
    expect(tenantsOfCart).toHaveBeenCalledTimes(2)
    tenantsOfCart.mockReset()
    tenantsOfCart.mockRejectedValue(new FouladError("unavailable", "x"))
    await expect(checkoutPolicyOfCart(make(null).c, "c1")).rejects.toMatchObject({ code: "unavailable" })
    expect(tenantsOfCart).toHaveBeenCalledTimes(2)
    tenantsOfCart.mockReset()
    tenantsOfCart.mockRejectedValue(new Error("boom"))
    await expect(checkoutPolicyOfCart(make(null).c, "c1")).rejects.toThrow("boom")
    expect(tenantsOfCart).toHaveBeenCalledTimes(1)
  })
  it("no sign-in method live: a guest cart is refused with sign_in_unavailable (decision 2)", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    const c = make({ id: "c1", customer_id: null }).c
    expect(await cartSignInCheck(c, "c1")).toMatchObject({ ok: false, reason: "sign_in_required" })
    providers.mockReturnValue(NONE)
    expect(await cartSignInCheck(c, "c1")).toMatchObject({ ok: false, reason: "sign_in_unavailable" })
  })
  it("cart notice before checkout details: marketplace with one requiring vendor says marketplace_strictest", async () => {
    tenantsOfCart.mockResolvedValue(["market", "shop", "strict"])
    const n = await cartCheckoutNotice(make({ id: "c1", customer_id: null }).c, "c1", null)
    expect(n).toMatchObject({ sign_in_required: true, sign_in_available: true, reason: "marketplace_strictest", businesses: [{ handle: "strict", name: "STRICT" }], password_registration: true, may_checkout: false, refusal_reason: "sign_in_required", user_message: CHECKOUT_AUTH_COPY.shopper.sign_in_required(LIVE).user_message })
    expect(Object.keys(n.businesses[0]).sort()).toEqual(["handle", "name"])
  })
  it("cart notice: single business policy, guest default, unavailable", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    expect(await cartCheckoutNotice(make({ id: "c1", customer_id: "cus_1", customer: { has_account: true } }).c, "c1", "cus_1")).toMatchObject({ reason: "business_policy", may_checkout: true, refusal_reason: null })
    tenantsOfCart.mockResolvedValue(["shop", "market"])
    expect(await cartCheckoutNotice(make({ id: "c1" }).c, "c1", null)).toMatchObject({ sign_in_required: false, reason: null, businesses: [], may_checkout: true })
    tenantsOfCart.mockResolvedValue(["market", "strict"])
    providers.mockReturnValue(NONE)
    expect(await cartCheckoutNotice(make({ id: "c1", customer_id: null }).c, "c1", null)).toMatchObject({ sign_in_required: true, sign_in_available: false, reason: "sign_in_unavailable", may_checkout: false, refusal_reason: "sign_in_unavailable", password_registration: true, user_message: CHECKOUT_AUTH_COPY.shopper.sign_in_unavailable(NONE).user_message })
  })
  it("cart notice before checkout details: a signed-in password-only owner sees contact_unverified with how to verify", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    proven.mockResolvedValue(false)
    const n = await cartCheckoutNotice(make({ id: "c1", customer_id: "cus_1", customer: { has_account: true, email: "a@x.com" } }).c, "c1", "cus_1")
    expect(n).toMatchObject({ sign_in_required: true, verified_contact_required: true, may_checkout: false, refusal_reason: "contact_unverified", registration_note: null })
    expect(n.user_message?.en).toBe("Verify your email or phone number to place your order: sign in with an email code.")
    proven.mockResolvedValue(true)
  })
  it("contact_unverified wording follows the operational methods; with none there is no way to verify", () => {
    const all = { email: true, apple: true, google: true, phone: true }
    expect(signInRefusal("contact_unverified", all).body.error.user_message.en).toBe("Verify your email or phone number to place your order: sign in with an email code, Google, Apple or a phone code.")
    expect(signInRefusal("contact_unverified", { ...all, email: false, phone: false }).body.error.user_message.en).toBe("Verify your email or phone number to place your order: sign in with Google or Apple.")
    expect(signInRefusal("contact_unverified", { ...all, email: false, phone: false }).body.error.user_message.ar).toMatch(/Google أو Apple/)
    expect(signInRefusal("contact_unverified", { email: false, apple: false, google: false, phone: true }).body.error.user_message.ar).toMatch(/رمز يُرسل إلى هاتفك/)
    const none: any = signInRefusal("contact_unverified", { email: false, apple: false, google: false, phone: false })
    expect(none.body.error.user_message.en).toMatch(/verification isn't available right now\. Please contact the store/)
    expect(none).toMatchObject({ status: 403, body: { code: "sign_in_required", error: { code: "forbidden", details: { reason: "contact_unverified" } } } })
    expect(signInRefusalMessage("contact_unverified", all)).toMatch(/Reason: contact_unverified$/)
  })
  it("registration note: shown to a shopper who must sign in while password registration is open", async () => {
    tenantsOfCart.mockResolvedValue(["strict"])
    expect((await cartCheckoutNotice(make({ id: "c1", customer_id: null }).c, "c1", null)).registration_note).toEqual(CHECKOUT_AUTH_COPY.registration_note)
    providers.mockReturnValue(NONE)
    expect((await cartCheckoutNotice(make({ id: "c1", customer_id: null }).c, "c1", null)).registration_note).toBeNull()
  })
  it("refusals: 401 sign_in_required, 403 cart_not_signed_in, 403 sign_in_unavailable with an English and Arabic explanation", () => {
    expect(signInRefusal("sign_in_required", LIVE).status).toBe(401)
    expect(signInRefusal("cart_not_signed_in", LIVE).status).toBe(403)
    const u: any = signInRefusal("sign_in_unavailable", NONE, [{ handle: "strict", name: "Strict" }])
    expect(u.status).toBe(403)
    expect(u.body).toMatchObject({ code: "sign_in_required", error: { code: "forbidden", details: { reason: "sign_in_unavailable", businesses: [{ handle: "strict", name: "Strict" }] } } })
    expect(u.body.error.user_message.en).toBe("This store requires a verified account to order, and account verification isn't available right now. Please contact the store.")
    expect(u.body.error.user_message.ar).toMatch(/غير متاح حاليًا/)
    expect(u.body.error.details.password_registration).toBe(true)
    expect(signInRefusalMessage("sign_in_unavailable")).toMatch(/Reason: sign_in_unavailable$/)
    for (const r of ["sign_in_required", "cart_not_signed_in", "sign_in_unavailable", "contact_unverified"] as const) {
      const um = signInRefusal(r, LIVE).body.error.user_message
      expect(Object.keys(um).sort()).toEqual(["ar", "en"])
    }
  })
  it("401 body keeps the Medusa-style fields and the Sedra error envelope", () => {
    const b: any = signInRequiredBody("sign_in_required", LIVE)
    expect(b).toMatchObject({ ok: false, type: "unauthorized", code: "sign_in_required", error: { code: "unauthenticated", details: { reason: "sign_in_required", sign_in_methods: LIVE } } })
    expect(typeof b.error.message).toBe("string")
    expect(b.error.user_message.en).toMatch(/sign in/i)
  })
})
