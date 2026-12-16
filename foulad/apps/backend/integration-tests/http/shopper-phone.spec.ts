import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { customerHasVerifiedPhone } from "../../src/lib/foulad/customer-auth"
import { pgCounterStore, setCounterStoreForTests, inSeconds } from "../../src/lib/foulad/shopper-phone/counters"
import { setIdentityToolkitTransportForTests } from "../../src/lib/foulad/shopper-phone/identity-toolkit"
import { setAppCheckVerifierForTests } from "../../src/lib/foulad/shopper-phone/app-check"
import { setFirebaseTokenVerifierForTests, startPhoneSignIn } from "../../src/lib/foulad/shopper-phone/flow"
import { mintCustomerToken, verifyEmailCode } from "../../src/lib/foulad/customer-auth"
import { exchangeHandoff, startHandoff } from "../../src/lib/foulad/customers"
import crypto from "crypto"
import jwt from "jsonwebtoken"
import { phoneSignIn, findPhoneMethod, PHONE_PROVIDER } from "../../src/lib/foulad/shopper-phone/identity"
import { updatePhoneSmsSettings } from "../../src/lib/foulad/shopper-phone/settings"
import { issueSession } from "../../src/lib/foulad/app-auth"

jest.setTimeout(180 * 1000)
// Written for the pre-v2 path (flag unset meant off). Sign-in-first is the default since 2026-12-05; pin the opt-out so this suite keeps testing what it tested.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

/**
 * Shopper phone sign-in on real Postgres (ADR 0018). Firebase is never called: Identity Toolkit and App Check are
 * mocked. Proves: atomic SMS limits under concurrency (the daily budget key on its own), the linking rules (no silent
 * merge, no duplicates or orphaned accounts, recycled numbers, order history kept), linking through the real token mint
 * over HTTP, the phone-session gate, and that the admin controls answer 401/403 to anyone but a platform administrator.
 */
const LIVE = { NODE_ENV: "production", FIREBASE_WEB_API_KEY: "public-web-key", FIREBASE_PROJECT_ID: "proj", FIREBASE_PROJECT_NUMBER: "123456789", CUSTOMER_PHONE_SIGNIN: "1", FIREBASE_AUTH_SERVER_API_KEY: "server-key", SEDRA_PHONE_PRODUCTION: "1", SEDRA_PHONE_RECAPTCHA_SITE_KEY: "site-key", FIREBASE_APP_CHECK_APP_IDS: "1:123456789:web:abc", SEDRA_STOREFRONT_IP_SECRET: "s".repeat(40) }
const RECAPTCHA = { kind: "enterprise" as const, token: "recaptcha-token-xxxxxxxx", assessment_token: "recaptcha-assessment-xxxxxxxx", client: "web" as const }
const APP_CHECK = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.e30.sig`
const proof = (e164: string, extra: any = {}) => ({ e164, country: "BH", firebase_uid: `fb-${e164}`, test_number: false, production: true, ...extra })

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    let sends = 0
    beforeAll(() => {
      setCounterStoreForTests(pgCounterStore)
      setAppCheckVerifierForTests(async () => ({ sub: "1:123456789:web:abc" }))
      setIdentityToolkitTransportForTests(async (url, init) => {
        // The public-key lockdown probe (key-probe.ts): the web key's API restrictions exclude Identity Toolkit.
        if (init.headers["X-Goog-Api-Key"] !== "server-key") return { status: 403, json: async () => ({ error: { code: 403, message: "Requests to this API identitytoolkit method are blocked.", status: "PERMISSION_DENIED", details: [{ reason: "API_KEY_SERVICE_BLOCKED" }] } }) }
        if (url.endsWith("/assessments")) return { status: 200, json: async () => ({ tokenProperties: { valid: true, action: "sedra_phone_start", hostname: "sedra.one" }, riskAnalysis: { score: 0.9 } }) }
        if (url.endsWith("accounts:signInWithPhoneNumber")) return { status: 200, json: async () => ({ idToken: `fb-token-${Date.now()}-${Math.random()}`, phoneNumber: JSON.parse(init.body).phoneNumber ?? null }) }
        sends++
        return { status: 200, json: async () => ({ sessionInfo: `s-${sends}-${JSON.parse(init.body).phoneNumber}` }) }
      })
      // Firebase token verification: the number is the one in the (mocked) sessionInfo.
      setFirebaseTokenVerifierForTests(async () => ({ subject: `fb-${lastPhone}`, phone: lastPhone }))
    })
    afterAll(() => { setAppCheckVerifierForTests(null); setIdentityToolkitTransportForTests(null); setFirebaseTokenVerifierForTests(null) })
    let lastPhone = ""

    describe("atomic SMS limits on Postgres", () => {
      it("40 parallel reservations of a limit of 1: exactly one passes", async () => {
        const c = getContainer()
        const r = await Promise.all(Array.from({ length: 40 }, () => pgCounterStore.reserve(c, [{ key: "it:one", limit: 1, windowEnd: inSeconds(60) }])))
        expect(r.filter((x) => x.ok)).toHaveLength(1)
        expect(await pgCounterStore.read(c, ["it:one"])).toEqual({ "it:one": 1 })
      })
      it("a refused multi-key reservation counts nothing (rolled back)", async () => {
        const c = getContainer()
        await pgCounterStore.reserve(c, [{ key: "it:full", limit: 1, windowEnd: inSeconds(60) }])
        const r = await pgCounterStore.reserve(c, [{ key: "it:a", limit: 5, windowEnd: inSeconds(60) }, { key: "it:full", limit: 1, windowEnd: inSeconds(60) }])
        expect(r).toEqual({ ok: false, key: "it:full" })
        expect(await pgCounterStore.read(c, ["it:a"])).toEqual({})
      })
      it("the daily budget key alone is atomic: 40 parallel reservations of g:d with a limit of 10, exactly 10 pass", async () => {
        const c = getContainer()
        const day = new Date().toISOString().slice(0, 10)
        const r = await Promise.all(Array.from({ length: 40 }, () => pgCounterStore.reserve(c, [{ key: `g:d:${day}`, limit: 10, windowEnd: inSeconds(3600) }])))
        expect(r.filter((x) => x.ok)).toHaveLength(10)
        expect(await pgCounterStore.read(c, [`g:d:${day}`])).toEqual({ [`g:d:${day}`]: 10 })
      })
      it("30 parallel sends with a daily limit of 10: exactly 10 SMS go to Firebase (g:d and g:m are the only shared keys)", async () => {
        const c = getContainer()
        await updatePhoneSmsSettings(c, "it-admin", { sms_enabled: true, daily_limit: 10, monthly_limit: 300, burst_limit: 1000, per_ip_hour: 100, per_ip_day: 100, assessments_per_day: 1000 }, "it")
        sends = 0
        const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) =>
          startPhoneSignIn(c, { phone: `+9733600${String(2000 + i)}`, recaptcha: RECAPTCHA }, { ip: `198.51.100.${i}`, appCheckHeader: APP_CHECK, env: LIVE })))
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10)
        for (const r of results.filter((r) => r.status === "rejected") as PromiseRejectedResult[]) expect(r.reason).toMatchObject({ details: { reason: "sms_daily_limit_reached" } })
        expect(sends).toBe(10)
      })
      it("two parallel sends to one number: the resend cooldown lets exactly one through", async () => {
        const c = getContainer()
        await updatePhoneSmsSettings(c, "it-admin", { sms_enabled: true, daily_limit: 100, monthly_limit: 300 }, "it")
        sends = 0
        const r = await Promise.allSettled([1, 2].map(() => startPhoneSignIn(c, { phone: "+97336003000", recaptcha: RECAPTCHA }, { ip: "203.0.113.50", appCheckHeader: APP_CHECK, env: LIVE })))
        expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1)
        expect(sends).toBe(1)
      })
    })

    describe("linking rules", () => {
      const R = { recycleAfterDays: 90 }
      const order = async (customerId: string) => {
        const [o] = await getContainer().resolve(Modules.ORDER).createOrders([{ email: "it@example.com", currency_code: "bhd", customer_id: customerId, items: [{ title: "Mug", quantity: 1, unit_price: 2 }] } as any])
        return o.id as string
      }
      const ordersOf = async (customerId: string) => (await getContainer().resolve(Modules.ORDER).listOrders({ customer_id: customerId }, { select: ["id"] })).map((o: any) => o.id)
      const age = async (e164: string, days: number) => {
        const f = await findPhoneMethod(getContainer(), { e164, firebase_uid: null })
        await getContainer().resolve(Modules.AUTH).updateProviderIdentities([{ id: f!.pi.id, user_metadata: { ...f!.pi.user_metadata, phone_verified_at: new Date(Date.now() - days * 86_400_000).toISOString() } }])
      }
      const emailAccount = async (email: string) => {
        const c = getContainer()
        const [cu] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email, has_account: true }])
        await c.resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: email, user_metadata: { email, email_verified: true } }], app_metadata: { customer_id: cu.id } } as any)
        return cu.id as string
      }

      it("a new number creates one account; the same number signs in to it again; its verification counts for checkout", async () => {
        const c = getContainer()
        const a = await phoneSignIn(c, proof("+97336004001"), R)
        expect(a.outcome).toBe("created")
        const b = await phoneSignIn(c, proof("+97336004001"), R)
        expect(b).toMatchObject({ outcome: "signed_in", customer_id: a.customer_id })
        expect(await customerHasVerifiedPhone(c, a.customer_id)).toBe(true)
        const t = await phoneSignIn(c, proof("+12025550199", { country: "US", test_number: true, production: false }), R)
        expect(await customerHasVerifiedPhone(c, t.customer_id)).toBe(false) // fictional test number
      })
      it("an orphaned phone method (no account, or its account deleted) is repaired, not a phone_race loop", async () => {
        const c = getContainer()
        const auth = c.resolve(Modules.AUTH)
        // No customer id at all.
        await auth.createAuthIdentities({ provider_identities: [{ provider: PHONE_PROVIDER, entity_id: "+97336004020", user_metadata: { phone_e164: "+97336004020" } }], app_metadata: {} } as any)
        const a = await phoneSignIn(c, proof("+97336004020"), R)
        expect(a.outcome).toBe("created")
        expect(await auth.listProviderIdentities({ provider: PHONE_PROVIDER, entity_id: "+97336004020" })).toHaveLength(1)
        // A customer id whose account was deleted.
        const first = await phoneSignIn(c, proof("+97336004021"), R)
        await c.resolve(Modules.CUSTOMER).deleteCustomers([first.customer_id])
        const again = await phoneSignIn(c, proof("+97336004021"), R)
        expect(again.outcome).toBe("created")
        expect(again.customer_id).not.toBe(first.customer_id)
        const caps = (await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select input_redacted from foulad_audit_log where capability = 'customer.phone.retired'`)).rows.map((r: any) => r.input_redacted?.reason)
        expect(caps).toContain("orphaned_phone_method")
      })
      it("no duplicates and no orphans: 6 parallel first sign-ins with one number make exactly one account", async () => {
        const c = getContainer()
        const before = (await c.resolve(Modules.CUSTOMER).listCustomers({}, { take: 1000 })).length
        const r = await Promise.all(Array.from({ length: 6 }, () => phoneSignIn(c, proof("+97336004002"), R)))
        expect(new Set(r.map((x) => x.customer_id)).size).toBe(1)
        expect(r.filter((x) => x.outcome === "created")).toHaveLength(1)
        const rows = await c.resolve(Modules.AUTH).listProviderIdentities({ provider: PHONE_PROVIDER, entity_id: "+97336004002" })
        expect(rows).toHaveLength(1)
        expect((await c.resolve(Modules.CUSTOMER).listCustomers({}, { take: 1000 })).length).toBe(before + 1)
      })
      it("linking from a signed-in account: no silent merge, the other account and its orders are untouched", async () => {
        const c = getContainer()
        const phoneOnly = await phoneSignIn(c, proof("+97336004003"), R)
        const o1 = await order(phoneOnly.customer_id)
        const emailId = await emailAccount("linker@example.com")
        const o2 = await order(emailId)
        await expect(phoneSignIn(c, proof("+97336004003"), { ...R, linkTo: emailId })).rejects.toMatchObject({ code: "conflict", details: { reason: "phone_in_use" } })
        expect(await ordersOf(phoneOnly.customer_id)).toEqual([o1])
        expect(await ordersOf(emailId)).toEqual([o2])
        // A free number links to the signed-in account; its orders stay where they are.
        const linked = await phoneSignIn(c, proof("+97336004004"), { ...R, linkTo: emailId })
        expect(linked).toMatchObject({ outcome: "linked", customer_id: emailId })
        expect(await ordersOf(emailId)).toEqual([o2])
        await expect(phoneSignIn(c, proof("+97336004004"), R)).resolves.toMatchObject({ customer_id: emailId, outcome: "signed_in" })
      })
      it("recycled number, phone-only account: never entered; only a new account, which leaves the old account and its orders intact", async () => {
        const c = getContainer()
        const old = await phoneSignIn(c, proof("+97336004005"), R)
        const o = await order(old.customer_id)
        await age("+97336004005", 400)
        await expect(phoneSignIn(c, proof("+97336004005"), R)).rejects.toMatchObject({ details: { reason: "phone_reassignment_check", choices: ["new_account"] } })
        await expect(phoneSignIn(c, proof("+97336004005"), { ...R, choice: "continue" as any })).rejects.toMatchObject({ details: { reason: "phone_reassignment_check" } })
        const fresh = await phoneSignIn(c, proof("+97336004005"), { ...R, choice: "new_account" })
        expect(fresh.outcome).toBe("created")
        expect(fresh.customer_id).not.toBe(old.customer_id)
        expect(await ordersOf(old.customer_id)).toEqual([o])
        expect(await ordersOf(fresh.customer_id)).toEqual([])
        expect((await findPhoneMethod(c, { e164: "+97336004005", firebase_uid: null }))!.customer_id).toBe(fresh.customer_id)
      })
      it("recycled number, account with another method: no entry by phone (step-up), but the new holder may start fresh", async () => {
        const c = getContainer()
        const acct = await emailAccount("stepup@example.com")
        await phoneSignIn(c, proof("+97336004006"), { ...R, linkTo: acct })
        await age("+97336004006", 400)
        await expect(phoneSignIn(c, proof("+97336004006"), R)).rejects.toMatchObject({ details: { reason: "phone_step_up_required", choices: ["new_account"] } })
        const fresh = await phoneSignIn(c, proof("+97336004006"), { ...R, choice: "new_account" })
        expect(fresh.customer_id).not.toBe(acct)
        // The previous owner keeps the account and the email method (no lockout).
        const ais = await c.resolve(Modules.AUTH).listAuthIdentities({ app_metadata: { customer_id: acct } } as any, { relations: ["provider_identities"] })
        expect(ais.flatMap((a: any) => a.provider_identities.map((p: any) => p.provider))).toEqual(["sedra_email"])
      })
      it("90 days is the dormancy threshold", async () => {
        const c = getContainer()
        const a = await phoneSignIn(c, proof("+97336004010"), R)
        await age("+97336004010", 89)
        await expect(phoneSignIn(c, proof("+97336004010"), R)).resolves.toMatchObject({ customer_id: a.customer_id })
        await age("+97336004010", 91)
        await expect(phoneSignIn(c, proof("+97336004010"), R)).rejects.toMatchObject({ details: { reason: "phone_reassignment_check" } })
      })
      it("a recent owner keeps the number: a dormant check never applies to an active number", async () => {
        const c = getContainer()
        const a = await phoneSignIn(c, proof("+97336004007"), R)
        await age("+97336004007", 10)
        await expect(phoneSignIn(c, proof("+97336004007"), { ...R, choice: "new_account" })).resolves.toMatchObject({ customer_id: a.customer_id, outcome: "signed_in" })
      })
      it("every link, refusal, move and creation is audited (masked number only)", async () => {
        const c = getContainer()
        const acct = await emailAccount("audit@example.com")
        await phoneSignIn(c, proof("+97336004008"), R) // account_created
        await expect(phoneSignIn(c, proof("+97336004008"), { ...R, linkTo: acct })).rejects.toMatchObject({ details: { reason: "phone_in_use" } }) // link_refused
        await phoneSignIn(c, proof("+97336004009"), { ...R, linkTo: acct }) // linked
        await age("+97336004009", 400)
        await expect(phoneSignIn(c, proof("+97336004009"), R)).rejects.toMatchObject({ details: { reason: "phone_step_up_required" } }) // step_up_required
        await phoneSignIn(c, proof("+97336004009"), { ...R, choice: "new_account" }) // retired
        const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select capability, input_redacted from foulad_audit_log where capability like 'customer.phone.%'`)
        const caps = new Set(rows.map((r: any) => r.capability))
        for (const k of ["customer.phone.account_created", "customer.phone.linked", "customer.phone.link_refused", "customer.phone.retired", "customer.phone.step_up_required"]) expect(caps).toContain(k)
        expect(JSON.stringify(rows)).not.toMatch(/\+9733600400\d/)
      })
    })

    describe("over HTTP: linking through the real token mint, refresh and the phone-session gate", () => {
      const keep = { ...process.env }
      beforeEach(async () => {
        Object.assign(process.env, LIVE, { NODE_ENV: "test" })
        await updatePhoneSmsSettings(getContainer(), "it-admin", { sms_enabled: true, daily_limit: 100, monthly_limit: 300, burst_limit: 100, unattributed_per_hour: 100, assessments_per_day: 100, assessments_unattributed_per_day: 50 }, "it")
      })
      afterEach(() => { process.env = { ...keep } })
      const H = (token?: string) => ({ headers: { "x-firebase-appcheck": APP_CHECK, ...(token ? { authorization: `Bearer ${token}` } : {}) }, validateStatus: () => true })
      const startHttp = async (phone: string) => {
        lastPhone = phone
        const r = await api.post("/sedra/customer/auth/phone/start", { phone, recaptcha: { token: RECAPTCHA.token, assessment_token: RECAPTCHA.assessment_token } }, H())
        expect(r.status).toBe(200)
        return r.data.verification_id as string
      }
      const emailAccount = async (email: string) => {
        const c = getContainer()
        const [cu] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email, has_account: true }])
        const ai = await c.resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: email, user_metadata: { email, email_verified: true } }], app_metadata: { customer_id: cu.id } } as any)
        return { id: cu.id as string, ai: (Array.isArray(ai) ? ai[0] : ai).id as string }
      }

      it("link: true adds the number to the signed-in account with a token from the real mint (auth_time), and refuses an old sign-in", async () => {
        const c = getContainer()
        const acct = await emailAccount("http-linker@example.com")
        const fresh = mintCustomerToken(c, acct.id, acct.ai, "sedra_email").token
        expect((jwt.decode(fresh) as any)).toMatchObject({ sedra_amr: "email_code", auth_time: expect.any(Number) })
        const v = await startHttp("+97336005001")
        const r = await api.post("/sedra/customer/auth/phone/verify", { verification_id: v, code: "123456", link: true }, H(fresh))
        expect(r.status).toBe(200)
        expect(r.data).toMatchObject({ outcome: "linked", customer_id: acct.id })
        // A sign-in 20 minutes old is not recent: 403 recent_auth_required.
        const old = mintCustomerToken(c, acct.id, acct.ai, "sedra_email", { auth_time: Math.floor(Date.now() / 1000) - 1200 }).token
        const v2 = await startHttp("+97336005002")
        const r2 = await api.post("/sedra/customer/auth/phone/verify", { verification_id: v2, code: "123456", link: true }, H(old))
        expect(r2.status).toBe(403)
        expect(r2.data.error.details.reason).toBe("recent_auth_required")
        // A link is an account change (#77's strong gate): a phone session cannot link another number.
        const ph = await startHttp("+97336005004")
        const own = await api.post("/sedra/customer/auth/phone/verify", { verification_id: ph, code: "123456" }, H())
        expect(own.status).toBe(200)
        const v3 = await startHttp("+97336005005")
        const r3 = await api.post("/sedra/customer/auth/phone/verify", { verification_id: v3, code: "123456", link: true }, H(own.data.token))
        expect(r3.status).toBe(403)
        expect(r3.data.error.details.reason).toBe("step_up_required")
      })
      it("refresh keeps auth_time and sedra_amr", async () => {
        const c = getContainer()
        const acct = await emailAccount("http-refresh@example.com")
        const authTime = Math.floor(Date.now() / 1000) - 300
        const t = mintCustomerToken(c, acct.id, acct.ai, "sedra_email", { auth_time: authTime }).token
        const r = await api.post("/auth/token/refresh", {}, H(t))
        expect(r.status).toBe(200)
        expect(jwt.decode(r.data.token)).toMatchObject({ auth_time: authTime, sedra_amr: "email_code", actor_id: acct.id })
      })
      it("a phone session sees only its own new orders, cannot change the account, and the store routes refuse it", async () => {
        const c = getContainer()
        const v = await startHttp("+97336005003")
        const first = await api.post("/sedra/customer/auth/phone/verify", { verification_id: v, code: "123456" }, H())
        expect(first.status).toBe(200)
        const customerId = first.data.customer_id
        expect(jwt.decode(first.data.token)).toMatchObject({ sedra_amr: "phone" })
        // An order from an earlier owner (before this session's sign-in, in an account created earlier).
        await c.resolve(Modules.CUSTOMER).updateCustomers(customerId, {} as any)
        await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update customer set created_at = now() - interval '200 days' where id = ?`, [customerId])
        const [old] = await c.resolve(Modules.ORDER).createOrders([{ email: "x@example.com", currency_code: "bhd", customer_id: customerId, items: [{ title: "Old", quantity: 1, unit_price: 2 }] } as any])
        await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update "order" set created_at = now() - interval '30 days' where id = ?`, [old.id])
        const session = mintCustomerToken(c, customerId, (jwt.decode(first.data.token) as any).auth_identity_id, "sedra_phone", { auth_time: Math.floor(Date.now() / 1000) - 60 }).token
        // #77's gate (lib/foulad/step-up.ts): history and changes answer 403 step_up_required while older data exists.
        for (const [method, path, body] of [["get", "/sedra/customer/account/orders"], ["get", `/sedra/customer/account/orders/${old.id}`], ["get", "/sedra/customer/account/profile"], ["post", "/sedra/customer/account/profile", { first_name: "Mallory" }]] as const) {
          const r = method === "get" ? await api.get(path, H(session)) : await api.post(path, body, H(session))
          expect([path, r.status, r.data?.error?.details?.reason]).toEqual([path, 403, "step_up_required"])
        }
        const [pk] = await c.resolve(Modules.API_KEY).createApiKeys([{ title: "it", type: "publishable", created_by: "it" }])
        for (const path of ["/store/customers/me", "/store/sedra/orders", "/store/orders"]) {
          const r = await api.get(path, { ...H(session), headers: { ...H(session).headers, "x-publishable-api-key": pk.token } })
          expect([path, r.status, r.data?.error?.details?.reason]).toEqual([path, 403, "step_up_required"])
        }
      })
    })

    describe("reviewer scenario: SMS ownership never exposes an earlier owner's data, through every later sign-in", () => {
      const keep = { ...process.env }
      beforeEach(() => { Object.assign(process.env, LIVE, { NODE_ENV: "test" }) })
      afterEach(() => { process.env = { ...keep } })
      const sha = (x: string) => crypto.createHash("sha256").update(x).digest("hex")
      /** Seeds an email code as a test credential would (no email is sent). */
      const seedCode = async (email: string, code = "246810") => {
        await getContainer().resolve(Modules.CACHE).set(`sedra:cust:otp:${sha(email)}`, { hash: sha(`${email}:${code}`), attempts: 0, sent_at: Date.now() - 60_000, credential: "dev" }, 600)
        return code
      }
      const H = (token: string, pk?: string) => ({ headers: { authorization: `Bearer ${token}`, ...(pk ? { "x-publishable-api-key": pk } : {}) }, validateStatus: () => true })

      it("200-day-old phone-only account with a 100-day-old order: the new holder of the number sees nothing older and cannot add a method", async () => {
        const c = getContainer()
        const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        // The earlier owner's account and order.
        const first = await phoneSignIn(c, proof("+97336006001"), { recycleAfterDays: 90 })
        const cid = first.customer_id
        await pg.raw(`update customer set created_at = now() - interval '200 days' where id = ?`, [cid])
        const [old] = await c.resolve(Modules.ORDER).createOrders([{ email: "old@example.com", currency_code: "bhd", customer_id: cid, items: [{ title: "Old", quantity: 1, unit_price: 2 }] } as any])
        await pg.raw(`update "order" set created_at = now() - interval '100 days' where id = ?`, [old.id])
        // The new holder of the number: a phone session (sf_since = its own sign-in).
        const phoneAi = (jwt.decode(first.token) as any).auth_identity_id
        const phoneTok = mintCustomerToken(c, cid, phoneAi, "sedra_phone", { auth_time: Math.floor(Date.now() / 1000) - 30 }).token
        expect(jwt.decode(phoneTok)).toMatchObject({ sedra_amr: "phone", sf_since: expect.any(Number) })
        const [pk] = await c.resolve(Modules.API_KEY).createApiKeys([{ title: "it", type: "publishable", created_by: "it" }])
        for (const path of ["/store/orders", "/store/sedra/orders", "/store/customers/me"]) {
          const r = await api.get(path, H(phoneTok, pk.token))
          expect([path, r.status, r.data?.error?.details?.reason]).toEqual([path, 403, "step_up_required"])
        }
        expect((await api.get(`/sedra/customer/account/orders/${old.id}`, H(phoneTok))).status).toBe(403)
        expect((await api.post("/sedra/customer/account/delete", { confirm: "DELETE" }, H(phoneTok))).status).toBe(403)
        // Adding an email from the phone session is refused (no method can be attached on SMS ownership alone).
        const add = await api.post("/sedra/customer/account/link/email/start", { email: "new-holder@example.com" }, H(phoneTok))
        expect([add.status, add.data?.error?.details?.reason]).toEqual([403, "step_up_required"])
        // Refresh and the store handoff keep the window.
        const refreshed = await api.post("/auth/token/refresh", {}, H(phoneTok))
        expect(refreshed.status).toBe(200)
        expect(jwt.decode(refreshed.data.token)).toMatchObject({ sf_since: (jwt.decode(phoneTok) as any).sf_since })
        const verifier = crypto.randomBytes(32).toString("base64url")
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url")
        const ho = await startHandoff(c, { actor_id: cid, auth_identity_id: phoneAi }, "localhost", challenge, Math.floor(Date.now() / 1000), null, `Bearer ${phoneTok}`)
        const store: any = jwt.decode((await exchangeHandoff(c, "local", ho.code, verifier, "localhost")).token)
        expect(store).toMatchObject({ sedra_amr: "phone", sf_since: expect.any(Number) })
      })
      it("an email method that existed before the phone session lifts the restriction", async () => {
        const c = getContainer()
        const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const email = "pre-existing@example.com"
        const [cu] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email, has_account: true }])
        await c.resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: email, user_metadata: { email, email_verified: true, email_authoritative: true } }], app_metadata: { customer_id: cu.id } } as any)
        await pg.raw(`update provider_identity set created_at = now() - interval '300 days' where entity_id = ?`, [email])
        await pg.raw(`update customer set created_at = now() - interval '300 days' where id = ?`, [cu.id])
        const [old] = await c.resolve(Modules.ORDER).createOrders([{ email, currency_code: "bhd", customer_id: cu.id, items: [{ title: "Old", quantity: 1, unit_price: 2 }] } as any])
        await pg.raw(`update "order" set created_at = now() - interval '100 days' where id = ?`, [old.id])
        const signed: any = await verifyEmailCode(c, email, await seedCode(email))
        expect((jwt.decode(signed.token) as any).sf_since).toBeUndefined()
        const list = await api.get("/sedra/customer/account/orders", H(signed.token))
        expect(list.data.orders.map((o: any) => o.id)).toContain(old.id)
      })
      it("store booking routes refuse a restricted phone session", async () => {
        const c = getContainer()
        const first = await phoneSignIn(c, proof("+97336006002"), { recycleAfterDays: 90 })
        await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update customer set created_at = now() - interval '200 days' where id = ?`, [first.customer_id])
        const tok = mintCustomerToken(c, first.customer_id, (jwt.decode(first.token) as any).auth_identity_id, "sedra_phone", { auth_time: Math.floor(Date.now() / 1000) - 30 }).token
        const [pk] = await c.resolve(Modules.API_KEY).createApiKeys([{ title: "it2", type: "publishable", created_by: "it" }])
        for (const path of ["/store/sedra/booking/bookings", "/store/foulad/booking/bookings"]) {
          const r = await api.get(path, H(tok, pk.token))
          expect([path, r.status, r.data?.error?.details?.reason]).toEqual([path, 403, "step_up_required"])
        }
        const prefs = await api.get("/sedra/customer/account/preferences", H(tok))
        expect([prefs.status, prefs.data?.error?.details?.reason]).toEqual([403, "step_up_required"])
      })
    })

    describe("admin controls are platform-admin only", () => {
      const tokenFor = async (platformAdmin: boolean) => {
        const c = getContainer()
        const [u] = await c.resolve(Modules.USER).createUsers([{ email: `${platformAdmin ? "pa" : "staff"}-${Date.now()}@example.com` }])
        if (platformAdmin) await (c.resolve(TENANT_MODULE) as any).createPlatformAdmins({ user_id: u.id })
        const { http } = (c.resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig
        return generateJwtToken({ actor_id: u.id, actor_type: "user", auth_identity_id: "", app_metadata: { user_id: u.id } }, { secret: http.jwtSecret!, expiresIn: "1h" } as any)
      }
      const call = (method: "get" | "post", path: string, token?: string, body?: any) =>
        (api as any)[method](path, ...(method === "post" ? [body ?? {}] : []), { headers: token ? { authorization: `Bearer ${token}` } : {}, validateStatus: () => true })

      it("401 without a session, 403 for a non-platform-admin user, 200 for a platform administrator", async () => {
        expect((await call("get", "/admin/sedra/shopper-phone")).status).toBe(401)
        const staff = await tokenFor(false)
        expect((await call("get", "/admin/sedra/shopper-phone", staff)).status).toBe(403)
        expect((await call("post", "/admin/sedra/shopper-phone/settings", staff, { settings: { sms_enabled: true }, reason: "try" })).status).toBe(403)
        expect((await call("post", "/admin/sedra/shopper-phone/breaker/reset", staff, { reason: "try" })).status).toBe(403)
        const admin = await tokenFor(true)
        const r = await call("get", "/admin/sedra/shopper-phone", admin)
        expect(r.status).toBe(200)
        expect(r.data).toMatchObject({ availability: expect.any(Object), usage: { day: expect.any(Object), month: expect.any(Object) }, estimated_cost: { label: "estimate" } })
        const u = await call("post", "/admin/sedra/shopper-phone/settings", admin, { settings: { daily_limit: 5 }, reason: "integration test" })
        expect(u.status).toBe(200)
        expect(u.data.settings.daily_limit).toBe(5)
      })
      it("the Sedra app API offers the same controls to a platform administrator with any sign-in method, recent sign-in for changes", async () => {
        const c = getContainer()
        const session = async (platformAdmin: boolean) => {
          const [u] = await c.resolve(Modules.USER).createUsers([{ email: `app-${platformAdmin ? "pa" : "staff"}-${Date.now()}@example.com` }])
          if (platformAdmin) await (c.resolve(TENANT_MODULE) as any).createPlatformAdmins({ user_id: u.id })
          return (await issueSession(c, u.id, "google")).access_token as string
        }
        expect((await call("get", "/sedra/app/admin/shopper-phone")).status).toBe(401)
        const staff = await session(false)
        expect((await call("get", "/sedra/app/admin/shopper-phone", staff)).status).toBe(403)
        expect((await call("post", "/sedra/app/admin/shopper-phone/settings", staff, { settings: { daily_limit: 4 }, reason: "try" })).status).toBe(403)
        const admin = await session(true)
        const r = await call("get", "/sedra/app/admin/shopper-phone", admin)
        expect(r.status).toBe(200)
        expect(r.data).toMatchObject({ availability: expect.any(Object), usage: { day: expect.any(Object), month: expect.any(Object) }, estimated_cost: { label: "estimate" } })
        const u = await call("post", "/sedra/app/admin/shopper-phone/settings", admin, { settings: { daily_limit: 6 }, reason: "integration test via app" })
        expect(u.status).toBe(200)
        expect(u.data.settings.daily_limit).toBe(6)
        // An older session must sign in again (or send reauth) before changing anything.
        await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw("update foulad_app_session set created_at = now() - interval '2 hours'")
        const old = await call("post", "/sedra/app/admin/shopper-phone/settings", admin, { settings: { daily_limit: 7 }, reason: "integration test via app" })
        expect(old.status).toBe(403)
        expect(JSON.stringify(old.data)).toMatch(/recent_auth_required/)
        expect((await call("get", "/sedra/app/admin/shopper-phone", admin)).status).toBe(200)
      })
      it("the public routes never expose limits or internal reasons", async () => {
        const r = await api.get("/sedra/customer/auth/phone/config?locale=ar-SA")
        expect(r.data).toMatchObject({ default_country: "SA", code_length: 6 })
        expect(r.data).not.toHaveProperty("reasons")
        expect(JSON.stringify(r.data)).not.toMatch(/daily_limit|monthly_limit|sms_enabled/)
      })
    })
  },
})
