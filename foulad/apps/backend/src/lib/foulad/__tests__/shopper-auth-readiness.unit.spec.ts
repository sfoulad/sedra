/**
 * Shopper authentication readiness (lane AP1, PR #78):
 * - customerAuthStatus / offeredSignInMethods: Core's authoritative availability, owner production switches;
 * - checkout counts only offered (production) methods;
 * - email codes: per-code attempts counted before comparing under a lock (concurrency), (address, IP) failures,
 *   per-IP, per-address and per-namespace daily limits, monthly sending cap with alerts;
 * - Firebase phone tokens: recent confirmation, one atomic use shared with the merchant flow, verification record.
 */
const verifyJwt = jest.fn()
jest.mock("../app-auth", () => ({
  verifyJwt: (...a: any[]) => verifyJwt(...a),
  rejectToken: (_p: string, m: string) => Object.assign(new Error(m), { code: "unauthenticated" }),
  verifyApple: jest.fn(),
  verifyGoogle: jest.fn(),
  nonceCommitment: jest.fn(),
}))
import { customerAuthStatus, offeredSignInMethods, productionSignInMethods } from "../customer-auth-status"
import { EMAIL_CODE_LIMITS, emailCodeSendCheck, emailCodeVerifyCheck, recordEmailCodeFailure } from "../email-code-limits"
import { _resetEmailBudgetState, refreshEmailBudget } from "../email-budget"
import { sendEmail } from "../email"
import { consumeEmailCode, customerProviders, isTestPhoneNumber, methodPhoneVerified, phoneTokenUsedKey, startEmailSignIn, verifyFirebasePhone } from "../customer-auth"
import { checkoutPolicy, liveSignInMethods } from "../checkout-policy"
import { kvClaimOnce, kvCount } from "../onboarding/kv"
import { setPhoneSmsSnapshotForTests } from "../shopper-phone/settings"
import { setKeyLockdownForTests } from "../shopper-phone/key-probe"
import { summarizePhoneIdentities } from "../../../migration-scripts/shopper-phone-identities-audit"

const LOCAL = { NODE_ENV: "test" }
const PROD = { NODE_ENV: "production" }
const GOOGLE = { CUSTOMER_GOOGLE_CLIENT_ID: "web.apps.googleusercontent.com", CUSTOMER_GOOGLE_CLIENT_SECRET: "x", GOOGLE_AUDIENCES: "ios.apps.googleusercontent.com,web.apps.googleusercontent.com" }
const APPLE = { CUSTOMER_APPLE_SERVICES_ID: "com.sedra.web", APPLE_AUDIENCES: "com.sedra.app,com.sedra.web" }
const PHONE = { FIREBASE_PROJECT_ID: "proj", CUSTOMER_PHONE_SIGNIN: "1" }
const RESEND = { RESEND_API_KEY: "k", SEDRA_EMAIL_FROM: "Sedra <no-reply@example.test>" }
/** ADR 0018: Core's Identity Toolkit key, its reCAPTCHA site key and the platform admin's SMS activation (shopper-phone/settings.ts). */
const SMS_KEY = { FIREBASE_WEB_API_KEY: "public-web-key", FIREBASE_AUTH_SERVER_API_KEY: "server-key", SEDRA_PHONE_RECAPTCHA_SITE_KEY: "site-key", SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40) }
const SMS_ON = { loaded_at: Date.now(), sms_enabled: true, daily_limit: 10, monthly_limit: 300, breaker_open_until: null }
/** Production as configured on 2026-11-30 (names from Railway; no email or web sign-in variables). */
const PROD_TODAY = { ...PROD, ...PHONE, GOOGLE_AUDIENCES: "ios", APPLE_AUDIENCES: "com.sedra.app" }

/** Container without cache or locking modules: in-process fallbacks (memory, local mutex). Records alerts. */
const container = () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  return { logger, resolve: (k: string) => { if (k === "logger") return logger; if (k === "foulad_tenant") return { listPlatformAdmins: async () => [] }; throw new Error(`no ${k} in unit tests`) } }
}
let n = 0
const addr = (p: string) => `${p}-${++n}@example.test`
const withEnv = async (env: Record<string, string>, fn: () => Promise<void>) => {
  const keep = { ...process.env }
  try {
    for (const k of Object.keys(process.env)) if (k.startsWith("RAILWAY_")) delete process.env[k]
    Object.assign(process.env, env)
    await fn()
  } finally { process.env = keep }
}

describe("availability: Core reports operational, test-only or off", () => {
  it("production today: phone is test_only and offered nowhere; everything else off", () => {
    const s = customerAuthStatus(PROD_TODAY)
    expect(s.phone).toEqual({ available: true, production: false, status: "test_only", proves: "phone", reason: "test_numbers_only" })
    for (const m of ["email", "apple", "google"] as const) expect(s[m]).toMatchObject({ status: "off", reason: "not_configured" })
    expect(offeredSignInMethods(PROD_TODAY)).toEqual({ email: false, apple: false, google: false, phone: false })
  })
  it("enable by default: a configured email, Google or Apple is production without any owner switch; the old switches are ignored", () => {
    expect(customerAuthStatus({ ...PROD, ...GOOGLE }).google).toMatchObject({ available: true, production: true, status: "production" })
    expect(customerAuthStatus({ ...PROD, ...GOOGLE }).google.reason).toBeUndefined()
    expect(customerAuthStatus({ ...PROD, ...APPLE }).apple).toMatchObject({ available: true, production: true, status: "production" })
    expect(customerAuthStatus({ ...PROD, ...RESEND }).email).toMatchObject({ available: true, production: true, status: "production" })
    for (const v of ["0", "1"]) {
      expect(customerAuthStatus({ ...PROD, ...GOOGLE, SEDRA_GOOGLE_PRODUCTION: v }).google.status).toBe("production")
      expect(customerAuthStatus({ ...PROD, ...APPLE, SEDRA_APPLE_PRODUCTION: v }).apple.status).toBe("production")
      expect(customerAuthStatus({ ...PROD, ...RESEND, SEDRA_EMAIL_PRODUCTION: v }).email.status).toBe("production")
    }
    // Phone (ADR 0018): the owner's switch is not enough; Core's server key and the platform admin's SMS activation
    // (with limits above zero) are needed too.
    expect(customerAuthStatus({ ...PROD, ...PHONE, SEDRA_PHONE_PRODUCTION: "1" }, null).phone).toMatchObject({ status: "test_only", reason: "sms_not_activated" })
    // ...and Core's proof that no public client key can send SMS around it (key-probe.ts).
    expect(customerAuthStatus({ ...PROD, ...PHONE, ...SMS_KEY, SEDRA_PHONE_PRODUCTION: "1" }, SMS_ON).phone.status).toBe("test_only")
    setKeyLockdownForTests("locked", SMS_KEY)
    try { expect(customerAuthStatus({ ...PROD, ...PHONE, ...SMS_KEY, SEDRA_PHONE_PRODUCTION: "1" }, SMS_ON).phone.status).toBe("production") } finally { setKeyLockdownForTests(null) }
    // No configuration, no method (the old switches change nothing); a client id missing from the audience list is off.
    expect(customerAuthStatus({ ...PROD, SEDRA_GOOGLE_PRODUCTION: "1", SEDRA_EMAIL_PRODUCTION: "1" })).toMatchObject({ google: { status: "off", reason: "not_configured" }, email: { status: "off" } })
    expect(customerAuthStatus({ ...PROD, ...APPLE, APPLE_AUDIENCES: "com.sedra.app" }).apple).toMatchObject({ status: "off", reason: "not_configured" })
    expect(customerAuthStatus({ ...PROD, ...GOOGLE, GOOGLE_AUDIENCES: "ios" }).google.status).toBe("off")
  })
  it("local development offers test-only methods (logged email codes), production never does", () => {
    expect(customerAuthStatus(LOCAL).email).toMatchObject({ available: true, production: false, reason: "development_log_only" })
    expect(offeredSignInMethods(LOCAL).email).toBe(true)
    expect(productionSignInMethods(LOCAL).email).toBe(false)
  })
  it("the providers endpoint: booleans are what shoppers are offered, `methods` has the detail", async () => {
    await withEnv(PROD_TODAY, async () => {
      const p: any = customerProviders()
      expect(p).toMatchObject({ phone: false, email: false, apple: false, google: false })
      expect(p.methods.phone).toMatchObject({ available: true, status: "test_only" })
    })
  })
  it("checkout: test-number phone does not make sign-in available", async () => {
    expect(liveSignInMethods(PROD_TODAY)).toEqual({ email: false, apple: false, google: false, phone: false })
    const p = checkoutPolicy({ settings: { checkout: { guest_checkout: false } } }, liveSignInMethods(PROD_TODAY), PROD_TODAY)
    expect(p).toMatchObject({ sign_in_required: true, sign_in_available: false, checkout_blocked_reason: "sign_in_unavailable" })
    expect(liveSignInMethods({ ...PROD_TODAY, SEDRA_PHONE_PRODUCTION: "1" }).phone).toBe(false) // SMS not activated (ADR 0018)
    setPhoneSmsSnapshotForTests(SMS_ON)
    setKeyLockdownForTests("locked", SMS_KEY)
    try { expect(liveSignInMethods({ ...PROD_TODAY, ...SMS_KEY, SEDRA_PHONE_PRODUCTION: "1" }).phone).toBe(true) } finally { setPhoneSmsSnapshotForTests(null); setKeyLockdownForTests(null) }
  })
})

describe("email codes: sending limits", () => {
  it("per IP per day (configurable), every address together", async () => {
    const c = container(), env = { SEDRA_EMAIL_IP_DAILY_LIMIT: "3" }
    for (let i = 0; i < 3; i++) await emailCodeSendCheck(c, "cust", addr("ip"), "198.51.100.1", env)
    await expect(emailCodeSendCheck(c, "cust", addr("ip"), "198.51.100.1", env)).rejects.toMatchObject({ code: "rate_limited", details: { reason: "ip_daily_limit" } })
    await expect(emailCodeSendCheck(c, "cust", addr("ip"), "198.51.100.2", env)).resolves.toBeUndefined()
  })
  it("(address, IP) per hour; another IP may still ask for the same address", async () => {
    const c = container(), a = addr("h")
    for (let i = 0; i < EMAIL_CODE_LIMITS.perAddressIpPerHour; i++) await emailCodeSendCheck(c, "cust", a, "198.51.100.3", {})
    await expect(emailCodeSendCheck(c, "cust", a, "198.51.100.3", {})).rejects.toMatchObject({ details: { reason: "address_hourly_limit" } })
    await expect(emailCodeSendCheck(c, "cust", a, "198.51.100.4", {})).resolves.toBeUndefined()
  })
  it("per address per day from all IPs (inbox flooding), with a platform alert", async () => {
    const c = container(), a = addr("d")
    for (let i = 0; i < EMAIL_CODE_LIMITS.perAddressPerDay; i++) await emailCodeSendCheck(c, "cust", a, `203.0.113.${i}`, {})
    await expect(emailCodeSendCheck(c, "cust", a, "203.0.113.250", {})).rejects.toMatchObject({ details: { reason: "address_daily_limit" } })
    expect(c.logger.warn).toHaveBeenCalledWith(expect.stringContaining("an address reached its daily limit"))
  })
  it("merchant codes have their own reserved daily budget; reaching a budget alerts", async () => {
    const c = container(), day = new Date().toISOString().slice(0, 10)
    const custUsed = await kvCount(c, `sedra:cust:otp:budget:${day}`), appUsed = await kvCount(c, `sedra:app:otp:budget:${day}`)
    const env = { SEDRA_EMAIL_DAILY_BUDGET: String(custUsed + 2), SEDRA_EMAIL_APP_DAILY_BUDGET: String(appUsed + 1) }
    await emailCodeSendCheck(c, "cust", addr("b"), null, env)
    await emailCodeSendCheck(c, "cust", addr("b"), null, env)
    await expect(emailCodeSendCheck(c, "cust", addr("b"), null, env)).rejects.toMatchObject({ code: "rate_limited", details: { reason: "daily_budget_reached" } })
    // Shopper traffic used up its budget; a merchant code still goes out, within the merchant budget.
    await expect(emailCodeSendCheck(c, "app", addr("m"), null, env)).resolves.toBeUndefined()
    await expect(emailCodeSendCheck(c, "app", addr("m"), null, env)).rejects.toMatchObject({ details: { reason: "daily_budget_reached" } })
    expect(c.logger.warn).toHaveBeenCalledWith(expect.stringContaining("daily limit reached"))
  })
  it("without an attributable IP (storefront Worker) the per-IP limits are skipped, the others apply", async () => {
    const c = container(), env = { SEDRA_EMAIL_IP_DAILY_LIMIT: "1" }
    await emailCodeSendCheck(c, "cust", addr("w"), null, env)
    await expect(emailCodeSendCheck(c, "cust", addr("w"), null, env)).resolves.toBeUndefined()
  })
})

describe("email codes: guessing", () => {
  it("someone else's wrong codes (another IP) never block the owner of the address", async () => {
    const c = container(), a = addr("victim")
    for (let i = 0; i < EMAIL_CODE_LIMITS.failuresPerAddressIpPerDay; i++) await recordEmailCodeFailure(c, "cust", a, "192.0.2.66")
    await expect(emailCodeVerifyCheck(c, "cust", a, "192.0.2.66")).rejects.toMatchObject({ code: "rate_limited", details: { reason: "too_many_attempts" } })
    await expect(emailCodeSendCheck(c, "cust", a, "192.0.2.66", {})).rejects.toMatchObject({ code: "rate_limited", details: { reason: "too_many_attempts" } })
    await expect(emailCodeVerifyCheck(c, "cust", a, "192.0.2.7")).resolves.toBeUndefined()
    await expect(emailCodeSendCheck(c, "cust", a, "192.0.2.7", {})).resolves.toBeUndefined()
  })

  for (const ns of ["cust", "app"] as const) {
    it(`${ns}: 200 parallel wrong guesses compare at most 5 times, and the code is then gone`, async () => {
      await withEnv({ NODE_ENV: "test" }, async () => {
        const c = container(), a = addr(`race-${ns}`)
        await expect(startEmailSignIn(c, a, "en", null, ns, "192.0.2.10")).resolves.toMatchObject({ delivery: "dev_log" })
        const code = String(c.logger.info.mock.calls.at(-1)[0]).match(/code=(\d{6})/)![1]
        const wrong = code === "000000" ? "000001" : "000000"
        const results = await Promise.allSettled(Array.from({ length: 200 }, (_, i) => consumeEmailCode(c, a, wrong, ns, `192.0.2.${100 + (i % 50)}`)))
        const compared = results.filter((r: any) => r.status === "rejected" && r.reason?.details?.reason === "invalid_code").length
        expect(compared).toBeLessThanOrEqual(EMAIL_CODE_LIMITS.attemptsPerCode)
        expect(results.every((r) => r.status === "rejected")).toBe(true)
        // The right code no longer works: the code was deleted after its 5 attempts.
        await expect(consumeEmailCode(c, a, code, ns, "192.0.2.10")).rejects.toMatchObject({ code: "unauthenticated", details: { reason: "code_expired" } })
      })
    })
  }

  it("a right code within its attempts works once", async () => {
    await withEnv({ NODE_ENV: "test" }, async () => {
      const c = container(), a = addr("ok")
      await startEmailSignIn(c, a, "en", null, "cust", "192.0.2.11")
      const code = String(c.logger.info.mock.calls.at(-1)[0]).match(/code=(\d{6})/)![1]
      await expect(consumeEmailCode(c, a, code === "999999" ? "999998" : "999999", "cust", "192.0.2.11")).rejects.toMatchObject({ details: { reason: "invalid_code", attempts_left: 4 } })
      await expect(consumeEmailCode(c, a, code, "cust", "192.0.2.11")).resolves.toMatchObject({ email: a, credential: null })
      await expect(consumeEmailCode(c, a, code, "cust", "192.0.2.11")).rejects.toMatchObject({ details: { reason: "code_expired" } })
    })
  })
})

describe("monthly email sending cap", () => {
  const ok: any = async () => ({ ok: true, status: 200, json: async () => ({}) })
  const msg = { to: "someone@example.test", subject: "s", text: "t" }
  it("alerts at 80%, refuses at the cap with email_temporarily_unavailable, and reports email off", async () => {
    _resetEmailBudgetState()
    const c = container()
    const start = (await refreshEmailBudget(c, {})).used
    const env = { ...PROD, ...RESEND, SEDRA_EMAIL_PRODUCTION: "1", SEDRA_EMAIL_MONTHLY_BUDGET: String(start + 5) }
    for (let i = 0; i < 4; i++) await sendEmail(c, msg, env, ok)
    expect(c.logger.warn).toHaveBeenCalledWith(expect.stringContaining("80% of the monthly limit"))
    expect(customerAuthStatus(env).email.status).toBe("production")
    await sendEmail(c, msg, env, ok)
    const never: any = async () => { throw new Error("no provider call at the cap") }
    await expect(sendEmail(c, msg, env, never)).rejects.toMatchObject({ code: "unavailable", details: { reason: "email_temporarily_unavailable" } })
    expect(customerAuthStatus(env).email).toMatchObject({ available: false, production: false, status: "off", reason: "monthly_limit_reached" })
    expect(offeredSignInMethods(env).email).toBe(false)
    expect(c.logger.warn).toHaveBeenCalledWith(expect.stringContaining("monthly limit reached"))
    // Raising the cap brings it back.
    expect(customerAuthStatus({ ...env, SEDRA_EMAIL_MONTHLY_BUDGET: String(start + 100) }).email.status).toBe("production")
    _resetEmailBudgetState()
  })
})

describe("Firebase phone sign-in", () => {
  const keep = { ...process.env }
  beforeEach(() => { Object.assign(process.env, PHONE); verifyJwt.mockReset() })
  afterAll(() => { process.env = keep })
  const claims = (ageS: number) => ({ sub: "fb-uid", phone_number: "+97336000000", auth_time: Math.floor(Date.now() / 1000) - ageS, firebase: { sign_in_provider: "phone" } })

  it("accepts a code confirmed within 10 minutes, once (parallel replays: exactly one wins)", async () => {
    verifyJwt.mockResolvedValue(claims(30))
    const c = container()
    const r = await Promise.allSettled(Array.from({ length: 20 }, () => verifyFirebasePhone("token-a", c)))
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    expect(r.filter((x: any) => x.reason?.details?.reason === "token_reused")).toHaveLength(19)
  })
  it("shares the one-time marker with merchant phone verification", async () => {
    verifyJwt.mockResolvedValue(claims(30))
    const c = container()
    expect(await kvClaimOnce(c, phoneTokenUsedKey("token-m"), 3600)).toBe(true)
    await expect(verifyFirebasePhone("token-m", c)).rejects.toMatchObject({ details: { reason: "token_reused" } })
  })
  it("refuses an old confirmation (a refreshed Firebase token keeps the original auth_time)", async () => {
    verifyJwt.mockResolvedValue(claims(3600))
    await expect(verifyFirebasePhone("token-b", container())).rejects.toMatchObject({ details: { reason: "verification_too_old" } })
  })
  it("stays off without CUSTOMER_PHONE_SIGNIN", async () => {
    delete process.env.CUSTOMER_PHONE_SIGNIN
    await expect(verifyFirebasePhone("token-c")).rejects.toMatchObject({ details: { reason: "provider_not_configured" } })
    expect(verifyJwt).not.toHaveBeenCalled()
  })
  it("a verified phone needs a recorded production verification of a real number", () => {
    const real = { phone_e164: "+97336000000", phone_verified_at: "2026-12-01T00:00:00Z", phone_production: true, phone_test_number: false }
    expect(methodPhoneVerified({ provider: "sedra_phone", user_metadata: real })).toBe(true)
    expect(methodPhoneVerified({ provider: "sedra_phone", user_metadata: {} })).toBe(false) // identity from before the record
    expect(methodPhoneVerified({ provider: "sedra_phone", user_metadata: { ...real, phone_production: false } })).toBe(false) // Spark, test numbers
    expect(methodPhoneVerified({ provider: "sedra_phone", user_metadata: { ...real, phone_e164: "+12025550123" } })).toBe(false) // fictional
    expect(methodPhoneVerified({ provider: "sedra_email", user_metadata: real })).toBe(false)
    expect(isTestPhoneNumber("+973 3600 0001", { FIREBASE_TEST_PHONE_NUMBERS: "+97336000001" })).toBe(true)
  })
  it("the read-only audit reports aggregates and hashed customer ids only", () => {
    const s = summarizePhoneIdentities([
      { customer_id: "cus_1", user_metadata: {} },
      { customer_id: "cus_2", user_metadata: { phone_e164: "+12025550123", phone_verified_at: "x", phone_production: false } },
      { customer_id: "cus_2", user_metadata: { phone_e164: "+97336000000", phone_verified_at: "x", phone_production: true } },
    ])
    expect(s).toMatchObject({ total: 3, without_record: 1, with_number_recorded: 2, test_or_fictional_numbers: 1, verified_in_production: 1, customers: 2 })
    expect(JSON.stringify(s)).not.toMatch(/cus_|\+973|\+1202/)
  })
})

describe("client IP for abuse limits: signed by a Sedra Worker, never a bare header", () => {
  const crypto = require("crypto")
  const { attributableClientIp, clientIpDetails, verifiedStorefrontIp } = require("../client-ip")
  const SECRET = "s".repeat(40)
  const sign = (ip: string, ts: number, secret = SECRET, prefix = "storefront:") => ({
    "x-sedra-client-ip": ip, "x-sedra-client-ip-ts": String(ts), "x-sedra-client-ip-sig": crypto.createHmac("sha256", secret).update(`${prefix}${ip}.${ts}`).digest("base64url"),
  })
  const now = () => Math.floor(Date.now() / 1000)
  it("a spoofed cf-worker header gets no exemption: the address Core sees is used", () => {
    expect(attributableClientIp({ headers: { "x-forwarded-for": "198.51.100.20", "cf-worker": "x" } }, {})).toBe("198.51.100.20")
  })
  it("a valid storefront signature is honoured, for limits and the route limiter alike", () => {
    const headers = { "x-forwarded-for": "104.28.0.1", ...sign("203.0.113.77", now()) }
    expect(attributableClientIp({ headers }, { SEDRA_STOREFRONT_IP_SECRET: SECRET })).toBe("203.0.113.77")
    expect(clientIpDetails({ headers }, { SEDRA_STOREFRONT_IP_SECRET: SECRET })).toMatchObject({ ip: "203.0.113.77", source: "storefront_signed" })
  })
  it("an expired, forged, wrong-secret or gateway-style signature is refused (falls back to the address Core sees)", () => {
    const env = { SEDRA_STOREFRONT_IP_SECRET: SECRET }
    for (const h of [sign("203.0.113.77", now() - 120), sign("203.0.113.77", now(), "t".repeat(40)), sign("203.0.113.77", now(), SECRET, ""), { ...sign("203.0.113.77", now()), "x-sedra-client-ip": "203.0.113.78" }]) {
      expect(verifiedStorefrontIp(h, SECRET)).toBeNull()
      expect(attributableClientIp({ headers: { "x-forwarded-for": "104.28.0.1", ...h } }, env)).toBe("104.28.0.1")
    }
    // No secret configured (or too short): never trusted.
    expect(verifiedStorefrontIp(sign("203.0.113.77", now(), "short", "storefront:"), "short")).toBeNull()
  })
  it("no request headers: no IP", () => {
    expect(attributableClientIp({ headers: undefined } as any, {})).toBeNull()
  })
})

describe("review fixes: owner not locked out, fail closed, attempt counted first", () => {
  it("after others filled an address's daily cap, a connection that verified it before may still ask", async () => {
    const { markVerifiedFrom } = require("../email-code-limits")
    const c = container(), a = addr("cap")
    for (let i = 0; i < EMAIL_CODE_LIMITS.perAddressPerDay; i++) await emailCodeSendCheck(c, "cust", a, `198.18.0.${i}`, {})
    await expect(emailCodeSendCheck(c, "cust", a, "198.18.1.1", {})).rejects.toMatchObject({ details: { reason: "address_daily_limit" } })
    await markVerifiedFrom(c, "cust", a, "198.18.1.2")
    await expect(emailCodeSendCheck(c, "cust", a, "198.18.1.2", {})).resolves.toBeUndefined()
    // (The once-a-day platform alert for this is asserted in "per address per day from all IPs".)
  })
  it("with the shared cache (Redis) failing, limits and the monthly budget fail closed (503) and alert", async () => {
    {
      const base = container()
      const down = { get: async () => { throw new Error("ECONNREFUSED") }, set: async () => { throw new Error("ECONNREFUSED") }, invalidate: async () => undefined }
      const c = { logger: base.logger, resolve: (k: string) => (k === "cache" ? down : base.resolve(k)) }
      await expect(emailCodeSendCheck(c, "cust", addr("redis"), "198.18.2.1", {})).rejects.toMatchObject({ code: "unavailable", details: { reason: "email_temporarily_unavailable" } })
      expect(c.logger.warn).toHaveBeenCalledWith(expect.stringContaining("limit store unavailable"))
      const never: any = async () => { throw new Error("no provider call") }
      await expect(sendEmail(c, { to: "x@example.test", subject: "s", text: "t" }, { ...PROD, ...RESEND }, never)).rejects.toMatchObject({ details: { reason: "email_temporarily_unavailable" } })
    }
  })
  it("the attempt is recorded before the code is compared (a comparison that throws still uses an attempt)", async () => {
    await withEnv({ NODE_ENV: "test" }, async () => {
      const c = container(), a = addr("order")
      await startEmailSignIn(c, a, "en", null, "cust", "192.0.2.12")
      const code = String(c.logger.info.mock.calls.at(-1)[0]).match(/code=(\d{6})/)![1]
      const exploding: any = { toString() { throw new Error("comparison failed") } }
      await expect(consumeEmailCode(c, a, exploding, "cust", "192.0.2.12")).rejects.toThrow("comparison failed")
      const wrong = code === "000000" ? "000001" : "000000"
      // Second attempt: 3 left, so the throwing comparison above was counted.
      await expect(consumeEmailCode(c, a, wrong, "cust", "192.0.2.12")).rejects.toMatchObject({ details: { reason: "invalid_code", attempts_left: 3 } })
    })
  })
})

describe("email budget period", () => {
  const { budgetPeriod } = require("../email-budget")
  it("follows the configured billing day", () => {
    expect(budgetPeriod(new Date("2026-12-10T00:00:00Z"), {})).toBe("2026-12-01")
    expect(budgetPeriod(new Date("2026-12-10T00:00:00Z"), { SEDRA_EMAIL_BILLING_DAY: "15" })).toBe("2026-11-15")
    expect(budgetPeriod(new Date("2026-01-03T00:00:00Z"), { SEDRA_EMAIL_BILLING_DAY: "15" })).toBe("2025-12-15")
    expect(budgetPeriod(new Date("2026-12-20T00:00:00Z"), { SEDRA_EMAIL_BILLING_DAY: "31" })).toBe("2026-12-01")
  })
})
