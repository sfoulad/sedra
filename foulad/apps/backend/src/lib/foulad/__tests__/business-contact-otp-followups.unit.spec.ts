jest.mock("../tenant-access", () => ({ tenantFor: jest.fn(async () => ({ id: "ten_1", handle: "shop" })) }))
jest.mock("../business-profile", () => ({ profileRow: jest.fn(async () => ({ contact_phone: "+12025550123", contact_email: "team@shop.example" })) }))
jest.mock("../admin-audit", () => ({ audit: jest.fn(async () => undefined) }))
const startPhoneSignIn = jest.fn()
jest.mock("../shopper-phone/flow", () => ({ startPhoneSignIn: (...a: any[]) => startPhoneSignIn(...a), verifyMerchantPhoneCode: jest.fn() }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { setEmailOtpDeliveryForTests, startContactVerification } from "../business-contact-otp"
import { memoryCounterStore, setCounterStoreForTests } from "../shopper-phone/counters"
import { FouladError } from "../errors"

/**
 * Guardian N1: a message that has left Core is never refunded, whatever a later write does. No database: the Postgres
 * handle is a fake that can fail the "pending" write; counters use the in-memory store (same semantics).
 */
const ENV = { SEDRA_BUSINESS_EMAIL_OTP: "1", SEDRA_BUSINESS_PHONE_OTP: "1", APP_JWT_SECRET: "s".repeat(40), FIREBASE_TEST_PHONE_NUMBERS: "+12025550123" }
const actor: any = { type: "user", id: "user_1", scopes: "*", platformAdmin: false, memberships: { ten_1: "owner" } }
const RECAPTCHA: any = { kind: "enterprise", token: "recaptcha-token-xxxxxxxx", client: "web", assessment_token: "recaptcha-assessment-xxxxxxxx" }
const container = (failPendingWrite: boolean) => {
  const pg = { raw: async (sql: string) => {
    if (failPendingWrite && /set pending_target = \?/.test(sql)) throw new Error("db down")
    return { rows: [] }
  } }
  return { resolve: (k: string) => { if (k === ContainerRegistrationKeys.PG_CONNECTION) return pg; throw new Error(`unexpected ${k}`) } }
}
let store: ReturnType<typeof memoryCounterStore>
const used = () => [...store.rows.keys()].filter((k) => k.startsWith("bco:"))
const counted = async () => Object.values(await store.readPrefix({}, "bco:")).reduce((a, b) => a + b, 0)

beforeEach(() => { store = memoryCounterStore(); setCounterStoreForTests(store); startPhoneSignIn.mockReset() })
afterAll(() => { setCounterStoreForTests(null); setEmailOtpDeliveryForTests(null) })

describe("sent messages are never refunded (N1)", () => {
  it("phone: the SMS went out but the pending write fails -> the slots stay counted", async () => {
    startPhoneSignIn.mockResolvedValue({ verification_id: "pv_abcdefghijkl" })
    await expect(startContactVerification(container(true), actor, "shop", "phone", { recaptcha: RECAPTCHA }, { ip: null, env: ENV })).rejects.toThrow("db down")
    expect(startPhoneSignIn).toHaveBeenCalledTimes(1)
    expect(used().length).toBeGreaterThan(0)
    expect(await counted()).toBe(used().length) // each reserved key still at 1
  })
  it("phone: a refusal before any send (test-only real number) gives the slots back", async () => {
    startPhoneSignIn.mockRejectedValue(new FouladError("unavailable", "no", { reason: "phone_test_only" }))
    await expect(startContactVerification(container(false), actor, "shop", "phone", { recaptcha: RECAPTCHA }, { ip: null, env: ENV })).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
    expect(await counted()).toBe(0)
  })
  it("phone: an unclear provider failure (SMS assumed sent) keeps the slots", async () => {
    startPhoneSignIn.mockRejectedValue(new FouladError("unavailable", "later", { reason: "provider_error" }))
    await expect(startContactVerification(container(false), actor, "shop", "phone", { recaptcha: RECAPTCHA }, { ip: null, env: ENV })).rejects.toBeDefined()
    expect(await counted()).toBeGreaterThan(0)
  })
  it("email: a delivery failure (nothing sent) gives the slots back", async () => {
    setEmailOtpDeliveryForTests({ send: async () => { throw new Error("provider down") } })
    await expect(startContactVerification(container(false), actor, "shop", "email", {}, { ip: null, env: ENV })).rejects.toThrow("provider down")
    expect(await counted()).toBe(0)
  })
  it("email: a delivered email stays counted", async () => {
    setEmailOtpDeliveryForTests({ send: async () => undefined })
    await startContactVerification(container(false), actor, "shop", "email", {}, { ip: null, env: ENV })
    expect(await counted()).toBe(used().length)
  })
})
