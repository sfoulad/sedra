/**
 * Merchant phone verification through Core-sent SMS (ADR 0018, owner decision 2026-11-30): /me/phone and merchant
 * phone sign-in use the same flow, limits and ONE global SMS budget as shopper phone sign-in; Firebase phone tokens
 * obtained by a client are accepted for fictional test numbers only. Firebase, App Check and reCAPTCHA are mocked.
 */
const verifyJwt = jest.fn()
jest.mock("../app-auth", () => ({
  ...jest.requireActual("../app-auth"),
  verifyJwt: (...a: any[]) => verifyJwt(...a),
}))
import { ONBOARDING_MODULE } from "../../../modules/onboarding"
import { memoryCounterStore, setCounterStoreForTests } from "../shopper-phone/counters"
import { setIdentityToolkitTransportForTests } from "../shopper-phone/identity-toolkit"
import { setAppCheckVerifierForTests } from "../shopper-phone/app-check"
import { phoneConfig, setFirebaseTokenVerifierForTests, startPhoneSignIn, verifyPhoneSignIn } from "../shopper-phone/flow"
import { PHONE_SMS_DEFAULTS, setPhoneSmsSnapshotForTests } from "../shopper-phone/settings"
import { setKeyLockdownForTests } from "../shopper-phone/key-probe"
import { phoneProviderStatus, verifyProof } from "../onboarding/phone"
import { GET as providersGET } from "../../../api/foulad/app/auth/providers/route"

const WEB = "1:123456789:web:abc"
const ENV = {
  NODE_ENV: "production", FIREBASE_WEB_API_KEY: "web-key", FIREBASE_PROJECT_ID: "proj", FIREBASE_PROJECT_NUMBER: "123456789", FIREBASE_AUTH_SERVER_API_KEY: "server-key",
  SEDRA_PHONE_RECAPTCHA_SITE_KEY: "site-key", FIREBASE_APP_CHECK_APP_IDS: WEB, SEDRA_PHONE_PRODUCTION: "1",
  SEDRA_PHONE_VERIFICATION: "1", CUSTOMER_PHONE_SIGNIN: "1", SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40),
}
const APP_CHECK = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.e30.sig`
const RECAPTCHA = { kind: "enterprise" as const, token: "t".repeat(30), assessment_token: "a".repeat(30), client: "web" as const }

function container(settings: Partial<typeof PHONE_SMS_DEFAULTS> = {}) {
  const rows: any[] = [{ id: "oset_1", key: "shopper_phone_sms", value: { value: { ...PHONE_SMS_DEFAULTS, sms_enabled: true, burst_limit: 100, ...settings } } }]
  const onboarding = { listOnboardingSettings: async (f: any) => rows.filter((r) => !f?.key || r.key === f.key), listOnboardingSettingRevisions: async () => [] }
  return { resolve: (k: string) => { if (k === ONBOARDING_MODULE) return onboarding; if (k === "logger") return { info() {}, warn() {}, error() {} }; throw new Error(`no ${k}`) } }
}
let sends = 0
let lastPhone = ""
const keep = { ...process.env }
beforeEach(() => {
  Object.assign(process.env, ENV)
  setCounterStoreForTests(memoryCounterStore())
  setAppCheckVerifierForTests(async () => ({ sub: WEB }))
  setFirebaseTokenVerifierForTests(async () => ({ subject: `fb-${lastPhone}`, phone: lastPhone }))
  sends = 0
  setKeyLockdownForTests(null)
  setIdentityToolkitTransportForTests(async (url, init) => {
    // The public-key lockdown probe (key-probe.ts): the web key's API restrictions exclude Identity Toolkit.
    if (init.headers["X-Goog-Api-Key"] !== "server-key") return { status: 403, json: async () => ({ error: { code: 403, message: "Requests to this API identitytoolkit method are blocked.", details: [{ reason: "API_KEY_SERVICE_BLOCKED" }] } }) }
    if (url.endsWith("/assessments")) return { status: 200, json: async () => ({ tokenProperties: { valid: true, action: "sedra_phone_start", hostname: "sedra.one" }, riskAnalysis: { score: 0.9 } }) }
    if (url.endsWith("accounts:signInWithPhoneNumber")) return { status: 200, json: async () => ({ idToken: `id-${Math.random()}` }) }
    sends++; lastPhone = JSON.parse(init.body).phoneNumber
    return { status: 200, json: async () => ({ sessionInfo: `s-${sends}` }) }
  })
})
afterEach(() => { process.env = { ...keep }; setPhoneSmsSnapshotForTests(null) })
const start = (c: any, phone: string, purpose: "shopper" | "merchant") => startPhoneSignIn(c, { phone, recaptcha: RECAPTCHA, purpose }, { ip: "203.0.113.1", appCheckHeader: APP_CHECK, env: ENV })

describe("merchant verification through Core-sent SMS", () => {
  it("provider sedra: Core sends the code, the merchant flow gets a proof for the number", async () => {
    const c = container()
    const { verification_id } = await start(c, "+97336007001", "merchant")
    const proof = await verifyProof(c, "sedra", { verification_id, code: "123456", app_check: APP_CHECK }, { userId: "usr_1", ip: "203.0.113.1" })
    expect(proof).toMatchObject({ provider: "sedra", phone_e164: "+97336007001", country: "BH", subject: "fb-+97336007001" })
  })
  it("ONE budget for every purpose: shopper and merchant sends share the daily limit", async () => {
    const c = container({ daily_limit: 3, per_ip_hour: 100, per_ip_day: 100 })
    await start(c, "+97336007002", "shopper")
    await start(c, "+97336007003", "merchant")
    await start(c, "+97336007004", "merchant")
    await expect(start(c, "+97336007005", "shopper")).rejects.toMatchObject({ details: { reason: "sms_daily_limit_reached" } })
    await expect(start(c, "+97336007006", "merchant")).rejects.toMatchObject({ details: { reason: "sms_daily_limit_reached" } })
    expect(sends).toBe(3)
  })
  it("a verification is accepted only for the purpose it was started for", async () => {
    const c = container()
    const m = await start(c, "+97336007007", "merchant")
    await expect(verifyPhoneSignIn(c, { verification_id: m.verification_id, code: "123456" }, { env: ENV, appCheckHeader: APP_CHECK })).rejects.toMatchObject({ details: { reason: "code_expired" } })
    const s = await start(c, "+97336007008", "shopper")
    await expect(verifyProof(c, "sedra", { verification_id: s.verification_id, code: "123456", app_check: APP_CHECK }, { userId: "usr_1", ip: null })).rejects.toMatchObject({ details: { reason: "code_expired" } })
  })
  it("merchant sending follows its own switch (SEDRA_PHONE_VERIFICATION)", async () => {
    const c = container()
    await expect(startPhoneSignIn(c, { phone: "+97336007009", recaptcha: RECAPTCHA, purpose: "merchant" }, { ip: "203.0.113.1", appCheckHeader: APP_CHECK, env: { ...ENV, SEDRA_PHONE_VERIFICATION: "" } })).rejects.toMatchObject({ details: { reason: "phone_unavailable" } })
  })
})

describe("client-obtained Firebase tokens", () => {
  const claims = (phone: string) => ({ sub: "fb", phone_number: phone, auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: "phone" } })
  it("a token for a real number is refused (phone_flow_required); a fictional test number still works", async () => {
    verifyJwt.mockResolvedValueOnce(claims("+97336007010"))
    await expect(verifyProof(container(), "firebase", { id_token: "x".repeat(40) }, { userId: "usr_1", ip: null })).rejects.toMatchObject({ details: { reason: "phone_flow_required" } })
    verifyJwt.mockResolvedValueOnce(claims("+12025550123"))
    await expect(verifyProof(container(), "firebase", { id_token: "y".repeat(40) }, { userId: "usr_2", ip: null })).resolves.toMatchObject({ phone_e164: "+12025550123" })
  })
})

describe("availability", () => {
  const on = { loaded_at: Date.now(), sms_enabled: true, daily_limit: 10, monthly_limit: 300, breaker_open_until: null }
  it("production only with Core-sent SMS activated (the client-token provider never makes it production)", () => {
    setPhoneSmsSnapshotForTests(on)
    // Merchant production also needs Core's proof that no public key can send SMS around it.
    expect(phoneProviderStatus().production).toBe(false)
    setKeyLockdownForTests("locked")
    expect(phoneProviderStatus()).toMatchObject({ production: true, providers: expect.arrayContaining(["sedra", "firebase"]) })
    setPhoneSmsSnapshotForTests({ ...on, sms_enabled: false })
    expect(phoneProviderStatus().production).toBe(false)
    setPhoneSmsSnapshotForTests(on)
    delete process.env.FIREBASE_AUTH_SERVER_API_KEY
    expect(phoneProviderStatus()).toMatchObject({ production: false })
    expect(phoneProviderStatus().providers).not.toContain("sedra")
  })
  it("readiness follows phoneMode(..., \"merchant\"): never production while sending would answer test_only", () => {
    setPhoneSmsSnapshotForTests(on)
    setKeyLockdownForTests("locked")
    expect(phoneProviderStatus().production).toBe(true)
    // Each of these keeps start in test_only, so readiness (and the "phone required" policy gate) must not say production.
    for (const [k, v] of [["SEDRA_STOREFRONT_IP_SECRET", "short"], ["SEDRA_PHONE_PRODUCTION", ""], ["SEDRA_PHONE_RECAPTCHA_SITE_KEY", ""], ["SEDRA_PHONE_VERIFICATION", ""]] as const) {
      const keep = process.env[k]
      process.env[k] = v
      expect([k, phoneProviderStatus().production]).toEqual([k, false])
      process.env[k] = keep
    }
    setPhoneSmsSnapshotForTests({ ...on, breaker_open_until: new Date(Date.now() + 60_000).toISOString() })
    expect(phoneProviderStatus().production).toBe(false)
    setPhoneSmsSnapshotForTests(null)
    expect(phoneProviderStatus().production).toBe(false)
  })
})

describe("iOS clients", () => {
  it("Core assesses an iOS token with the iOS site key, and refuses when that key is not configured", async () => {
    const bodies: any[] = []
    setIdentityToolkitTransportForTests(async (url, init) => {
      if (init.headers["X-Goog-Api-Key"] !== "server-key") return { status: 403, json: async () => ({ error: { details: [{ reason: "API_KEY_SERVICE_BLOCKED" }] } }) }
      if (url.endsWith("/assessments")) { bodies.push(JSON.parse(init.body)); return { status: 200, json: async () => ({ tokenProperties: { valid: true, action: "sedra_phone_start" }, riskAnalysis: { score: 0.9 } }) } }
      return { status: 200, json: async () => ({ sessionInfo: "s" }) }
    })
    const ios = { ...RECAPTCHA, client: "ios" as const }
    await startPhoneSignIn(container(), { phone: "+97336007020", recaptcha: ios, purpose: "merchant" }, { ip: "203.0.113.2", appCheckHeader: APP_CHECK, env: { ...ENV, SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY: "ios-key" } })
    expect(bodies[0].event.siteKey).toBe("ios-key")
    await expect(startPhoneSignIn(container(), { phone: "+97336007021", recaptcha: ios, purpose: "merchant" }, { ip: "203.0.113.3", appCheckHeader: APP_CHECK, env: ENV })).rejects.toMatchObject({ details: { reason: "provider_error" } })
  })
})

describe("merchant phone config and the providers route", () => {
  const WEB_ENV = { ...ENV, FIREBASE_WEB_API_KEY: "web-key", FIREBASE_WEB_APP_ID: WEB, FIREBASE_APP_CHECK_SITE_KEY: "ac-key" }
  it("merchant config: merchant status, reCAPTCHA site key and App Check web app values; no Firebase Auth config", async () => {
    const cfg: any = await phoneConfig(container(), { country: "BH" }, WEB_ENV, "merchant")
    expect(cfg.status).toBe("production")
    expect(cfg.recaptcha.site_key).toBe("site-key")
    expect(cfg.app_check.web).toEqual({ api_key: "web-key", app_id: WEB, project_id: "proj", site_key: "ac-key" })
    expect(JSON.stringify(cfg)).not.toMatch(/auth_domain|firebaseapp\.com/)
    expect((await phoneConfig(container(), { country: "BH" }, { ...WEB_ENV, SEDRA_PHONE_VERIFICATION: "" }, "merchant")).status).toBe("off")
    // The shopper contract (#80) is unchanged: no web block.
    expect((await phoneConfig(container(), { country: "BH" }, WEB_ENV) as any).app_check.web).toBeUndefined()
  })
  it("GET /sedra/app/auth/providers no longer returns phone.web; it names the Core endpoints", async () => {
    Object.assign(process.env, { FIREBASE_WEB_API_KEY: "web-key", FIREBASE_WEB_APP_ID: WEB, FIREBASE_APP_CHECK_SITE_KEY: "ac-key" })
    setPhoneSmsSnapshotForTests({ loaded_at: Date.now(), sms_enabled: true, daily_limit: 10, monthly_limit: 300, breaker_open_until: null })
    setKeyLockdownForTests("locked")
    let out: any
    const res: any = { status() { return res }, json(b: any) { out = b; return res }, setHeader() {}, header() { return res } }
    await providersGET({ scope: container(), headers: {}, query: {}, ip: "203.0.113.9", socket: {} } as any, res)
    expect(out.phone).toEqual({ available: true, production: true, config: "/sedra/app/auth/phone/config", start: "/sedra/app/auth/phone/start", verify: "/sedra/app/auth/phone/verify" })
    expect(out.phone.web).toBeUndefined()
  })
})
