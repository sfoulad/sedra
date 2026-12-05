/**
 * D15 slices 3 and 7 (ADR 0019): the owner's SMS plan (25 a day, 500 a month, Core-enforced, with 50/80/100% usage
 * thresholds), international numbers with the merchant's country as default, and the QA path on Firebase test numbers.
 * All behind SEDRA_CUSTOMER_AUTH_V2 (off: unchanged). No test reaches Firebase (same mocks as shopper-phone.unit.spec.ts).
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
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { defaultPhoneCountry, parseShopperPhone, supportedPhoneCountries } from "../shopper-phone/countries"
import { SMS_ALERT_PERCENTS, SMS_PLAN_DAILY_CAP, SMS_PLAN_MONTHLY, smsPlanUsage, thresholdAt } from "../shopper-phone/sms-cap"
import { merchantCountryOf } from "../shopper-phone/merchant-country"
import { TENANT_MODULE } from "../../../modules/tenant"
import { counters as countersOf, memoryCounterStore, setCounterStoreForTests } from "../shopper-phone/counters"
import { setIdentityToolkitTransportForTests } from "../shopper-phone/identity-toolkit"
import { setAppCheckVerifierForTests } from "../shopper-phone/app-check"
import { startPhoneSignIn } from "../shopper-phone/flow"
import { PHONE_SMS_DEFAULTS, loadPhoneSmsSettings, updatePhoneSmsSettings } from "../shopper-phone/settings"
import { adminUpdatePhoneSms, phoneSmsOverview } from "../shopper-phone/admin"
import { setKeyLockdownForTests } from "../shopper-phone/key-probe"

/* ---------------------------------------------------------------- fixtures */

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const savedFlag = process.env[FLAG]
const WEB_APP = "1:123456789:web:abc", IOS_APP = "1:123456789:ios:def"
const PUBLIC_KEY = "AIzaPublicWebKey0000000000"
const TEST_NUMBERS = "+12025550123,+12025550100,+12025550101,+12025550102"
const BASE = { NODE_ENV: "production", FIREBASE_WEB_API_KEY: PUBLIC_KEY, FIREBASE_TEST_PHONE_NUMBERS: TEST_NUMBERS, FIREBASE_PROJECT_ID: "proj", FIREBASE_PROJECT_NUMBER: "123456789", CUSTOMER_PHONE_SIGNIN: "1", FIREBASE_AUTH_SERVER_API_KEY: "server-key", SEDRA_PHONE_RECAPTCHA_SITE_KEY: "site-key", FIREBASE_APP_CHECK_APP_IDS: `${WEB_APP},${IOS_APP}`, SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40) }
const LIVE = { ...BASE, SEDRA_PHONE_PRODUCTION: "1" }
const CAPTCHA = { kind: "enterprise" as const, token: "recaptcha-enterprise-token", client: "web" as const, assessment_token: "recaptcha-assessment-token" }
const APP_CHECK = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k" })).toString("base64url")}.${Buffer.from("{}").toString("base64url")}.sig`

/** A container with an in-memory onboarding settings store; no cache or locking module (in-process fallbacks). */
function container(initial: Partial<typeof PHONE_SMS_DEFAULTS> | null = { sms_enabled: true }) {
  // The stored value is exactly what the test gives (no defaults merged in), so "unset" limits can be tested.
  const rows: any[] = initial ? [{ id: "oset_1", key: "shopper_phone_sms", value: { value: { ...initial } } }] : []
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
      if (k === TENANT_MODULE) return { retrieveTenant: async (id: string) => TENANTS[id] }
      if (k === ContainerRegistrationKeys.PG_CONNECTION) return { raw: async () => ({ rows: PROFILE_CC ? [{ cc: PROFILE_CC }] : [] }) }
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

const TENANTS: Record<string, any> = {}
let PROFILE_CC: string | null = null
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
  process.env[FLAG] = "0"
  PROFILE_CC = null
})
afterAll(() => { if (savedFlag === undefined) delete process.env[FLAG]; else process.env[FLAG] = savedFlag; setCounterStoreForTests(null); setAppCheckVerifierForTests(null); setIdentityToolkitTransportForTests(null) })


const ON = () => { process.env[FLAG] = "1" }
const OPEN = { sms_enabled: true, burst_limit: 100, per_phone_hour: 20 } as const

describe("the SMS plan cap applies whenever the switch is not off (#81 review)", () => {
  it('qa mode: the 25 a day and 500 a month plan is enforced on load and on update, exactly as with "1"', async () => {
    process.env[FLAG] = "qa"
    expect((await loadPhoneSmsSettings(container({ sms_enabled: true }))).settings).toMatchObject({ daily_limit: 25, monthly_limit: 500 })
    expect((await loadPhoneSmsSettings(container({ sms_enabled: true, daily_limit: 9000, monthly_limit: 250000 }))).settings).toMatchObject({ daily_limit: 25, monthly_limit: 500 })
    await expect(updatePhoneSmsSettings(container({ sms_enabled: true }), "admin", { daily_limit: 500 }, "x")).rejects.toMatchObject({ details: expect.objectContaining({ reason: "sms_cap_exceeded" }) })
  })
  it('"1", "qa" and unset (the default) cap; "0" and anything else do not', async () => {
    for (const v of ["1", "qa", undefined]) { if (v === undefined) delete process.env[FLAG]; else process.env[FLAG] = v; expect((await loadPhoneSmsSettings(container({ sms_enabled: true, daily_limit: 9000, monthly_limit: 250000 }))).settings.daily_limit).toBe(25) }
    for (const v of ["0", "true", "QA"]) { if (v === undefined) delete process.env[FLAG]; else process.env[FLAG] = v; expect((await loadPhoneSmsSettings(container({ sms_enabled: true, daily_limit: 9000, monthly_limit: 250000 }))).settings.daily_limit).toBe(9000) }
  })
})

describe("the owner's SMS plan: 25 a day, 500 a month, enforced by Core", () => {
  it("flag off: nothing changes (stored limits above the plan stay, defaults stay 10 and 300)", async () => {
    const c = container({ ...OPEN, daily_limit: 100, monthly_limit: 5000 })
    expect((await loadPhoneSmsSettings(c)).settings).toMatchObject({ daily_limit: 100, monthly_limit: 5000 })
    expect((await loadPhoneSmsSettings(container({ sms_enabled: true }))).settings).toMatchObject({ daily_limit: 10, monthly_limit: 300 })
    await expect(updatePhoneSmsSettings(c, "admin", { daily_limit: 500 }, "x")).resolves.toBeTruthy()
  })
  it("flag on: unset limits are the plan; stored limits above the plan are cut to it; lower ones stay", async () => {
    ON()
    expect((await loadPhoneSmsSettings(container({ sms_enabled: true }))).settings).toMatchObject({ daily_limit: 25, monthly_limit: 500 })
    expect((await loadPhoneSmsSettings(container({ sms_enabled: true, daily_limit: 9000, monthly_limit: 250000 }))).settings).toMatchObject({ daily_limit: 25, monthly_limit: 500 })
    expect((await loadPhoneSmsSettings(container({ sms_enabled: true, daily_limit: 5, monthly_limit: 100 }))).settings).toMatchObject({ daily_limit: 5, monthly_limit: 100 })
  })
  it("flag on: an administrator cannot raise the limits above the plan", async () => {
    ON()
    const c = container({ sms_enabled: true })
    await expect(updatePhoneSmsSettings(c, "admin", { daily_limit: 26 }, "x")).rejects.toMatchObject({ details: { reason: "sms_cap_exceeded", field: "daily_limit", max: 25 } })
    await expect(updatePhoneSmsSettings(c, "admin", { monthly_limit: 501 }, "x")).rejects.toMatchObject({ details: { reason: "sms_cap_exceeded", field: "monthly_limit", max: 500 } })
    await expect(updatePhoneSmsSettings(c, "admin", { daily_limit: 10, monthly_limit: 500 }, "x")).resolves.toMatchObject({ daily_limit: 10 })
  })
  it("flag on: the 26th SMS of the day is refused and never reaches Firebase, even with a stored limit of 10000", async () => {
    ON()
    const c = container({ ...OPEN, daily_limit: 10_000, monthly_limit: 300_000 }), fb = firebase()
    for (let i = 0; i < SMS_PLAN_DAILY_CAP; i++) await start(c, bh())
    await expect(start(c, bh())).rejects.toMatchObject({ code: "unavailable", details: { reason: "sms_daily_limit_reached" } })
    expect(fb.sends()).toHaveLength(25)
  })
  it("flag on: the existing per-number limits still apply on top of the plan", async () => {
    ON()
    const c = container({ sms_enabled: true, burst_limit: 100 })
    const n = bh()
    await start(c, n)
    await expect(start(c, n)).rejects.toMatchObject({ details: { reason: "resend_cooldown" } })
  })
  it("usage thresholds: 50%, 80% and 100% of 500 are recorded once each per month, and shown to the platform admin", async () => {
    ON()
    expect([...SMS_ALERT_PERCENTS].map((p) => thresholdAt(p))).toEqual([250, 400, 500])
    const c = container({ ...OPEN, daily_limit: 25, monthly_limit: 500 })
    firebase()
    const counters = countersOf()
    // 249 already sent this month: the next confirmed send reaches 250 (50%).
    const month = new Date().toISOString().slice(0, 7)
    await counters.reserve(c, [{ key: `g:m:${month}`, limit: null, windowEnd: new Date(Date.now() + 86_400_000) }])
    for (let i = 0; i < 248; i++) await counters.reserve(c, [{ key: `g:m:${month}`, limit: null, windowEnd: new Date(Date.now() + 86_400_000) }])
    await start(c, bh())
    expect(c.audits.filter((a: any) => a.capability === "platform.shopper_phone.usage_threshold").map((a: any) => a.input_redacted.percent)).toEqual([50])
    await start(c, bh())
    expect(c.audits.filter((a: any) => a.capability === "platform.shopper_phone.usage_threshold")).toHaveLength(1) // once
    const view: any = await phoneSmsOverview(c, LIVE)
    expect(view.plan).toMatchObject({ plan_monthly: 500, plan_daily_cap: 25, sent: 251 })
    expect(view.plan.thresholds).toEqual([{ percent: 50, at: 250, reached: true }, { percent: 80, at: 400, reached: false }, { percent: 100, at: 500, reached: false }])
    expect(smsPlanUsage(500).thresholds.every((t) => t.reached)).toBe(true)
    expect(smsPlanUsage(250).percent).toBe(50)
  })
  it("flag off: no thresholds and no plan block in the admin view", async () => {
    const c = container({ ...OPEN })
    firebase()
    const view: any = await phoneSmsOverview(c, LIVE)
    expect(view.plan).toBeUndefined()
  })
})

describe("international numbers", () => {
  it("flag off: the six GCC countries, unchanged; an extra country only when a platform admin lists it", () => {
    expect(supportedPhoneCountries().map((x) => x.iso2)).toEqual(["BH", "SA", "AE", "KW", "QA", "OM"])
    expect(() => parseShopperPhone("+44 7400 123456")).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "phone_country_not_supported" }) }))
    expect(parseShopperPhone("+44 7400 123456", null, {}, ["GB"])).toMatchObject({ e164: "+447400123456", country: "GB" })
  })
  it("flag on (owner correction 2026-12-04): all six GCC countries from launch, with their own prices; only non-GCC countries need the admin setting", () => {
    ON()
    expect(supportedPhoneCountries().map((x) => x.iso2)).toEqual(["BH", "SA", "AE", "KW", "QA", "OM"])
    expect(parseShopperPhone("+973 3600 0001")).toMatchObject({ country: "BH", e164: "+97336000001" })
    expect(parseShopperPhone("+966 50 123 4567")).toMatchObject({ country: "SA", e164: "+966501234567" })
    for (const raw of ["+971 50 123 4567", "+965 5012 3456", "+974 3312 3456", "+968 9212 3456"]) expect(() => parseShopperPhone(raw)).not.toThrow()
    expect(supportedPhoneCountries().find((x) => x.iso2 === "SA")).toMatchObject({ dial_code: "+966", price_usd: 0.18 })
    // Non-GCC: refused by default, enabled only by the administrator (top-of-range estimate). A GCC code in extra_countries is a no-op.
    expect(() => parseShopperPhone("+44 7400 123456")).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "phone_country_not_supported", supported: ["BH", "SA", "AE", "KW", "QA", "OM"] }) }))
    expect(supportedPhoneCountries(["SA", "GB", "BH"]).map((x) => x.iso2)).toEqual(["BH", "SA", "AE", "KW", "QA", "OM", "GB"])
    expect(parseShopperPhone("07400 123456", "GB", {}, ["GB"]).e164).toBe("+447400123456")
  })
  it("a start for a GCC number sends under v2 (no setting needed); a non-GCC country is refused before anything is sent unless enabled", async () => {
    ON()
    const fb = firebase()
    await expect(start(container({ ...OPEN }), "+966501234567")).resolves.toBeTruthy()
    await expect(start(container({ ...OPEN }), "+447400123456")).rejects.toMatchObject({ details: { reason: "phone_country_not_supported" } })
    expect(fb.calls.filter((x) => x.path === "accounts:sendVerificationCode")).toHaveLength(1) // only the Saudi number
    await expect(start(container({ ...OPEN, extra_countries: ["GB"] }), "+447400123456")).resolves.toBeTruthy()
    expect(fb.sends()).toHaveLength(2)
  })
  it("owner condition 2026-12-04: the settings save refuses the US and every NANP (+1) country (phone_country_not_allowed), in every mode; other countries still save", async () => {
    for (const mode of ["off", "on"]) {
      if (mode === "on") ON()
      const c = container({ sms_enabled: true })
      for (const list of [["US"], ["GB", "CA"], ["PR"], ["JM", "DO"], ["BS"]]) {
        await expect(updatePhoneSmsSettings(c, "admin", { extra_countries: list }, "x")).rejects.toMatchObject({ code: "invalid_input", details: expect.objectContaining({ reason: "phone_country_not_allowed" }) })
      }
      await expect(updatePhoneSmsSettings(c, "admin", { extra_countries: ["GB", "FR"] }, "x")).resolves.toMatchObject({ extra_countries: ["GB", "FR"] })
    }
  })
  it("owner condition 2026-12-04: parsing ignores a stored US or NANP entry; a real +1 number is refused before anything is sent; the fictional 555-01XX path is unchanged", async () => {
    for (const on of [false, true]) {
      if (on) ON()
      expect(supportedPhoneCountries(["US", "CA", "GB"]).map((x) => x.iso2)).toEqual(["BH", "SA", "AE", "KW", "QA", "OM", "GB"])
      expect(() => parseShopperPhone("+1 415 555 2671", null, {}, ["US"])).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "phone_country_not_supported" }) }))
      expect(() => parseShopperPhone("(415) 555-2671", "US", {}, ["US"])).toThrow()
      expect(() => parseShopperPhone("+1 416 555 2671", null, {}, ["CA"])).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "phone_country_not_supported" }) }))
    }
    const fb = firebase()
    await expect(start(container({ ...OPEN, extra_countries: ["US"] }), "+14155552671")).rejects.toMatchObject({ details: { reason: "phone_country_not_supported" } })
    expect(fb.sends()).toHaveLength(0)
    // The fictional QA number, when configured, still parses (it sends no SMS).
    expect(parseShopperPhone("+16505550123", null, { FIREBASE_TEST_PHONE_NUMBERS: "+16505550123" })).toMatchObject({ test_number: true })
  })
  it("the default country: the shopper's choice, then the MERCHANT's country, then region, locale, Bahrain", () => {
    expect(defaultPhoneCountry({ merchant: "SA", region: "AE", locale: "ar-KW" })).toBe("SA")
    expect(defaultPhoneCountry({ country: "KW", merchant: "SA" })).toBe("KW")
    ON()
    expect(defaultPhoneCountry({ merchant: "SA", region: "AE", locale: "ar-KW" })).toBe("SA") // GCC countries are all enabled under v2
    expect(defaultPhoneCountry({ merchant: "SA" }, ["SA"])).toBe("SA")
    process.env[FLAG] = "0"
    expect(defaultPhoneCountry({ merchant: "GB" })).toBe("BH") // not enabled: falls through
    expect(defaultPhoneCountry({ merchant: "GB" }, ["GB"])).toBe("GB")
    expect(defaultPhoneCountry({})).toBe("BH")
  })
  it("the merchant's country comes from the business, server-side: settings.country, verified identity, time zone, currency", async () => {
    const c = container()
    TENANTS.t1 = { id: "t1", settings: { country: "sa" }, timezone: "Asia/Bahrain", default_currency_code: "bhd" }
    TENANTS.t2 = { id: "t2", settings: null, timezone: "Asia/Bahrain", default_currency_code: "bhd" }
    TENANTS.t3 = { id: "t3", settings: {}, timezone: "UTC", default_currency_code: "aed" }
    TENANTS.t4 = { id: "t4", settings: {}, timezone: "UTC", default_currency_code: "usd" }
    expect(await merchantCountryOf(c, "t1")).toBe("SA")
    PROFILE_CC = "KW"
    expect(await merchantCountryOf(c, "t2")).toBe("KW")
    PROFILE_CC = null
    expect(await merchantCountryOf(c, "t2")).toBe("BH")
    expect(await merchantCountryOf(c, "t3")).toBe("AE")
    expect(await merchantCountryOf(c, "t4")).toBeNull()
    expect(await merchantCountryOf(c, null)).toBeNull()
    expect(await merchantCountryOf(c, "missing")).toBeNull()
  })
})
