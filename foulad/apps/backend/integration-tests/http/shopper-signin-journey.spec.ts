import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import jwt from "jsonwebtoken"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { pgCounterStore, setCounterStoreForTests } from "../../src/lib/foulad/shopper-phone/counters"
import { setIdentityToolkitTransportForTests } from "../../src/lib/foulad/shopper-phone/identity-toolkit"
import { setAppCheckVerifierForTests } from "../../src/lib/foulad/shopper-phone/app-check"
import { setFirebaseTokenVerifierForTests } from "../../src/lib/foulad/shopper-phone/flow"
import { updatePhoneSmsSettings } from "../../src/lib/foulad/shopper-phone/settings"

jest.setTimeout(240 * 1000)

/**
 * Shopper registration and sign-in, end to end over HTTP and Postgres, under the DEFAULT customer policy (sign-in first:
 * SEDRA_CUSTOMER_AUTH_V2 unset means on since 2026-12-05; shopper-phone.spec.ts pins the pre-v2 opt-out instead). Firebase
 * Identity Toolkit, reCAPTCHA and App Check are replaced by fakes; no SMS is sent and nothing leaves the process.
 *
 * Proves the journey a first-time shopper takes: a guest is refused at checkout; the phone code flow registers a new account
 * (App Check required, a forged App Check refused, a wrong code refused with no token); the same number signs in again to the
 * SAME account while another number gets another account; the phone session reads the account, edits the profile and
 * is accepted by the cart-completion guard that refused the guest; the session refreshes; email-code sign-in stays closed.
 */
const LIVE = { NODE_ENV: "production", FIREBASE_WEB_API_KEY: "public-web-key", FIREBASE_PROJECT_ID: "proj", FIREBASE_PROJECT_NUMBER: "123456789", CUSTOMER_PHONE_SIGNIN: "1", FIREBASE_AUTH_SERVER_API_KEY: "server-key", SEDRA_PHONE_PRODUCTION: "1", SEDRA_PHONE_RECAPTCHA_SITE_KEY: "site-key", FIREBASE_APP_CHECK_APP_IDS: "1:123456789:web:abc", SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40) }
const RECAPTCHA = { token: "recaptcha-token-xxxxxxxx", assessment_token: "recaptcha-assessment-xxxxxxxx" }
const APP_CHECK = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.e30.sig`
const GOOD_CODE = "123456"

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    let sends = 0
    let appCheckValid = true
    let lastPhone = ""
    const keep = { ...process.env }
    const sessions = new Map<string, { token: string; customer_id: string }>()
    const pk = { headers: { "x-publishable-api-key": "" }, validateStatus: () => true }
    let regionId = ""

    beforeAll(() => {
      setCounterStoreForTests(pgCounterStore)
      setAppCheckVerifierForTests(async () => { if (!appCheckValid) throw new Error("forged"); return { sub: "1:123456789:web:abc" } })
      setIdentityToolkitTransportForTests(async (url, init) => {
        if (init.headers["X-Goog-Api-Key"] !== "server-key") return { status: 403, json: async () => ({ error: { code: 403, message: "Requests to this API identitytoolkit method are blocked.", status: "PERMISSION_DENIED", details: [{ reason: "API_KEY_SERVICE_BLOCKED" }] } }) }
        if (url.endsWith("/assessments")) return { status: 200, json: async () => ({ tokenProperties: { valid: true, action: "sedra_phone_start", hostname: "sedra.one" }, riskAnalysis: { score: 0.9 } }) }
        if (url.endsWith("accounts:signInWithPhoneNumber")) {
          const body = JSON.parse(init.body)
          if (body.code !== GOOD_CODE) return { status: 400, json: async () => ({ error: { message: "INVALID_CODE" } }) }
          return { status: 200, json: async () => ({ idToken: `fb-token-${Math.random()}`, phoneNumber: lastPhone }) }
        }
        sends++
        return { status: 200, json: async () => ({ sessionInfo: `s-${sends}-${JSON.parse(init.body).phoneNumber}` }) }
      })
      setFirebaseTokenVerifierForTests(async () => ({ subject: `fb-${lastPhone}`, phone: lastPhone }))
    })
    afterAll(() => { setCounterStoreForTests(null); setAppCheckVerifierForTests(null); setIdentityToolkitTransportForTests(null); setFirebaseTokenVerifierForTests(null) })

    beforeEach(async () => {
      delete process.env.SEDRA_CUSTOMER_AUTH_V2 // the default: sign-in first
      Object.assign(process.env, LIVE, { NODE_ENV: "test", SEDRA_PHONE_APP_CHECK: "required" })
      appCheckValid = true
      const c = getContainer()
      await updatePhoneSmsSettings(c, "it-admin", { sms_enabled: true, daily_limit: 25, monthly_limit: 100, burst_limit: 100, unattributed_per_hour: 100, assessments_per_day: 100, assessments_unattributed_per_day: 50, per_ip_hour: 100, per_ip_day: 1000, assessments_per_ip_hour: 100, assessments_per_ip_day: 1000 }, "it")
      sessions.clear() // the runner resets the database after every test: tenant, key and accounts are per test
      {
        const t = await provisionTenant(c, { handle: "shopper-journey", name: "Shopper Journey", settings: { test_business: true } })
        const apiKeys = c.resolve(Modules.API_KEY) as any
        const keyRow = await apiKeys.retrieveApiKey(t.publishable_key as string).catch(() => null)
        pk.headers["x-publishable-api-key"] = (keyRow?.token ?? t.publishable_key) as string
        regionId = t.region_id as string
      }
    })
    afterEach(() => { process.env = { ...keep } })

    const headers = (token?: string, appCheck: string | null = APP_CHECK) => ({ headers: { ...(appCheck ? { "x-firebase-appcheck": appCheck } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), "x-publishable-api-key": pk.headers["x-publishable-api-key"] }, validateStatus: () => true })
    const start = (phone: string, appCheck: string | null = APP_CHECK) => {
      lastPhone = phone
      return api.post("/sedra/customer/auth/phone/start", { phone, recaptcha: RECAPTCHA }, headers(undefined, appCheck))
    }
    // The per-number resend cooldown is real (and asserted below); a journey that signs the same number in again lets it lapse.
    const lapseCooldown = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update foulad_sms_counter set window_end = now() - interval '1 second' where key like '%:cool:%'`)
    // The start and verify routes carry a per-minute route limit per IP: a number signs in once per run (the second sign-in of the same number is its own test).
    const signInOnce = async (phone: string) => { if (!sessions.has(phone)) sessions.set(phone, await signIn(phone)); return sessions.get(phone)! }
    const signIn = async (phone: string) => {
      await lapseCooldown()
      const s = await start(phone)
      expect([s.status, JSON.stringify(s.data?.error ?? null).slice(0, 200)]).toEqual([200, "null"])
      const v = await api.post("/sedra/customer/auth/phone/verify", { verification_id: s.data.verification_id, code: GOOD_CODE }, headers())
      expect(v.status).toBe(200)
      return v.data as { token: string; customer_id: string; outcome?: string }
    }

    it("a guest is refused at checkout; this is what sends the shopper to sign in", async () => {
      const cart = await api.post("/store/carts", { region_id: regionId, email: "guest@sedra-it.invalid" }, pk)
      expect(cart.status).toBe(200)
      const r = await api.post(`/store/carts/${cart.data.cart.id}/complete`, {}, pk)
      expect(r.status).toBe(401)
      expect(r.data.error.details.reason).toBe("sign_in_required")
    })

    it("App Check is required to start a phone sign-in, and a forged App Check is refused, before any SMS is requested", async () => {
      const before = sends
      const none = await start("+97336006001", null)
      expect(none.status).toBe(401)
      expect(none.data.error.details.reason).toBe("app_check_required")
      appCheckValid = false
      const forged = await start("+97336006001")
      expect(forged.status).toBe(401)
      expect(forged.data.error.details.reason).toBe("app_check_invalid")
      expect(sends).toBe(before)
    })

    it("registration: a new number creates one account and a phone session; a wrong code gives no token and creates nothing", async () => {
      const phone = "+97336006002"
      const s = await start(phone)
      expect(s.status).toBe(200)
      const again = await start(phone)
      expect(again.status).toBe(429)
      expect(again.data.error.details.reason).toBe("resend_cooldown")
      const wrong = await api.post("/sedra/customer/auth/phone/verify", { verification_id: s.data.verification_id, code: "000000" }, headers())
      expect(wrong.status).toBeGreaterThanOrEqual(400)
      expect(wrong.status).toBeLessThan(500)
      expect(wrong.data.token).toBeUndefined()
      const c = getContainer()
      const before = await c.resolve(Modules.AUTH).listProviderIdentities({ provider: "sedra_phone", entity_id: phone }, { take: 1 })
      expect(before).toHaveLength(0)
      const ok = await signIn(phone)
      expect(ok.customer_id).toMatch(/^cus_/)
      expect(jwt.decode(ok.token)).toMatchObject({ actor_id: ok.customer_id, sedra_amr: "phone" })
      const after = await c.resolve(Modules.AUTH).listProviderIdentities({ provider: "sedra_phone", entity_id: phone }, { take: 5 })
      expect(after).toHaveLength(1)
    })

    it("sign-in: the same number returns to the same account, another number gets another account", async () => {
      const a1 = await signIn("+97336006003")
      const a2 = await signIn("+97336006003")
      const b = await signIn("+97336006004")
      expect(a2.customer_id).toBe(a1.customer_id)
      expect(b.customer_id).not.toBe(a1.customer_id)
    })

    it("the phone session reads and edits its account, is not another shopper's data, passes the checkout guard, refreshes, and email-code sign-in stays closed", async () => {
      const me = await signInOnce("+97336006005")
      const other = await signInOnce("+97336006004")
      const profile = await api.get("/sedra/customer/account/profile", headers(me.token))
      expect(profile.status).toBe(200)
      const upd = await api.post("/sedra/customer/account/profile", { first_name: "Sara", last_name: "Journey" }, headers(me.token))
      expect(upd.status).toBe(200)
      const again = await api.get("/sedra/customer/account/profile", headers(me.token))
      expect(again.data.first_name ?? again.data.profile?.first_name).toBe("Sara")
      const theirs = await api.get("/sedra/customer/account/profile", headers(other.token))
      expect(theirs.data.first_name ?? theirs.data.profile?.first_name).not.toBe("Sara")
      const anon = await api.get("/sedra/customer/account/profile", headers(undefined))
      expect(anon.status).toBe(401)

      // Same sessions, no new code requests: the start route allows 10 per minute per address, and the runner resets
      // the database after every test, so the rest of the signed-in journey runs in this test.
      // Signed in, the cart-completion guard that refused the guest lets the shopper through (the refusal is about the payment, not the identity).
      const cart = await api.post("/store/carts", { region_id: regionId }, headers(me.token))
      if (cart.status !== 200) throw new Error(`cart ${cart.status} ${JSON.stringify(cart.data).slice(0, 300)}`)
      const r = await api.post(`/store/carts/${cart.data.cart.id}/complete`, {}, headers(me.token))
      expect(r.data?.error?.details?.reason).not.toBe("sign_in_required")
      expect(r.data?.error?.details?.reason).not.toBe("sign_in_unavailable")

      // Receipt email: the new account's placeholder address is not one. The cart is asked for a real address first.
      const id = cart.data.cart.id
      const required = async (res: Promise<any>) => { const x = await res; expect([x.status, x.data?.code]).toEqual([400, "checkout_email_required"]) }
      const placeholder = cart.data.cart.email as string
      expect(placeholder).toMatch(/@customers\.sedra\.invalid$/)
      await required(api.post(`/store/carts/${id}/complete`, {}, headers(me.token)))
      const pc = await api.post("/store/payment-collections", { cart_id: id }, headers(me.token))
      expect(pc.status).toBe(200)
      await required(api.post(`/store/payment-collections/${pc.data.payment_collection.id}/payment-sessions`, { provider_id: "pp_sedra_sandbox" }, headers(me.token)))
      await required(api.post(`/store/carts/${id}`, { email: placeholder.toUpperCase() }, headers(me.token)))
      await required(api.post("/store/carts", { region_id: regionId, email: placeholder }, headers(me.token)))
      const set = await api.post(`/store/carts/${id}`, { email: "sara.journey@example.com" }, headers(me.token))
      expect([set.status, set.data.cart.email]).toEqual([200, "sara.journey@example.com"])
      const after = await api.post(`/store/carts/${id}/complete`, {}, headers(me.token))
      expect(after.data?.code).not.toBe("checkout_email_required")

      // The session refreshes and keeps its sign-in method; customer email-code sign-in stays closed.
      const rf = await api.post("/auth/token/refresh", {}, headers(me.token))
      if (rf.status !== 200) throw new Error(`refresh ${rf.status} ${JSON.stringify(rf.data).slice(0, 300)}`)
      expect(jwt.decode(rf.data.token)).toMatchObject({ actor_id: me.customer_id, sedra_amr: "phone" })
      const email = await api.post("/sedra/customer/auth/email/start", { email: "shopper-journey@example.com" }, headers())
      expect(email.status).toBe(403)
      expect(email.data.error.details.reason).toBe("customer_sign_in_method_retired")
    })
  },
})
