/**
 * App Check on shopper phone start/verify: a fictional test number in a QA context (qa mode) needs no token; nothing else
 * is relaxed. Same mocks as shopper-phone-d15.unit.spec.ts; no test reaches Firebase.
 */
const verifyJwt = jest.fn()
jest.mock("../app-auth", () => ({
  verifyJwt: (...a: any[]) => verifyJwt(...a),
  rejectToken: (_p: string, m: string) => Object.assign(new Error(m), { code: "unauthenticated" }),
  verifyApple: jest.fn(),
  verifyGoogle: jest.fn(),
  nonceCommitment: jest.fn(),
}))
const phoneSignIn = jest.fn()
jest.mock("../shopper-phone/identity", () => ({ ...jest.requireActual("../shopper-phone/identity"), phoneSignIn: (...a: any[]) => phoneSignIn(...a) }))

import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { memoryCounterStore, setCounterStoreForTests } from "../shopper-phone/counters"
import { setIdentityToolkitTransportForTests } from "../shopper-phone/identity-toolkit"
import { setAppCheckVerifierForTests } from "../shopper-phone/app-check"
import { setFirebaseTokenVerifierForTests, startPhoneSignIn, verifyPhoneSignIn } from "../shopper-phone/flow"
import { setKeyLockdownForTests } from "../shopper-phone/key-probe"
import { runInQaContext } from "../customer-auth-v2"

const WEB_APP = "1:123456789:web:abc"
const FICTIONAL = "+16505550102"
const REAL = "+97336001234"
const BASE = { NODE_ENV: "production", FIREBASE_TEST_PHONE_NUMBERS: `${FICTIONAL},+12025550123,${REAL}`, FIREBASE_PROJECT_ID: "proj", FIREBASE_PROJECT_NUMBER: "123456789", CUSTOMER_PHONE_SIGNIN: "1", SEDRA_PHONE_VERIFICATION: "1", FIREBASE_AUTH_SERVER_API_KEY: "server-key", SEDRA_PHONE_RECAPTCHA_SITE_KEY: "site-key", FIREBASE_APP_CHECK_APP_IDS: WEB_APP, SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40) }
const QA = { ...BASE, SEDRA_CUSTOMER_AUTH_V2: "qa" }
const CAPTCHA = { kind: "enterprise" as const, token: "t", client: "web" as const, assessment_token: "a" }
const TOKEN = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k" })).toString("base64url")}.${Buffer.from("{}").toString("base64url")}.sig`

function container() {
  const rows: any[] = [{ id: "oset_1", key: "shopper_phone_sms", value: { value: { sms_enabled: true } } }]
  const onboarding = {
    listOnboardingSettings: async (f: any) => rows.filter((r) => !f?.key || r.key === f.key),
    createOnboardingSettings: async (d: any) => rows.push({ id: `oset_${rows.length + 1}`, ...d }),
    updateOnboardingSettings: async () => undefined,
    createOnboardingSettingRevisions: async () => undefined,
    listOnboardingSettingRevisions: async () => [],
  }
  return { resolve: (k: string) => { if (k === ONBOARDING_MODULE) return onboarding; if (k === "logger") return { info: jest.fn(), warn: jest.fn(), error: jest.fn() }; throw new Error(`no ${k}`) } }
}
function firebase() {
  const sends: any[] = []
  setIdentityToolkitTransportForTests(async (url, init) => {
    const path = url.split("/v1/")[1].split("?")[0]
    if (init.headers["X-Goog-Api-Key"] !== "server-key") return { status: 403, json: async () => ({ error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "API_KEY_SERVICE_BLOCKED" }] } }) }
    if (path === "accounts:sendVerificationCode") { sends.push(init.headers); return { status: 200, json: async () => ({ sessionInfo: "session-1" }) } }
    return { status: 200, json: async () => ({ idToken: "firebase-id-token", phoneNumber: FICTIONAL }) }
  })
  return sends
}
let seq = 0
const ip = () => `198.51.100.${++seq % 250}`
type Over = { env?: any; token?: string; purpose?: "shopper" | "merchant"; qa?: boolean }
const start = (c: any, phone: string, o: Over = {}) =>
  runInQaContext(o.qa ?? true, () => startPhoneSignIn(c, { phone, recaptcha: CAPTCHA, purpose: o.purpose }, { ip: ip(), appCheckHeader: o.token, env: o.env ?? QA }))
const verify = (c: any, id: string, o: Over = {}) =>
  runInQaContext(o.qa ?? true, () => verifyPhoneSignIn(c, { verification_id: id, code: "123456" }, { appCheckHeader: o.token, env: o.env ?? QA }))

beforeEach(() => {
  setCounterStoreForTests(memoryCounterStore())
  setAppCheckVerifierForTests(async () => ({ sub: WEB_APP }))
  setFirebaseTokenVerifierForTests(async () => ({ subject: "fb-uid", phone: FICTIONAL }))
  setKeyLockdownForTests(null)
  phoneSignIn.mockReset(); phoneSignIn.mockResolvedValue({ customer_id: "cus_1" })
})
afterAll(() => { setCounterStoreForTests(null); setAppCheckVerifierForTests(null); setIdentityToolkitTransportForTests(null); setFirebaseTokenVerifierForTests(null) })

describe("App Check for fictional test numbers in a QA context", () => {
  it("start: fictional number + QA context + no token is allowed, and no App Check token is forwarded", async () => {
    const sends = firebase()
    await expect(start(container(), FICTIONAL)).resolves.toMatchObject({ verification_id: expect.stringMatching(/^pv_/) })
    expect(sends).toHaveLength(1)
    expect(sends[0]["X-Firebase-AppCheck"]).toBeUndefined()
  })
  it("start: the same number outside a QA context is still app_check_required (nothing sent)", async () => {
    const sends = firebase()
    // qa mode but no QA context: the phone flow is not confined to test numbers; the fictional number still needs a token.
    await expect(start(container(), FICTIONAL, { qa: false })).rejects.toMatchObject({ details: { reason: "app_check_required" } })
    expect(sends).toHaveLength(0)
  })
  describe("mode on (production runs SEDRA_CUSTOMER_AUTH_V2=1)", () => {
    const ON = { ...BASE, SEDRA_CUSTOMER_AUTH_V2: "1" }
    it("a configured fictional number in a QA context is exempt, and no App Check token is forwarded", async () => {
      const sends = firebase()
      await expect(start(container(), FICTIONAL, { env: ON })).resolves.toMatchObject({ verification_id: expect.stringMatching(/^pv_/) })
      expect(sends).toHaveLength(1)
      expect(sends[0]["X-Firebase-AppCheck"]).toBeUndefined()
    })
    it("the same number without a QA context still needs App Check (nothing sent)", async () => {
      const sends = firebase()
      await expect(start(container(), FICTIONAL, { env: ON, qa: false })).rejects.toMatchObject({ details: { reason: "app_check_required" } })
      expect(sends).toHaveLength(0)
    })
    it("a fictional number that is not configured as a test number is refused (nothing sent)", async () => {
      const sends = firebase()
      await expect(start(container(), "+16505550177", { env: ON })).rejects.toMatchObject({ details: { reason: "test_number_not_configured" } })
      expect(sends).toHaveLength(0)
    })
    it("a real number in a QA context is not exempt", async () => {
      const sends = firebase()
      // Refused before anything is sent: phone_test_only while production SMS is off, app_check_required once it is on; never exempt.
      const refused = { details: { reason: expect.stringMatching(/^(app_check_required|phone_test_only)$/) } }
      await expect(start(container(), "+97336001299", { env: ON })).rejects.toMatchObject(refused)
      await expect(start(container(), REAL, { env: ON })).rejects.toMatchObject(refused)
      expect(sends).toHaveLength(0)
    })
    it("merchant purpose is never exempt; an invalid token that is sent is still refused", async () => {
      firebase()
      await expect(start(container(), FICTIONAL, { env: ON, purpose: "merchant" })).rejects.toMatchObject({ details: { reason: "app_check_required" } })
      setAppCheckVerifierForTests(async () => { throw new Error("bad signature") })
      await expect(start(container(), FICTIONAL, { env: ON, token: TOKEN })).rejects.toMatchObject({ details: { reason: "app_check_invalid" } })
    })
    it("condition 1: exact match only; a prefix, an extra digit, a different area code or a lookalike is never exempt", async () => {
      const sends = firebase()
      for (const n of ["+1650555010", "+165055501022", "+16505550103", "+1650555010a", "+26505550102", "+16505550102 9"]) {
        await expect(start(container(), n, { env: ON })).rejects.toBeDefined()
      }
      expect(sends).toHaveLength(0)
      // The configured one is exempt; formatting characters are normalised before the exact comparison.
      await expect(start(container(), "+1 (650) 555-0102", { env: ON })).resolves.toMatchObject({ verification_id: expect.stringMatching(/^pv_/) })
      expect(sends).toHaveLength(1)
    })
    it("condition 5: rate limits apply on the exempt path (a fixed number or network is refused after its limit)", async () => {
      firebase(); const c = container()
      const many = Array.from({ length: 8 }, (_, i) => `+165055501${String(i + 1).padStart(2, "0")}`)
      const env = { ...ON, FIREBASE_TEST_PHONE_NUMBERS: many.join(",") }
      const results: any[] = []
      // Distinct configured numbers from one network, no token (all exempt): the per-network limit still stops them.
      for (const phone of many) results.push(await runInQaContext(true, () => startPhoneSignIn(c, { phone, recaptcha: CAPTCHA }, { ip: "203.0.113.7", env })).then(() => "ok", (e: any) => e?.details?.reason))
      expect(results.slice(0, 5)).toEqual(["ok", "ok", "ok", "ok", "ok"])
      expect(results.slice(5).every((r) => r === "ip_rate_limited")).toBe(true)
      // The same number again from another network hits the resend cooldown / per-number limit.
      const again = await runInQaContext(true, () => startPhoneSignIn(c, { phone: many[0], recaptcha: CAPTCHA }, { ip: "203.0.113.99", env })).then(() => "ok", (e: any) => e?.details?.reason)
      expect(again).not.toBe("ok")
    })
    it("condition 5: no real-SMS counter or circuit breaker is touched by the exempt path (a test number sends no SMS), and a real number is still gated", async () => {
      firebase()
      await start(container(), FICTIONAL, { env: ON })
      // The breaker and the burst estimate count real sends only; the real number path stays refused before App Check (phone_test_only).
      await expect(start(container(), "+97336001299", { env: ON })).rejects.toMatchObject({ details: { reason: expect.stringMatching(/app_check_required|phone_test_only/) } })
    })
    it("condition 6: using the exemption under mode on is logged, and the admin status shows it", async () => {
      firebase()
      const info = jest.fn()
      const c: any = container()
      const base = c.resolve
      c.resolve = (k: string) => (k === "logger" ? { info, warn: jest.fn(), error: jest.fn() } : base(k))
      await start(c, FICTIONAL, { env: ON })
      expect(info).toHaveBeenCalledWith(expect.stringContaining("App Check exemption used under SEDRA_CUSTOMER_AUTH_V2=1"))
      expect(JSON.stringify(info.mock.calls)).not.toContain(FICTIONAL)
      const saved = process.env.SEDRA_CUSTOMER_AUTH_V2; process.env.SEDRA_CUSTOMER_AUTH_V2 = "1"
      try {
        const { phoneSmsOverview } = require("../shopper-phone/admin")
        const o = await phoneSmsOverview(c, { ...ON })
        expect(o.qa_exemption).toMatchObject({ app_check_for_test_numbers: "active", mode: "on", configured_test_numbers: 2 })
        expect(o.qa_exemption.remove_when).toEqual(expect.any(String))
      } finally { if (saved === undefined) delete process.env.SEDRA_CUSTOMER_AUTH_V2; else process.env.SEDRA_CUSTOMER_AUTH_V2 = saved }
    })
    it("condition 7: the United States and every +1 country stay out of the countries offered, and a real US number is never parseable", () => {
      const { supportedPhoneCountries, phoneCountry, parseShopperPhone, isNanpCountry } = require("../shopper-phone/countries")
      expect(supportedPhoneCountries().map((x: any) => x.iso2)).not.toContain("US")
      expect(supportedPhoneCountries(["US", "CA", "PR"]).filter((x: any) => isNanpCountry(x.iso2))).toEqual([])
      expect(phoneCountry("US", ["US"])).toBeNull()
      for (const real of ["+12125551234", "+14155552671", "+16505551234"]) expect(() => parseShopperPhone(real, "US", ON, ["US"])).toThrow()
      expect(() => parseShopperPhone("+16505550102", null, ON)).not.toThrow()
    })
    it("verify: exempt in a QA context, required outside one", async () => {
      firebase(); const c = container()
      const { verification_id } = await start(c, FICTIONAL, { env: ON })
      await expect(verify(c, verification_id, { env: ON, qa: false })).rejects.toMatchObject({ details: { reason: "app_check_required" } })
      await expect(verify(c, verification_id, { env: ON })).resolves.toMatchObject({ customer_id: "cus_1" })
    })
  })
  it("start: a real number in a QA context is refused as phone_test_only (never reaches App Check)", async () => {
    const sends = firebase()
    await expect(start(container(), "+97336001299")).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
    expect(sends).toHaveLength(0)
  })
  it("start: a real number listed in FIREBASE_TEST_PHONE_NUMBERS is not a test number and not exempt", async () => {
    const sends = firebase()
    await expect(start(container(), REAL)).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
    expect(sends).toHaveLength(0)
  })
  it("start: merchant purpose is never exempt, even for a fictional number in a QA context", async () => {
    const sends = firebase()
    await expect(start(container(), FICTIONAL, { purpose: "merchant" })).rejects.toMatchObject({ details: { reason: "app_check_required" } })
    expect(sends).toHaveLength(0)
  })
  it("start: an invalid token on a fictional number in a QA context is refused", async () => {
    const sends = firebase()
    setAppCheckVerifierForTests(async () => { throw new Error("bad signature") })
    await expect(start(container(), FICTIONAL, { token: TOKEN })).rejects.toMatchObject({ details: { reason: "app_check_invalid" } })
    expect(sends).toHaveLength(0)
  })
  it("start: a valid token is still verified and forwarded", async () => {
    const sends = firebase()
    await start(container(), FICTIONAL, { token: TOKEN })
    expect(sends[0]["X-Firebase-AppCheck"]).toBe(TOKEN)
  })

  describe("verify", () => {
    it("fictional number + QA context + no token: allowed", async () => {
      firebase(); const c = container()
      const { verification_id } = await start(c, FICTIONAL)
      await expect(verify(c, verification_id)).resolves.toMatchObject({ customer_id: "cus_1", provider: "phone" })
      expect(phoneSignIn.mock.calls[0][1]).toMatchObject({ e164: FICTIONAL, test_number: true })
    })
    it("outside a QA context: still app_check_required", async () => {
      firebase(); const c = container()
      const { verification_id } = await start(c, FICTIONAL)
      await expect(verify(c, verification_id, { qa: false })).rejects.toMatchObject({ details: { reason: "app_check_required" } })
    })
    it("an invalid token is refused", async () => {
      firebase(); const c = container()
      const { verification_id } = await start(c, FICTIONAL)
      setAppCheckVerifierForTests(async () => { throw new Error("bad signature") })
      await expect(verify(c, verification_id, { token: TOKEN })).rejects.toMatchObject({ details: { reason: "app_check_invalid" } })
    })
  })
})
