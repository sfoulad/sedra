/**
 * D15 slice 7 (ADR 0019): QA on Firebase test numbers, no SMS cost. Only a business flagged `settings.test_business === true`
 * may count a `test_only` phone method as live and accept a test number as a verified contact; a real business never does
 * (a `qa-` handle alone is not enough). Flag off: unchanged.
 */
const status = jest.fn()
const providers = jest.fn()
const proven = jest.fn(async (..._a: any[]) => false)
const idents = jest.fn(async (..._a: any[]) => [] as any[])
jest.mock("../customer-auth", () => ({ customerHasVerifiedContact: (...a: any[]) => proven(...a), identitiesOf: (...a: any[]) => idents(...a) }))
jest.mock("../customer-auth-status", () => ({ offeredSignInMethods: () => providers(), customerAuthStatus: () => status() }))
const tenantsOfCart = jest.fn()
jest.mock("../onboarding/commercial-gate", () => ({ tenantsOfCart: (...a: any[]) => tenantsOfCart(...a) }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { DEVICE_MODULE } from "../../../modules/device"
import { cartSignInCheck, checkoutPolicy, checkoutPolicyOfCart, mayCompleteCart } from "../checkout-policy"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })
const NONE = { email: false, apple: false, google: false, phone: false }
const TENANTS: Record<string, any> = {
  qa_flagged: { id: "qa_flagged", handle: "acme-test", settings: { test_business: true } },
  qa_handle_only: { id: "qa_handle_only", handle: "qa-shop", settings: {} },
  real: { id: "real", handle: "foulad-store", settings: {} },
}
const TEST_PHONE = { provider: "sedra_phone", entity_id: "+12025550123", user_metadata: { phone_e164: "+12025550123", phone_verified_at: "2026-12-02T00:00:00Z", phone_test_number: true, phone_production: false } }
const REAL_PHONE = { provider: "sedra_phone", entity_id: "+97336000001", user_metadata: { phone_e164: "+97336000001", phone_verified_at: "2026-12-02T00:00:00Z", phone_production: true } }
const container = (cart: any) => ({
  resolve: (k: string) => {
    if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => TENANTS[id] }
    if (k === DEVICE_MODULE) return { listVendTransactions: async () => [] }
    if (k === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: cart ? [cart] : [] }) }
    throw new Error(`unexpected ${k}`)
  },
})
const CART = { id: "c1", customer_id: "cus_1", customer: { has_account: true } }

beforeEach(() => {
  process.env[FLAG] = "0"
  status.mockReset(); providers.mockReset(); proven.mockReset(); idents.mockReset(); tenantsOfCart.mockReset()
  proven.mockResolvedValue(false); idents.mockResolvedValue([TEST_PHONE]); providers.mockReturnValue(NONE)
  status.mockReturnValue({ phone: { available: true, production: false, status: "test_only", proves: "phone" } })
})

describe("test_only phone counts as live only for businesses flagged test_business", () => {
  it("flag on: a flagged test business can be satisfied by the test_only phone method; real and handle-only businesses cannot", () => {
    process.env[FLAG] = "1"
    expect(checkoutPolicy(TENANTS.qa_flagged, NONE)).toMatchObject({ sign_in_available: true, sign_in_methods: { phone: true } })
    expect(checkoutPolicy(TENANTS.real, NONE)).toMatchObject({ sign_in_available: false, checkout_blocked_reason: "sign_in_unavailable" })
    // The flag source is settings.test_business, never a handle prefix.
    expect(checkoutPolicy(TENANTS.qa_handle_only, NONE)).toMatchObject({ sign_in_available: false })
  })
  it("flag on: when the phone method is off (not even test numbers) nothing counts, flagged or not", () => {
    process.env[FLAG] = "1"
    status.mockReturnValue({ phone: { available: false, production: false, status: "off", proves: "phone" } })
    expect(checkoutPolicy(TENANTS.qa_flagged, NONE).sign_in_available).toBe(false)
  })
  it("flag off: unchanged (a test business gets no special treatment)", () => {
    expect(checkoutPolicy(TENANTS.qa_flagged, NONE).sign_in_methods.phone).toBe(false)
    expect(status).not.toHaveBeenCalled()
  })
  it("a marketplace cart mixing a real and a test business is held to the strictest rule (real: phone does not count)", async () => {
    process.env[FLAG] = "1"
    tenantsOfCart.mockResolvedValue(["qa_flagged", "real"])
    const p = await checkoutPolicyOfCart(container(CART), "c1", NONE)
    expect(p?.sign_in_available).toBe(false)
  })
})

describe("a Firebase test number verifies the contact only for test businesses", () => {
  it("flag on, cart of a flagged test business: ok", async () => {
    process.env[FLAG] = "1"; tenantsOfCart.mockResolvedValue(["qa_flagged"])
    expect(await cartSignInCheck(container(CART), "c1")).toMatchObject({ ok: true })
    const policy = (await checkoutPolicyOfCart(container(CART), "c1", NONE))!
    expect(await mayCompleteCart(container(CART), "c1", policy, "cus_1")).toEqual({ ok: true })
  })
  it("flag on, cart of a real business: contact_unverified, the test number never satisfies it", async () => {
    process.env[FLAG] = "1"; tenantsOfCart.mockResolvedValue(["real"])
    expect(await cartSignInCheck(container(CART), "c1")).toMatchObject({ ok: false, reason: "contact_unverified" })
  })
  it("flag on, mixed carts and handle-only businesses are refused too", async () => {
    process.env[FLAG] = "1"
    tenantsOfCart.mockResolvedValue(["qa_flagged", "real"])
    expect(await cartSignInCheck(container(CART), "c1")).toMatchObject({ ok: false, reason: "contact_unverified" })
    tenantsOfCart.mockResolvedValue(["qa_handle_only"])
    expect(await cartSignInCheck(container(CART), "c1")).toMatchObject({ ok: false, reason: "contact_unverified" })
  })
  it("a real (production) phone number is not a test number: nothing changes for it", async () => {
    process.env[FLAG] = "1"; idents.mockResolvedValue([REAL_PHONE]); tenantsOfCart.mockResolvedValue(["qa_flagged"])
    expect(await cartSignInCheck(container(CART), "c1")).toMatchObject({ ok: false, reason: "contact_unverified" })
  })
  it("flag off: the test number is not accepted anywhere", async () => {
    tenantsOfCart.mockResolvedValue(["qa_flagged"])
    expect(await cartSignInCheck(container(CART), "c1")).toMatchObject({ ok: true }) // flag off: guests allowed as before (ADR 0016)
    expect(idents).not.toHaveBeenCalled()
  })
})
