/**
 * Shopper phone sign-in through Core (ADR 0018, lane PH1). No test reaches Firebase: Identity Toolkit, App Check
 * and Firebase token verification are mocked, and the counters use the in-memory store with the Postgres store's
 * semantics (atomicity under real concurrency is proven on Postgres in integration-tests/http/shopper-phone.spec.ts).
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
import { customerAuthStatus, productionSignInMethods } from "../customer-auth-status"
import { requireRecentCustomerSignIn, signInWithProviderToken } from "../customer-auth"
import { PHONE_COUNTRIES, defaultPhoneCountry, parseShopperPhone, smsLocale } from "../shopper-phone/countries"
import { memoryCounterStore, setCounterStoreForTests } from "../shopper-phone/counters"
import { setIdentityToolkitTransportForTests } from "../shopper-phone/identity-toolkit"
import { setAppCheckVerifierForTests } from "../shopper-phone/app-check"
import { phoneClientIp, phoneMode, startPhoneSignIn, verifyPhoneSignIn } from "../shopper-phone/flow"
import { PHONE_SMS_DEFAULTS, loadPhoneSmsSettings, setPhoneSmsSnapshotForTests, updatePhoneSmsSettings } from "../shopper-phone/settings"
import { adminUpdatePhoneSms, phoneSmsOverview } from "../shopper-phone/admin"
import { ensureKeyLockdown, keyLockdown, setKeyLockdownForTests } from "../shopper-phone/key-probe"
import { probePublicKey } from "../shopper-phone/identity-toolkit"
import { gatewayIpSignature } from "../client-ip"
import { createHmac } from "crypto"

/* ---------------------------------------------------------------- fixtures */

const WEB_APP = "1:123456789:web:abc", IOS_APP = "1:123456789:ios:def"
const PUBLIC_KEY = "AIzaPublicWebKey0000000000"
const TEST_NUMBERS = "+12025550123,+12025550100,+12025550101,+12025550102"
const BASE = { NODE_ENV: "production", FIREBASE_WEB_API_KEY: PUBLIC_KEY, FIREBASE_TEST_PHONE_NUMBERS: TEST_NUMBERS, FIREBASE_PROJECT_ID: "proj", FIREBASE_PROJECT_NUMBER: "123456789", CUSTOMER_PHONE_SIGNIN: "1", FIREBASE_AUTH_SERVER_API_KEY: "server-key", SEDRA_PHONE_RECAPTCHA_SITE_KEY: "site-key", FIREBASE_APP_CHECK_APP_IDS: `${WEB_APP},${IOS_APP}`, SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40) }
const LIVE = { ...BASE, SEDRA_PHONE_PRODUCTION: "1" }
const CAPTCHA = { kind: "enterprise" as const, token: "recaptcha-enterprise-token", client: "web" as const, assessment_token: "recaptcha-assessment-token" }
const APP_CHECK = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k" })).toString("base64url")}.${Buffer.from("{}").toString("base64url")}.sig`

/** A container with an in-memory onboarding settings store; no cache or locking module (in-process fallbacks). */
function container(initial: Partial<typeof PHONE_SMS_DEFAULTS> | null = { sms_enabled: true }) {
  const rows: any[] = initial ? [{ id: "oset_1", key: "shopper_phone_sms", value: { value: { ...PHONE_SMS_DEFAULTS, ...initial } } }] : []
  const revisions: any[] = []
  const audits: any[] = []
  const onboarding = {
    listOnboardingSettings: async (f: any) => rows.filter((r) => !f?.key || r.key === f.key),
    createOnboardingSettings: async (d: any) => { const r = { id: `oset_${rows.length + 1}`, ...d }; rows.push(r); return r },
    updateOnboardingSettings: async (d: any) => { Object.assign(rows.find((r) => r.id === d.id), d) },
    createOnboardingSettingRevisions: async (d: any) => { revisions.push(d) },
    listOnboardingSettingRevisions: async () => revisions,
  }
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  return {
    rows, revisions, audits,
    resolve: (k: string) => {
      if (k === ONBOARDING_MODULE) return onboarding
      if (k === "logger") return logger
      if (k === "foulad_agent_governance") return { createAuditLogs: async (a: any) => { audits.push(a) } }
      throw new Error(`no ${k} in unit tests`)
    },
  }
}

/** Mocked Google APIs (Identity Toolkit and reCAPTCHA Enterprise): records every call; answers per path. */
const GOOD_ASSESSMENT = { tokenProperties: { valid: true, action: "sedra_phone_start", hostname: "sedra.one" }, riskAnalysis: { score: 0.9 } }
/** Google's answer when an API key's API restrictions exclude Identity Toolkit (owner checklist step 10). */
const KEY_BLOCKED = { status: 403, json: { error: { code: 403, message: "Requests to this API identitytoolkit method google.cloud.identitytoolkit.v1.AuthenticationService.SendVerificationCode are blocked.", status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_SERVICE_BLOCKED" }] } } }
function firebase(opts: { send?: (body: any) => { status: number; json: any }; signIn?: (body: any) => { status: number; json: any }; assess?: (body: any) => { status: number; json: any }; probe?: () => { status: number; json: any } } = {}) {
  const calls: { path: string; url: string; headers: Record<string, string>; body: any }[] = []
  const probes: any[] = []
  setIdentityToolkitTransportForTests(async (url, init) => {
    const path = url.split("/v1/")[1].split("?")[0]
    const body = JSON.parse(init.body)
    // The public-key lockdown probe (key-probe.ts): recorded separately, answered "blocked" unless a test says otherwise.
    if (init.headers["X-Goog-Api-Key"] !== "server-key") {
      probes.push({ path, key: init.headers["X-Goog-Api-Key"], body })
      const r = opts.probe?.() ?? KEY_BLOCKED
      return { status: r.status, json: async () => r.json }
    }
    calls.push({ path, url, headers: init.headers, body })
    const r = path.endsWith("/assessments")
      ? (opts.assess?.(body) ?? { status: 200, json: GOOD_ASSESSMENT })
      : path === "accounts:sendVerificationCode"
      ? (opts.send?.(body) ?? { status: 200, json: { sessionInfo: `session-${calls.length}` } })
      : (opts.signIn?.(body) ?? { status: 200, json: { idToken: `firebase-id-token-${++tokens}`, phoneNumber: "+97336000001" } })
    return { status: r.status, json: async () => r.json }
  })
  return { calls, probes, sends: () => calls.filter((c) => c.path === "accounts:sendVerificationCode"), assessments: () => calls.filter((c) => c.path.endsWith("/assessments")) }
}

let seq = 0
let tokens = 0
const ip = () => `198.51.100.${++seq % 250}`
const bh = () => `+9733600${String(1000 + (++seq % 9000)).padStart(4, "0")}`
const start = (c: any, phone: string, env: any = LIVE, extra: any = {}) => {
  const { ip: forcedIp, recaptcha, ...input } = extra
  return startPhoneSignIn(c, { phone, recaptcha: recaptcha ?? CAPTCHA, locale: "ar", ...input }, { ip: forcedIp === undefined ? ip() : forcedIp, appCheckHeader: APP_CHECK, env })
}

beforeEach(() => {
  setCounterStoreForTests(memoryCounterStore())
  setAppCheckVerifierForTests(async () => ({ sub: WEB_APP, aud: ["projects/123456789"] }))
  verifyJwt.mockReset()
  phoneSignIn.mockReset()
  setKeyLockdownForTests(null)
  firebase()
})
afterAll(() => { setCounterStoreForTests(null); setAppCheckVerifierForTests(null); setIdentityToolkitTransportForTests(null) })

/* ---------------------------------------------------------------- countries and locale */

describe("country allowlist and country selection", () => {
  it("accepts mobile numbers of the six countries, in E.164", () => {
    for (const [raw, iso] of [["+973 3600 0001", "BH"], ["+966 50 123 4567", "SA"], ["+971 50 123 4567", "AE"], ["+965 5012 3456", "KW"], ["+974 3312 3456", "QA"], ["+968 9212 3456", "OM"]] as const) {
      expect(parseShopperPhone(raw)).toMatchObject({ country: iso, test_number: false })
    }
    expect(PHONE_COUNTRIES.map((c) => c.iso2).sort()).toEqual(["AE", "BH", "KW", "OM", "QA", "SA"])
  })
  it("refuses every other country with phone_country_not_supported, before anything is sent", async () => {
    for (const raw of ["+1 650 253 0000", "+44 7911 123456", "+20 100 123 4567", "+91 98765 43210", "+962 7 9012 3456"]) {
      expect(() => parseShopperPhone(raw)).toThrow(expect.objectContaining({ code: "invalid_input", details: expect.objectContaining({ reason: "phone_country_not_supported" }) }))
    }
    const fb = firebase()
    await expect(start(container(), "+447911123456")).rejects.toMatchObject({ details: { reason: "phone_country_not_supported" } })
    expect(fb.calls).toHaveLength(0)
  })
  it("reads a local number with the selected country; refuses invalid and non-mobile numbers", () => {
    expect(parseShopperPhone("36000001", "BH").e164).toBe("+97336000001")
    expect(parseShopperPhone("0501234567", "SA").e164).toBe("+966501234567")
    expect(() => parseShopperPhone("12", "BH")).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "invalid_phone" }) }))
    expect(() => parseShopperPhone("+973 1753 0000")).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "not_a_mobile_number" }) }))
  })
  it("fictional Firebase test numbers (+1 NXX 555-01XX) are accepted only when configured, and marked as test numbers", () => {
    expect(parseShopperPhone("+1 202 555 0123", null, LIVE)).toEqual({ e164: "+12025550123", country: "US", test_number: true })
    // Not configured in Firebase: a send would be a real SMS, outside the budget. Refused before anything is sent.
    expect(() => parseShopperPhone("+1 202 555 0177", null, LIVE)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "test_number_not_configured" }) }))
    expect(() => parseShopperPhone("+1 202 555 0123", null, { ...LIVE, FIREBASE_TEST_PHONE_NUMBERS: "" })).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "test_number_not_configured" }) }))
  })
  it("preselects the country: explicit, storefront region, device locale, Accept-Language, else Bahrain", () => {
    expect(defaultPhoneCountry({ country: "kw", region: "SA", locale: "ar-AE" })).toBe("KW")
    expect(defaultPhoneCountry({ country: "US", region: "sa" })).toBe("SA")
    expect(defaultPhoneCountry({ locale: "ar-AE" })).toBe("AE")
    expect(defaultPhoneCountry({ acceptLanguage: "en-GB,en;q=0.9,ar-QA;q=0.8" })).toBe("QA")
    expect(defaultPhoneCountry({ locale: "en-US", acceptLanguage: "fr-FR" })).toBe("BH")
  })
  it("SMS language follows the shopper's locale (X-Firebase-Locale)", async () => {
    expect(smsLocale("ar-BH")).toBe("ar")
    expect(smsLocale("en")).toBe("en")
    const fb = firebase()
    await start(container(), bh(), LIVE, { locale: "ar-SA" })
    expect(fb.sends()[0].headers["X-Firebase-Locale"]).toBe("ar")
    await start(container(), bh(), LIVE, { locale: "en-GB" })
    expect(fb.sends()[1].headers["X-Firebase-Locale"]).toBe("en")
  })
})

/* ---------------------------------------------------------------- availability */

describe("availability: off, test_only or production (production SMS off by default)", () => {
  it("ships off: SMS disabled, 10 a day, 300 a month", () => {
    expect(PHONE_SMS_DEFAULTS).toMatchObject({ sms_enabled: false, daily_limit: 10, monthly_limit: 300 })
  })
  it("production needs the owner's flag, the server key, the admin's activation, limits above zero and a closed breaker", () => {
    const on = { sms_enabled: true, daily_limit: 10, monthly_limit: 300 }, closed = { open_until: null }
    setKeyLockdownForTests("locked", LIVE)
    expect(phoneMode(LIVE, on, closed)).toEqual({ mode: "production", reasons: [] })
    expect(phoneMode(BASE, on, closed)).toEqual({ mode: "test_only", reasons: ["production_flag_off"] })
    expect(phoneMode({ ...LIVE, SEDRA_PHONE_RECAPTCHA_SITE_KEY: "" }, on, closed).reasons).toEqual(["recaptcha_not_configured"])
    expect(phoneMode(LIVE, { ...on, sms_enabled: false }, closed).reasons).toEqual(["sms_disabled_by_admin"])
    expect(phoneMode(LIVE, { ...on, daily_limit: 0 }, closed).reasons).toEqual(["daily_limit_zero"])
    expect(phoneMode(LIVE, { ...on, monthly_limit: 0 }, closed).reasons).toEqual(["monthly_limit_zero"])
    expect(phoneMode(LIVE, on, { open_until: new Date(Date.now() + 60_000).toISOString() }).reasons).toEqual(["circuit_breaker_open"])
    expect(phoneMode({ ...LIVE, FIREBASE_AUTH_SERVER_API_KEY: "" }, on, closed)).toEqual({ mode: "off", reasons: ["server_key_missing"] })
    expect(phoneMode({ ...LIVE, CUSTOMER_PHONE_SIGNIN: "" }, on, closed).mode).toBe("off")
  })
  it("Core's reported availability (providers, checkout) follows the same rule and fails closed until loaded", () => {
    const on = { loaded_at: Date.now(), sms_enabled: true, daily_limit: 10, monthly_limit: 300, breaker_open_until: null }
    setKeyLockdownForTests("locked", LIVE)
    expect(customerAuthStatus(LIVE, null).phone).toMatchObject({ production: false, status: "test_only", reason: "sms_not_activated" })
    expect(customerAuthStatus(LIVE, { ...on, sms_enabled: false }).phone.production).toBe(false)
    expect(customerAuthStatus(LIVE, { ...on, daily_limit: 0 }).phone.production).toBe(false)
    expect(customerAuthStatus(LIVE, { ...on, breaker_open_until: new Date(Date.now() + 60_000).toISOString() }).phone.production).toBe(false)
    expect(customerAuthStatus({ ...LIVE, FIREBASE_AUTH_SERVER_API_KEY: "" }, on).phone.production).toBe(false)
    expect(customerAuthStatus(BASE, on).phone).toMatchObject({ production: false, reason: "test_numbers_only" })
    expect(customerAuthStatus(LIVE, on).phone).toMatchObject({ production: true, status: "production" })
    expect(productionSignInMethods(LIVE, on).phone).toBe(true)
    expect(productionSignInMethods(LIVE, null).phone).toBe(false)
  })
  it("test_only: a real number is refused and nothing is sent; a fictional test number still works", async () => {
    const fb = firebase()
    await expect(start(container({ sms_enabled: false }), bh())).rejects.toMatchObject({ code: "unavailable", details: { reason: "phone_test_only" } })
    await expect(start(container(), bh(), BASE)).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
    expect(fb.calls).toHaveLength(0)
    await expect(start(container({ sms_enabled: false }), "+12025550123")).resolves.toMatchObject({ country: "US" })
    expect(fb.sends()).toHaveLength(1)
  })
  it("off: everything refused", async () => {
    await expect(start(container(), bh(), { ...LIVE, CUSTOMER_PHONE_SIGNIN: "" })).rejects.toMatchObject({ details: { reason: "phone_unavailable" } })
  })
})

/* ---------------------------------------------------------------- limits */

describe("spending controls and abuse limits (nothing is sent once a limit is reached)", () => {
  it("daily limit: the 11th SMS of the day is refused and never reaches Firebase", async () => {
    const c = container({ sms_enabled: true, daily_limit: 10, burst_limit: 100 }), fb = firebase()
    for (let i = 0; i < 10; i++) await start(c, bh())
    await expect(start(c, bh())).rejects.toMatchObject({ code: "unavailable", details: { reason: "sms_daily_limit_reached" } })
    expect(fb.sends()).toHaveLength(10)
  })
  it("monthly limit", async () => {
    const c = container({ sms_enabled: true, daily_limit: 10, monthly_limit: 3, burst_limit: 100 }), fb = firebase()
    for (let i = 0; i < 3; i++) await start(c, bh())
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "sms_monthly_limit_reached" } })
    expect(fb.sends()).toHaveLength(3)
  })
  it("lowering a limit takes effect on the next send (settings read fresh)", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100 })
    await start(c, bh()); await start(c, bh())
    await updatePhoneSmsSettings(c, "admin", { daily_limit: 2 }, "lower")
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "sms_daily_limit_reached" } })
    await updatePhoneSmsSettings(c, "admin", { sms_enabled: false }, "stop")
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
  })
  it("resend cooldown per number", async () => {
    const c = container(), n = bh()
    await start(c, n)
    await expect(start(c, n)).rejects.toMatchObject({ code: "rate_limited", details: { reason: "resend_cooldown", retry_after_ms: 60_000 } })
  })
  it("per number per hour (several IPs)", async () => {
    const c = container({ sms_enabled: true, per_phone_hour: 2, resend_cooldown_s: 30, burst_limit: 100 }), n = bh()
    const store = memoryCounterStore(); setCounterStoreForTests(store)
    await start(c, n)
    for (const k of store.rows.keys()) if (k.includes(":cool:")) store.rows.delete(k) // cooldown elapsed
    await start(c, n)
    for (const k of store.rows.keys()) if (k.includes(":cool:")) store.rows.delete(k)
    await expect(start(c, n)).rejects.toMatchObject({ details: { reason: "phone_rate_limited" } })
  })
  it("per IP per hour (many numbers from one address)", async () => {
    const c = container({ sms_enabled: true, per_ip_hour: 3, burst_limit: 100 })
    for (let i = 0; i < 3; i++) await start(c, bh(), LIVE, { ip: "203.0.113.9" })
    await expect(start(c, bh(), LIVE, { ip: "203.0.113.9" })).rejects.toMatchObject({ details: { reason: "ip_rate_limited" } })
    await expect(start(c, bh(), LIVE, { ip: "203.0.113.10" })).resolves.toBeTruthy()
  })
  it("requests without a verified client IP share ONE tight bucket (3 an hour by default)", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100 })
    for (let i = 0; i < 3; i++) await start(c, bh(), LIVE, { ip: null })
    await expect(start(c, bh(), LIVE, { ip: null })).rejects.toMatchObject({ code: "rate_limited", details: { reason: "ip_rate_limited" } })
    await expect(start(c, bh(), LIVE, { ip: "203.0.113.20" })).resolves.toBeTruthy() // a verified IP has its own bucket
  })
  it("junk reCAPTCHA: 20 parallel starts send nothing, spend no budget and never open the breaker", async () => {
    const c = container({ sms_enabled: true, burst_limit: 3, daily_limit: 5, per_ip_hour: 100, per_ip_day: 100 })
    const store = memoryCounterStore(); setCounterStoreForTests(store)
    const fb = firebase({ assess: () => ({ status: 200, json: { tokenProperties: { valid: false, invalidReason: "MALFORMED" } } }) })
    const r = await Promise.allSettled(Array.from({ length: 20 }, () => start(c, bh())))
    expect(r.every((x) => x.status === "rejected" && (x.reason as any).details.reason === "captcha_failed")).toBe(true)
    expect(fb.sends()).toHaveLength(0)
    expect([...store.rows.keys()].filter((k) => k.startsWith("g:"))).toEqual([])
    const { breaker } = await loadPhoneSmsSettings(c)
    expect(breaker.open_until).toBeNull()
    // A low score, a wrong action or a foreign hostname are refused the same way.
    for (const json of [{ ...GOOD_ASSESSMENT, riskAnalysis: { score: 0.1 } }, { ...GOOD_ASSESSMENT, tokenProperties: { ...GOOD_ASSESSMENT.tokenProperties, action: "sendVerificationCode" } }, { ...GOOD_ASSESSMENT, tokenProperties: { ...GOOD_ASSESSMENT.tokenProperties, hostname: "evil.example" } }]) {
      firebase({ assess: () => ({ status: 200, json }) })
      await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    }
    // No assessment token at all.
    await expect(start(c, bh(), LIVE, { recaptcha: { ...CAPTCHA, assessment_token: undefined } })).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
  })
  it("Firebase refusing the captcha (no SMS) neither counts towards the burst nor spends budget", async () => {
    const c = container({ sms_enabled: true, burst_limit: 2, daily_limit: 2, per_ip_hour: 100, per_ip_day: 100 })
    firebase({ send: () => ({ status: 400, json: { error: { message: "CAPTCHA_CHECK_FAILED" } } }) })
    for (let i = 0; i < 6; i++) await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    firebase()
    await expect(start(c, bh())).resolves.toBeTruthy()
    await expect(start(c, bh())).resolves.toBeTruthy()
    expect((await loadPhoneSmsSettings(c)).breaker.open_until).toBeNull()
  })
  it("the burst window slides: the previous 10-minute bucket still counts", async () => {
    const c = container({ sms_enabled: true, burst_limit: 2, daily_limit: 100, per_ip_hour: 100, per_ip_day: 100 })
    const store = memoryCounterStore(); setCounterStoreForTests(store)
    // Pin the clock to 1 minute into a bucket: the previous bucket's weight is 0.9. Unpinned, a run in the last
    // ~24 s of a bucket weighted it below the limit and the test failed at random.
    const i = Math.floor(Date.now() / 600_000)
    const now = jest.spyOn(Date, "now").mockReturnValue(i * 600_000 + 60_000)
    try {
      store.rows.set(`g:burst:${i - 1}`, { n: 50, end: Date.now() + 600_000 }) // a burst just before this bucket
      await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "phone_sms_paused" } })
    } finally { now.mockRestore() }
  })
  it("junk reCAPTCHA gives the shared unattributed SMS slot back, but every assessment counts (billed) and is capped per source", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100, unattributed_per_hour: 3, assessments_unattributed_per_hour: 6 })
    firebase({ assess: () => ({ status: 200, json: { tokenProperties: { valid: false } } }) })
    for (let i = 0; i < 4; i++) await expect(start(c, bh(), LIVE, { ip: null })).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    const fb = firebase()
    // The SMS slots came back: legitimate shoppers can still get a code...
    for (let i = 0; i < 2; i++) await expect(start(c, bh(), LIVE, { ip: null })).resolves.toBeTruthy()
    // ...but the unattributed assessment budget (6 an hour) is spent by the 4 junk and 2 good assessments.
    await expect(start(c, bh(), LIVE, { ip: null })).rejects.toMatchObject({ details: { reason: "ip_rate_limited" } })
    expect(fb.sends()).toHaveLength(2)
  })
  it("failed assessments are never given back: the platform's daily and monthly assessment caps hold", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100, per_ip_hour: 100, per_ip_day: 100, assessments_per_day: 5, assessments_per_month: 9000 })
    const fb = firebase({ assess: () => ({ status: 200, json: { tokenProperties: { valid: false } } }) })
    for (let i = 0; i < 5; i++) await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "sms_daily_limit_reached" } })
    expect(fb.assessments()).toHaveLength(5)
    setCounterStoreForTests(memoryCounterStore()) // a fresh month
    const c2 = container({ sms_enabled: true, burst_limit: 100, per_ip_hour: 100, per_ip_day: 100, assessments_per_day: 50, assessments_per_month: 2 })
    firebase({ assess: () => ({ status: 500, json: {} }) })
    for (let i = 0; i < 2; i++) await expect(start(c2, bh())).rejects.toMatchObject({ details: { reason: "provider_error" } })
    await expect(start(c2, bh())).rejects.toMatchObject({ details: { reason: "sms_daily_limit_reached" } })
  })
  it("junk without a verified IP uses only its own share of the daily assessment cap; verified shoppers keep the rest", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100, daily_limit: 100, monthly_limit: 300, per_ip_hour: 100, per_ip_day: 100, unattributed_per_hour: 200, assessments_per_day: 10, assessments_unattributed_per_hour: 1000, assessments_unattributed_per_day: 4 })
    firebase({ assess: () => ({ status: 200, json: { tokenProperties: { valid: false } } }) })
    for (let i = 0; i < 4; i++) await expect(start(c, bh(), LIVE, { ip: null })).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    const fb = firebase()
    await expect(start(c, bh(), LIVE, { ip: null })).rejects.toMatchObject({ details: { reason: "ip_rate_limited" } }) // its share is used up
    for (let i = 0; i < 6; i++) await expect(start(c, bh())).resolves.toBeTruthy() // the other 6 of the 10 stay available
    expect(fb.assessments()).toHaveLength(6)
    await expect(updatePhoneSmsSettings(c, "admin", { assessments_unattributed_per_day: 6 }, "too large")).rejects.toMatchObject({ details: { reason: "unattributed_share_too_large" } })
  })
  it("settings saved before the unattributed share existed still get at most half of a lowered daily cap", async () => {
    // A stored value without assessments_unattributed_per_day (saved before 81da8e8d) and a lowered daily cap.
    const rows = [{ id: "oset_1", key: "shopper_phone_sms", value: { value: { sms_enabled: true, assessments_per_day: 100 } } }]
    const legacy = { resolve: (k: string) => { if (k === ONBOARDING_MODULE) return { listOnboardingSettings: async (f: any) => rows.filter((r) => !f?.key || r.key === f.key), listOnboardingSettingRevisions: async () => [] }; if (k === "logger") return { info() {}, warn() {}, error() {} }; throw new Error(`no ${k}`) } }
    const { settings } = await loadPhoneSmsSettings(legacy)
    expect(settings.assessments_per_day).toBe(100)
    expect(settings.assessments_unattributed_per_day).toBe(50)
    rows[0].value.value = { sms_enabled: true, assessments_per_day: 40 } as any
    expect((await loadPhoneSmsSettings(legacy)).settings.assessments_unattributed_per_day).toBe(20)
    rows[0].value.value = { sms_enabled: true } as any                        // defaults: 60 of 300, unchanged
    expect((await loadPhoneSmsSettings(legacy)).settings.assessments_unattributed_per_day).toBe(60)
  })
  it("assessments per verified IP are durable counters (per hour), separate from the SMS slots", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100, per_ip_hour: 100, per_ip_day: 100, assessments_per_ip_hour: 3 })
    firebase({ assess: () => ({ status: 200, json: { tokenProperties: { valid: false } } }) })
    for (let i = 0; i < 3; i++) await expect(start(c, bh(), LIVE, { ip: "203.0.113.50" })).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    const fb = firebase()
    await expect(start(c, bh(), LIVE, { ip: "203.0.113.50" })).rejects.toMatchObject({ details: { reason: "ip_rate_limited" } })
    expect(fb.assessments()).toHaveLength(0)
    await expect(start(c, bh(), LIVE, { ip: "203.0.113.51" })).resolves.toBeTruthy()
  })
  it("junk requests cannot lock a victim's number out: per-number limits are reserved only after reCAPTCHA passes", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100, per_ip_hour: 100, per_ip_day: 100, per_phone_hour: 1, per_phone_day: 1 })
    const victim = bh()
    firebase({ assess: () => ({ status: 200, json: { tokenProperties: { valid: false } } }) })
    for (let i = 0; i < 10; i++) await expect(start(c, victim)).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    await expect(start(c, victim, LIVE, { recaptcha: { ...CAPTCHA, assessment_token: undefined } })).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    firebase()
    await expect(start(c, victim)).resolves.toBeTruthy() // no cooldown, no hourly or daily slot was taken by the junk
    await expect(start(c, victim)).rejects.toMatchObject({ details: { reason: "resend_cooldown" } })
  })
  it("an App Check-attested iOS app has its own bucket, separate from the unattributed one", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100, unattributed_per_hour: 1, attested_app_per_hour: 2 })
    await start(c, bh(), LIVE, { ip: null })
    await expect(start(c, bh(), LIVE, { ip: null })).rejects.toMatchObject({ details: { reason: "ip_rate_limited" } }) // web, unattributed: full
    setAppCheckVerifierForTests(async () => ({ sub: IOS_APP }))
    const ios = { ...CAPTCHA, client: "ios" as const }
    // iOS tokens are assessed with the iOS site key (merchant-phone-core-sms).
    const env = { ...LIVE, SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY: "ios-site-key" }
    await expect(start(c, bh(), env, { ip: null, recaptcha: ios })).resolves.toBeTruthy()
    await expect(start(c, bh(), env, { ip: null, recaptcha: ios })).resolves.toBeTruthy()
    await expect(start(c, bh(), env, { ip: null, recaptcha: ios })).rejects.toMatchObject({ details: { reason: "ip_rate_limited" } })
  })
  it("production needs the storefront IP signing secret", () => {
    setKeyLockdownForTests("locked", LIVE)
    const on = { sms_enabled: true, daily_limit: 10, monthly_limit: 300 }
    expect(phoneMode({ ...LIVE, SEDRA_STOREFRONT_IP_SECRET: "" }, on, { open_until: null }).reasons).toEqual(["storefront_ip_secret_missing"])
    const snap = { loaded_at: Date.now(), sms_enabled: true, daily_limit: 10, monthly_limit: 300, breaker_open_until: null }
    expect(customerAuthStatus({ ...LIVE, SEDRA_STOREFRONT_IP_SECRET: "" }, snap).phone.production).toBe(false)
  })
  it("test numbers in production use their own scope and never spend the real budget", async () => {
    const c = container({ sms_enabled: true, daily_limit: 1, burst_limit: 100 })
    for (let i = 0; i < 3; i++) await start(c, `+1202555010${i}`)
    await expect(start(c, bh())).resolves.toBeTruthy() // the real budget of 1 is still free
  })
  it("a real number listed in FIREBASE_TEST_PHONE_NUMBERS is still a real number", async () => {
    const env = { ...BASE, FIREBASE_TEST_PHONE_NUMBERS: "+97336000099" }
    await expect(start(container({ sms_enabled: false }), "+97336000099", env)).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
  })
  it("circuit breaker: a burst pauses ALL sending and reports phone as not production until a platform admin resets it", async () => {
    const c = container({ sms_enabled: true, burst_limit: 3, daily_limit: 100, monthly_limit: 300 }), fb = firebase()
    for (let i = 0; i < 3; i++) await start(c, bh())
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "phone_sms_paused" } })
    expect(fb.sends()).toHaveLength(3)
    const { breaker } = await loadPhoneSmsSettings(c)
    expect(Date.parse(breaker.open_until!)).toBeGreaterThan(Date.now())
    expect(customerAuthStatus(LIVE).phone.production).toBe(false) // the snapshot was refreshed by the load
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "phone_sms_paused" } })
    expect(fb.sends()).toHaveLength(3)
  })
  it("a request Firebase refuses outright (no SMS) gives the spending budget back", async () => {
    const c = container({ sms_enabled: true, daily_limit: 1, burst_limit: 100 })
    firebase({ send: () => ({ status: 400, json: { error: { message: "CAPTCHA_CHECK_FAILED" } } }) })
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "captcha_failed" } })
    firebase()
    await expect(start(c, bh())).resolves.toBeTruthy() // the budget of 1 was not consumed by the refused request
  })
  it("an unknown provider failure keeps the budget spent (the SMS may have gone out)", async () => {
    const c = container({ sms_enabled: true, daily_limit: 1, burst_limit: 100 })
    firebase({ send: () => ({ status: 503, json: {} }) })
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "provider_error" } })
    firebase()
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "sms_daily_limit_reached" } })
  })
  it("a limit of 0 sends nothing", async () => {
    const fb = firebase()
    await expect(start(container({ sms_enabled: true, daily_limit: 0 }), bh())).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
    expect(fb.calls).toHaveLength(0)
  })
})

/* ---------------------------------------------------------------- App Check, reCAPTCHA, client IP */

describe("public-key lockdown: production only once no client key can send SMS around Core", () => {
  const on = { sms_enabled: true, daily_limit: 10, monthly_limit: 300 }, closed = { open_until: null }
  it("classifies the probe: only an API restriction is a proof; an invalid key, or a forgeable referrer or app restriction, is not", async () => {
    const answer = (status: number, json: any) => { setIdentityToolkitTransportForTests(async () => ({ status, json: async () => json })) }
    answer(KEY_BLOCKED.status, KEY_BLOCKED.json)
    expect((await probePublicKey("k")).result).toBe("blocked")
    // An invalid key proves nothing: Core's copy may be mistyped or stale while the real key is open.
    answer(400, { error: { code: 400, message: "API key not valid. Please pass a valid API key.", details: [{ reason: "API_KEY_INVALID" }] } })
    expect(await probePublicKey("k")).toEqual({ result: "not_proven", detail: "API_KEY_INVALID" })
    answer(403, { error: { code: 403, message: "Requests from referer <empty> are blocked.", details: [{ reason: "API_KEY_HTTP_REFERRER_BLOCKED" }] } })
    expect((await probePublicKey("k")).result).toBe("not_proven")
    answer(403, { error: { code: 403, message: "Requests from this iOS client application <empty> are blocked.", details: [{ reason: "API_KEY_IOS_APP_BLOCKED" }] } })
    expect((await probePublicKey("k")).result).toBe("not_proven")
    answer(400, { error: { code: 400, message: "MISSING_PHONE_NUMBER" } })
    expect(await probePublicKey("k")).toEqual({ result: "open", detail: "MISSING_PHONE_NUMBER" })
    setIdentityToolkitTransportForTests(async () => { throw new Error("offline") })
    expect((await probePublicKey("k")).result).toBe("unknown")
  })
  it("Guardian F10 (2026-12-04): 403 ACCESS_DENIED for identitytoolkit.googleapis.com (domain googleapis.com) is blocked; anything less is not", async () => {
    const answer = (status: number, json: any) => { setIdentityToolkitTransportForTests(async () => ({ status, json: async () => json })) }
    const info = (over: any = {}) => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_DENIED", domain: "googleapis.com", metadata: { service: "identitytoolkit.googleapis.com" }, ...over })
    const msg = { "@type": "type.googleapis.com/google.rpc.LocalizedMessage", locale: "en-US", message: "Permission denied on the service." }
    const body = (details: any[]) => ({ error: { code: 403, message: "Permission denied on the service.", status: "PERMISSION_DENIED", details } })
    // The exact payload Google answers after Identity Toolkit was removed from the key.
    answer(403, body([info(), msg]))
    expect(await probePublicKey("k")).toEqual({ result: "blocked", detail: "ACCESS_DENIED" })
    // Not all four conditions: a different service, a different domain, no metadata, a different status, a different reason.
    answer(403, body([info({ metadata: { service: "maps.googleapis.com" } }), msg]))
    expect((await probePublicKey("k")).result).toBe("unknown")
    answer(403, body([info({ domain: "example.com" }), msg]))
    expect((await probePublicKey("k")).result).toBe("unknown")
    answer(403, body([info({ metadata: undefined }), msg]))
    expect((await probePublicKey("k")).result).toBe("unknown")
    answer(401, body([info(), msg]))
    expect((await probePublicKey("k")).result).not.toBe("blocked")
    answer(403, body([info({ reason: "SOMETHING_ELSE" }), msg]))
    expect((await probePublicKey("k")).result).not.toBe("blocked")
    // The application restrictions stay not_proven, and Identity Toolkit's own answers stay open.
    for (const reason of ["API_KEY_HTTP_REFERRER_BLOCKED", "API_KEY_IOS_APP_BLOCKED", "API_KEY_ANDROID_APP_BLOCKED", "API_KEY_IP_ADDRESS_BLOCKED"]) {
      answer(403, { error: { code: 403, message: "blocked by an application restriction", details: [{ reason }] } })
      expect(await probePublicKey("k")).toEqual({ result: "not_proven", detail: reason })
    }
    answer(400, { error: { code: 400, message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] } })
    expect((await probePublicKey("k")).result).toBe("not_proven")
    answer(400, { error: { code: 400, message: "MISSING_PHONE_NUMBER" } })
    expect((await probePublicKey("k")).result).toBe("open")
  })
  it("the probe never asks for an SMS: empty body with the public key, no phone number", async () => {
    const fb = firebase()
    await ensureKeyLockdown(LIVE, true)
    expect(fb.probes).toEqual([{ path: "accounts:sendVerificationCode", key: PUBLIC_KEY, body: {} }])
    expect(fb.calls).toHaveLength(0)
  })
  it("every configured public key must be blocked; none configured, unknown or stale fails closed", async () => {
    firebase()
    expect(phoneMode(LIVE, on, closed, await ensureKeyLockdown(LIVE, true))).toEqual({ mode: "production", reasons: [] })
    firebase({ probe: () => ({ status: 400, json: { error: { message: "MISSING_PHONE_NUMBER" } } }) })
    expect(phoneMode(LIVE, on, closed, await ensureKeyLockdown(LIVE, true))).toEqual({ mode: "test_only", reasons: ["public_key_open"] })
    const twoKeys = { ...LIVE, FIREBASE_PUBLIC_API_KEYS: "AIzaIosKey00000000000000" }
    let n = 0
    firebase({ probe: () => (++n === 1 ? KEY_BLOCKED : { status: 403, json: { error: { message: "Requests from referer <empty> are blocked.", details: [{ reason: "API_KEY_HTTP_REFERRER_BLOCKED" }] } } }) })
    expect(phoneMode(twoKeys, on, closed, await ensureKeyLockdown(twoKeys, true)).reasons).toEqual(["public_key_not_proven"])
    const noKey = { ...LIVE, FIREBASE_WEB_API_KEY: "" }
    expect(phoneMode(noKey, on, closed, await ensureKeyLockdown(noKey)).reasons).toEqual(["public_key_not_configured"])
    setKeyLockdownForTests(null)
    expect(keyLockdown(LIVE).status).toBe("unknown") // nothing proven yet in this process
    expect(customerAuthStatus(LIVE, { loaded_at: Date.now(), sms_enabled: true, daily_limit: 10, monthly_limit: 300, breaker_open_until: null }).phone.production).toBe(false)
  })
  it("a real number is never sent to while a public key is open, and the admin view says why", async () => {
    const fb = firebase({ probe: () => ({ status: 400, json: { error: { message: "MISSING_PHONE_NUMBER" } } }) })
    const c = container()
    await expect(start(c, bh())).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
    expect(fb.sends()).toHaveLength(0)
    const view = await phoneSmsOverview(c, LIVE, true)
    expect(view.availability.reasons).toContain("public_key_open")
    expect(view.public_key_lockdown).toMatchObject({ status: "open", required_for_production: true, keys: [{ key: "AIza…0000", result: "open" }] })
    expect(JSON.stringify(view)).not.toContain(PUBLIC_KEY)
    const { warnings } = await adminUpdatePhoneSms(c, "admin", { sms_enabled: true }, "try", LIVE)
    expect(warnings).toContain("public_key_open")
  })
  it("merchant phone verification sends through Core (#81), so it no longer blocks production; the key proof still does", async () => {
    setKeyLockdownForTests("locked", LIVE)
    expect(phoneMode({ ...LIVE, SEDRA_PHONE_VERIFICATION: "1" }, on, closed).reasons).toEqual([])
    setKeyLockdownForTests("open", LIVE)
    expect(phoneMode({ ...LIVE, SEDRA_PHONE_VERIFICATION: "1" }, on, closed, undefined, "merchant").reasons).toEqual(["public_key_open"])
  })
})

describe("App Check, reCAPTCHA and the client IP", () => {
  it("App Check is required in production: no token, nothing sent", async () => {
    const fb = firebase()
    await expect(startPhoneSignIn(container(), { phone: bh(), recaptcha: CAPTCHA }, { ip: ip(), env: LIVE })).rejects.toMatchObject({ details: { reason: "app_check_required" } })
    expect(fb.calls).toHaveLength(0)
  })
  it("an invalid App Check token is refused; the verifier pins issuer and audience to the project number", async () => {
    const seen: any[] = []
    setAppCheckVerifierForTests(async (_t, jwks, opts) => { seen.push({ jwks, opts }); throw new Error("bad signature") })
    await expect(start(container(), bh())).rejects.toMatchObject({ details: { reason: "app_check_invalid" } })
    expect(seen[0]).toEqual({ jwks: "https://firebaseappcheck.googleapis.com/v1/jwks", opts: { issuer: "https://firebaseappcheck.googleapis.com/123456789", audience: "projects/123456789" } })
  })
  it("App Check: tokens of the web app and the iOS app (same project) pass; any other app id, or no allowlist, does not", async () => {
    for (const sub of [WEB_APP, IOS_APP]) {
      setAppCheckVerifierForTests(async () => ({ sub }))
      await expect(start(container(), bh())).resolves.toBeTruthy()
    }
    setAppCheckVerifierForTests(async () => ({ sub: "1:123456789:web:other" }))
    await expect(start(container(), bh())).rejects.toMatchObject({ details: { reason: "app_check_invalid" } })
    setAppCheckVerifierForTests(async () => ({ sub: WEB_APP }))
    await expect(start(container(), bh(), { ...LIVE, FIREBASE_APP_CHECK_APP_IDS: "" })).rejects.toMatchObject({ details: { reason: "app_check_not_configured" } })
  })
  it("Core forwards the App Check token and the reCAPTCHA Enterprise token to Firebase, with its own key in a header", async () => {
    const fb = firebase()
    await start(container(), "+97336000777")
    for (const call of fb.calls) {
      expect(call.headers["X-Goog-Api-Key"]).toBe("server-key")
      expect(call.url).not.toMatch(/[?&]key=/)
    }
    expect(fb.assessments()[0].body).toEqual({ event: { token: CAPTCHA.assessment_token, siteKey: "site-key", expectedAction: "sedra_phone_start" } })
    expect(fb.sends()[0]).toMatchObject({
      headers: { "X-Firebase-AppCheck": APP_CHECK },
      body: { phoneNumber: "+97336000777", captchaResponse: CAPTCHA.token, clientType: "CLIENT_TYPE_WEB", recaptchaVersion: "RECAPTCHA_ENTERPRISE" },
    })
  })
  it("client IP: only a signed IP counts (storefront or gateway); an unsigned Worker, a bare cf-worker header or a direct address does not", () => {
    const secret = "s".repeat(40), ts = String(Math.floor(Date.now() / 1000))
    const sig = createHmac("sha256", secret).update(`storefront:203.0.113.7.${ts}`).digest("base64url")
    const signed = { headers: { "x-sedra-client-ip": "203.0.113.7", "x-sedra-client-ip-ts": ts, "x-sedra-client-ip-sig": sig, "x-forwarded-for": "104.16.0.1" } }
    expect(phoneClientIp(signed, { SEDRA_STOREFRONT_IP_SECRET: secret })).toBe("203.0.113.7")
    expect(phoneClientIp(signed, { SEDRA_STOREFRONT_IP_SECRET: "t".repeat(40) })).toBeNull()
    const gw = { headers: { "x-sedra-client-ip": "203.0.113.9", "x-sedra-client-ip-ts": ts, "x-sedra-client-ip-sig": gatewayIpSignature(secret, "203.0.113.9", ts) } }
    expect(phoneClientIp(gw, { MCP_GATEWAY_SHARED_SECRET: secret })).toBe("203.0.113.9")
    expect(phoneClientIp({ headers: { "cf-worker": "x", "x-sedra-client-ip": "203.0.113.7", "x-forwarded-for": "104.16.0.1" } }, {})).toBeNull()
    expect(phoneClientIp({ headers: { "x-forwarded-for": "203.0.113.8" } }, {})).toBeNull()
  })
})

/* ---------------------------------------------------------------- verify */

describe("verify: attempts, expiry and the identity check", () => {
  const goodToken = () => verifyJwt.mockResolvedValue({ sub: "fb-uid-1", phone_number: "+97336000001", auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: "phone" } })
  // verifyFirebasePhone (customer-auth.ts) reads its configuration from process.env.
  const keep = { ...process.env }
  beforeEach(() => { Object.assign(process.env, LIVE); phoneSignIn.mockResolvedValue({ token: "t", token_type: "Bearer", customer_id: "cus_1", outcome: "signed_in" }) })
  afterEach(() => { process.env = { ...keep } })

  it("signs in with the right code; the verification is single-use", async () => {
    const c = container(); goodToken()
    const { verification_id } = await start(c, "+97336000001")
    await expect(verifyPhoneSignIn(c, { verification_id, code: "123456" }, { env: LIVE, appCheckHeader: APP_CHECK })).resolves.toMatchObject({ customer_id: "cus_1", provider: "phone" })
    expect(phoneSignIn.mock.calls[0][1]).toMatchObject({ e164: "+97336000001", firebase_uid: "fb-uid-1", test_number: false, production: true })
    await expect(verifyPhoneSignIn(c, { verification_id, code: "123456" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "code_expired" } })
  })
  it("5 attempts per code, then the code is gone", async () => {
    const c = container()
    firebase({ signIn: () => ({ status: 400, json: { error: { message: "INVALID_CODE" } } }) })
    const { verification_id } = await start(c, "+97336000002")
    for (let i = 0; i < 5; i++) await expect(verifyPhoneSignIn(c, { verification_id, code: "000000" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "invalid_code", attempts_left: 4 - i } })
    await expect(verifyPhoneSignIn(c, { verification_id, code: "000000" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "too_many_attempts" } })
    await expect(verifyPhoneSignIn(c, { verification_id, code: "000000" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "code_expired" } })
  })
  it("wrong codes per number per day, across verifications", async () => {
    const c = container({ sms_enabled: true, verify_failures_per_phone_day: 2, resend_cooldown_s: 30, burst_limit: 100 })
    const store = memoryCounterStore(); setCounterStoreForTests(store)
    firebase({ signIn: () => ({ status: 400, json: { error: { message: "INVALID_CODE" } } }) })
    const a = await start(c, "+97336000003")
    await expect(verifyPhoneSignIn(c, { verification_id: a.verification_id, code: "000000" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "invalid_code" } })
    await expect(verifyPhoneSignIn(c, { verification_id: a.verification_id, code: "000001" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "invalid_code" } })
    for (const k of store.rows.keys()) if (k.includes(":cool:")) store.rows.delete(k)
    const b = await start(c, "+97336000003")
    await expect(verifyPhoneSignIn(c, { verification_id: b.verification_id, code: "000002" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "too_many_attempts" } })
  })
  it("forwards the App Check token on verify too (Firebase enforcement covers signInWithPhoneNumber)", async () => {
    const c = container(), fb = firebase(); goodToken()
    const { verification_id } = await start(c, "+97336000001")
    await verifyPhoneSignIn(c, { verification_id, code: "123456" }, { env: LIVE, appCheckHeader: APP_CHECK })
    expect(fb.calls.find((x) => x.path === "accounts:signInWithPhoneNumber")!.headers["X-Firebase-AppCheck"]).toBe(APP_CHECK)
    const v2 = await start(c, "+97336000005")
    await expect(verifyPhoneSignIn(c, { verification_id: v2.verification_id, code: "123456" }, { env: LIVE })).rejects.toMatchObject({ details: { reason: "app_check_required" } })
  })
  it("the daily wrong-code cap is atomic: 12 parallel wrong guesses on fresh verifications, at most 2 reach Firebase", async () => {
    const c = container({ sms_enabled: true, verify_failures_per_phone_day: 2, resend_cooldown_s: 30, burst_limit: 100, per_phone_hour: 20, per_phone_day: 50, daily_limit: 100, per_ip_hour: 100, per_ip_day: 100 })
    const store = memoryCounterStore(); setCounterStoreForTests(store)
    const fb = firebase({ signIn: () => ({ status: 400, json: { error: { message: "INVALID_CODE" } } }) })
    const ids: string[] = []
    for (let i = 0; i < 12; i++) { for (const k of store.rows.keys()) if (k.includes(":cool:")) store.rows.delete(k); ids.push((await start(c, "+97336000006")).verification_id) }
    const r = await Promise.allSettled(ids.map((verification_id) => verifyPhoneSignIn(c, { verification_id, code: "000000" }, { env: LIVE, appCheckHeader: APP_CHECK })))
    expect(fb.calls.filter((x) => x.path === "accounts:signInWithPhoneNumber")).toHaveLength(2)
    expect(r.filter((x) => x.status === "rejected" && (x.reason as any).details.reason === "too_many_attempts")).toHaveLength(10)
  })
  it("refuses a Firebase token for another number", async () => {
    const c = container(); goodToken()
    const { verification_id } = await start(c, "+97336000004")
    await expect(verifyPhoneSignIn(c, { verification_id, code: "123456" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "phone_mismatch" } })
    expect(phoneSignIn).not.toHaveBeenCalled()
  })
  it("after phone_reassignment_check the same verification answers the person's choice without a new SMS", async () => {
    const c = container(), fb = firebase(); goodToken()
    const { verification_id } = await start(c, "+97336000001")
    phoneSignIn.mockRejectedValueOnce(Object.assign(new Error("check"), { details: { reason: "phone_reassignment_check" } }))
    await expect(verifyPhoneSignIn(c, { verification_id, code: "123456" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "phone_reassignment_check" } })
    await expect(verifyPhoneSignIn(c, { verification_id, choice: "new_account" }, { env: LIVE, appCheckHeader: APP_CHECK })).resolves.toMatchObject({ customer_id: "cus_1" })
    expect(phoneSignIn.mock.calls[1][2]).toMatchObject({ choice: "new_account" })
    expect(fb.sends()).toHaveLength(1)
    expect(fb.calls.filter((x) => x.path === "accounts:signInWithPhoneNumber")).toHaveLength(1)
  })
  it("a real-number verification started in production is refused if SMS was turned off meanwhile", async () => {
    const c = container(); goodToken()
    const { verification_id } = await start(c, "+97336000001")
    await updatePhoneSmsSettings(c, "admin", { sms_enabled: false }, "stop")
    await expect(verifyPhoneSignIn(c, { verification_id, code: "123456" }, { env: LIVE, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "phone_test_only" } })
  })
})

/* ---------------------------------------------------------------- bypass and linking preconditions */

describe("no bypass of Core's limits", () => {
  it("a Firebase token for a REAL number obtained directly from Firebase is never accepted", async () => {
    const keep = { ...process.env }
    try {
      Object.assign(process.env, LIVE)
      verifyJwt.mockResolvedValue({ sub: "fb-direct", phone_number: "+97336009999", auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: "phone" } })
      await expect(signInWithProviderToken(container() as any, "phone", "direct-token-aaaaaaaaaaaa")).rejects.toMatchObject({ code: "conflict", details: { reason: "phone_flow_required" } })
      expect(phoneSignIn).not.toHaveBeenCalled()
    } finally { process.env = keep }
  })
  it("a token for a real number listed in FIREBASE_TEST_PHONE_NUMBERS is refused too (fictional range only)", async () => {
    const keep = { ...process.env }
    try {
      Object.assign(process.env, LIVE, { FIREBASE_TEST_PHONE_NUMBERS: "+97336009998" })
      verifyJwt.mockResolvedValue({ sub: "fb-listed", phone_number: "+97336009998", auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: "phone" } })
      await expect(signInWithProviderToken(container() as any, "phone", "listed-token-aaaaaaaaaaa")).rejects.toMatchObject({ details: { reason: "phone_flow_required" } })
    } finally { process.env = keep }
  })
  it("a test-number token (no SMS) still signs in for QA, recorded as a test number", async () => {
    const keep = { ...process.env }
    try {
      Object.assign(process.env, LIVE)
      phoneSignIn.mockResolvedValue({ token: "t", token_type: "Bearer", customer_id: "cus_qa" })
      verifyJwt.mockResolvedValue({ sub: "fb-test", phone_number: "+12025550123", auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: "phone" } })
      await expect(signInWithProviderToken(container() as any, "phone", "test-token-aaaaaaaaaaaaa")).resolves.toMatchObject({ customer_id: "cus_qa", provider: "phone" })
      expect(phoneSignIn.mock.calls[0][1]).toMatchObject({ e164: "+12025550123", test_number: true, production: false })
    } finally { process.env = keep }
  })
  it("linking needs a recent sign-in (auth_time within 10 minutes)", () => {
    const tok = (authTime?: number) => `Bearer ${Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify(authTime ? { auth_time: authTime } : {})).toString("base64url")}.s`
    expect(() => requireRecentCustomerSignIn(tok(Math.floor(Date.now() / 1000) - 60))).not.toThrow()
    expect(() => requireRecentCustomerSignIn(tok(Math.floor(Date.now() / 1000) - 3600))).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "recent_auth_required" }) }))
    expect(() => requireRecentCustomerSignIn(tok())).toThrow(expect.objectContaining({ code: "forbidden" }))
  })
})

/* ---------------------------------------------------------------- admin view */

describe("platform-admin view", () => {
  it("usage per country with an ESTIMATED cost from the verified prices", async () => {
    const c = container({ sms_enabled: true, burst_limit: 100 })
    await start(c, "+97336000011"); await start(c, "+966501234567"); await start(c, "+966501234568")
    const o: any = await phoneSmsOverview(c, LIVE)
    expect(o.availability).toEqual({ status: "production", production: true, reasons: [] })
    expect(o.usage.day).toMatchObject({ sent: 3, limit: 10 })
    expect(o.usage.day.by_country.find((r: any) => r.country === "SA")).toEqual({ country: "SA", sent: 2, price_usd: 0.18, estimated_cost_usd: 0.36 })
    expect(o.estimated_cost).toMatchObject({ label: "estimate", currency: "USD", day_gross_usd: 0.4, prices_source: "https://cloud.google.com/identity-platform/pricing" })
  })
  it("activation: refused without Core's server key, warned without the owner's switch or the reCAPTCHA key", async () => {
    const c = container(null)
    await expect(adminUpdatePhoneSms(c, "admin", { sms_enabled: true }, "go", { ...BASE, FIREBASE_AUTH_SERVER_API_KEY: "" })).rejects.toMatchObject({ details: { reason: "server_key_missing" } })
    await expect(adminUpdatePhoneSms(c, "admin", { sms_enabled: true }, "go", { ...BASE, SEDRA_PHONE_RECAPTCHA_SITE_KEY: "" })).resolves.toMatchObject({ warnings: ["production_flag_off", "recaptcha_not_configured"] })
    await expect(adminUpdatePhoneSms(c, "admin", { sms_enabled: true }, "go", LIVE)).resolves.toMatchObject({ warnings: [], settings: { sms_enabled: true } })
  })
  it("settings are validated and every change is recorded", async () => {
    const c = container(null)
    await expect(updatePhoneSmsSettings(c, "admin", { daily_limit: 20, monthly_limit: 10 }, "x")).rejects.toMatchObject({ details: { reason: "daily_above_monthly" } })
    await expect(updatePhoneSmsSettings(c, "admin", { daily_limit: -1 } as any, "x")).rejects.toMatchObject({ code: "invalid_input" })
    await updatePhoneSmsSettings(c, "admin_1", { sms_enabled: true }, "owner approved")
    expect(c.revisions).toEqual([expect.objectContaining({ key: "shopper_phone_sms", changed_by: "admin_1", reason: "owner approved", previous: { value: null } })])
  })
})

afterEach(() => setPhoneSmsSnapshotForTests(null))

import { ipBucket } from "../shopper-phone/flow"

describe("ipBucket (per-source limits count an IPv6 /64, not one address)", () => {
  it("keeps IPv4 as is and maps IPv4-in-IPv6 to IPv4", () => {
    expect(ipBucket("203.0.113.7")).toBe("203.0.113.7")
    expect(ipBucket("::ffff:203.0.113.7")).toBe("203.0.113.7")
  })
  it("groups every address in one /64 into the same bucket", () => {
    const a = ipBucket("2001:db8:1:2::1")
    expect(ipBucket("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe(a)
    expect(ipBucket("2001:0DB8:0001:0002:0:0:0:9")).toBe(a)
    expect(ipBucket("[2001:db8:1:2::abcd]")).toBe(a)
  })
  it("separates different /64 networks", () => {
    expect(ipBucket("2001:db8:1:3::1")).not.toBe(ipBucket("2001:db8:1:2::1"))
    expect(ipBucket("2001:db8::1")).not.toBe(ipBucket("2001:db9::1"))
  })
  it("never throws on odd input", () => {
    expect(ipBucket("not-an-ip")).toBe("not-an-ip")
    expect(ipBucket("1:2:3")).toBe("1:2:3")
  })
})
