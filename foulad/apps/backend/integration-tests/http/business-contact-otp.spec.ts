import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { updateProfile, profileView } from "../../src/lib/foulad/business-profile"
import { confirmContactVerification, recordingEmailDelivery, setEmailOtpDeliveryForTests, startContactVerification, contactVerificationView } from "../../src/lib/foulad/business-contact-otp"
import { pgCounterStore, setCounterStoreForTests } from "../../src/lib/foulad/shopper-phone/counters"
import { setIdentityToolkitTransportForTests } from "../../src/lib/foulad/shopper-phone/identity-toolkit"
import { setAppCheckVerifierForTests } from "../../src/lib/foulad/shopper-phone/app-check"
import { setFirebaseTokenVerifierForTests } from "../../src/lib/foulad/shopper-phone/flow"

jest.setTimeout(240 * 1000)

/**
 * Business contact OTP (phone and email) on real Postgres. Firebase is never called (Identity Toolkit transport, App
 * Check and token verification are mocked) and no email leaves (recording delivery). Fictional numbers only.
 * Proves: flags default off, start and confirm, code hashed at rest and absent from audit rows, resend cooldown and
 * per-target limits under concurrency, wrong-attempt cap under concurrency, expiry, replay and parallel confirms
 * (exactly one wins), change clears verified state, cross-tenant isolation, roles and Act as Business refusal.
 */
const TEST_PHONES = ["+12025550123", "+12025550124", "+12025550125"]
const ENV_KEYS = ["SEDRA_BUSINESS_EMAIL_OTP", "SEDRA_BUSINESS_PHONE_OTP", "SEDRA_PHONE_VERIFICATION", "FIREBASE_PROJECT_ID", "FIREBASE_PROJECT_NUMBER", "FIREBASE_AUTH_SERVER_API_KEY", "FIREBASE_TEST_PHONE_NUMBERS", "APP_JWT_SECRET"]
const RECAPTCHA = { kind: "enterprise" as const, token: "recaptcha-token-xxxxxxxx", assessment_token: "recaptcha-assessment-xxxxxxxx", client: "web" as const }

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("business contact OTP", () => {
      const keep: Record<string, string | undefined> = {}
      let sends: string[] = []
      let shop: any, other: any
      let ids: { owner: string; manager: string; viewer: string; otherOwner: string }
      const person = (id: string, memberships: Record<string, any>, extra: any = {}) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships, ...extra })
      const owner = () => person(ids.owner, { [shop.tenant.id]: "owner" })
      const manager = () => person(ids.manager, { [shop.tenant.id]: "manager" })
      const viewer = () => person(ids.viewer, { [shop.tenant.id]: "viewer" })
      const otherOwner = () => person(ids.otherOwner, { [other.tenant.id]: "owner" })
      let fake: ReturnType<typeof recordingEmailDelivery>
      const ctx = { ip: "203.0.113.9" }
      const setContact = (tenantId: string, contact: any) => updateProfile(getContainer(), tenantId, { actor: owner() as any, channel: "app" }, { contact })
      const start = (actor: any, channel: string, tenant = "bco-shop", body: any = {}) => startContactVerification(getContainer(), actor, tenant, channel, body, ctx)
      const confirm = (actor: any, channel: string, body: any, tenant = "bco-shop") => confirmContactVerification(getContainer(), actor, tenant, channel, body, {})
      const reason = async (p: Promise<any>) => p.then(() => null, (e: any) => e?.details?.reason ?? e?.code ?? "error")
      const clearCounters = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`delete from foulad_sms_counter where key like 'bco:%'`)
      const lastCode = () => fake.sent[fake.sent.length - 1].code
      const wrong = (code: string) => (code === "000000" ? "111111" : "000000")

      beforeAll(() => {
        for (const k of ENV_KEYS) keep[k] = process.env[k]
        Object.assign(process.env, { SEDRA_BUSINESS_EMAIL_OTP: "1", SEDRA_BUSINESS_PHONE_OTP: "1", SEDRA_PHONE_VERIFICATION: "1", FIREBASE_PROJECT_ID: "proj", FIREBASE_PROJECT_NUMBER: "123456789", FIREBASE_AUTH_SERVER_API_KEY: "server-key", FIREBASE_TEST_PHONE_NUMBERS: TEST_PHONES.join(","), APP_JWT_SECRET: "x".repeat(40) })
        setCounterStoreForTests(pgCounterStore)
        setAppCheckVerifierForTests(async () => ({ sub: "1:123456789:web:abc" }))
        setIdentityToolkitTransportForTests(async (url, init) => {
          const body = JSON.parse(init.body)
          if (url.endsWith("accounts:signInWithPhoneNumber")) {
            if (body.code !== "123456") return { status: 400, json: async () => ({ error: { message: "INVALID_CODE" } }) }
            return { status: 200, json: async () => ({ idToken: `tok|${String(body.sessionInfo).split("|")[1]}` }) }
          }
          sends.push(body.phoneNumber)
          return { status: 200, json: async () => ({ sessionInfo: `si|${body.phoneNumber}` }) }
        })
        setFirebaseTokenVerifierForTests(async (t: string) => ({ subject: `fb-${t}`, phone: t.split("|")[1] }))
      })
      afterAll(() => {
        for (const k of ENV_KEYS) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k] }
        setCounterStoreForTests(null); setAppCheckVerifierForTests(null); setIdentityToolkitTransportForTests(null); setFirebaseTokenVerifierForTests(null); setEmailOtpDeliveryForTests(null)
      })

      beforeEach(async () => {
        const c = getContainer()
        sends = []
        fake = recordingEmailDelivery()
        setEmailOtpDeliveryForTests(fake)
        await clearCounters()
        shop = await provisionTenant(c, { handle: "bco-shop", name: "BCO Shop", settings: { test_business: true, country: "BH" } } as any)
        other = await provisionTenant(c, { handle: "bco-other", name: "BCO Other", settings: { test_business: true, country: "BH" } } as any)
        const mk = async (email: string) => ((await createUsersWorkflow(c).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        ids = { owner: await mk(`o-${crypto.randomUUID()}@example.test`), manager: await mk(`m-${crypto.randomUUID()}@example.test`), viewer: await mk(`v-${crypto.randomUUID()}@example.test`), otherOwner: await mk(`oo-${crypto.randomUUID()}@example.test`) }
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: ids.owner, role: "owner" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: ids.manager, role: "manager" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: ids.viewer, role: "viewer" },
          { tenant_id: other.tenant.id, actor_type: "user", actor_id: ids.otherOwner, role: "owner" },
        ])
        await setContact(shop.tenant.id, { email: "Team@Shop.Example", phone: TEST_PHONES[0] })
      })

      describe("email", () => {
        it("is off by default (flag) and refuses without a stored email", async () => {
          process.env.SEDRA_BUSINESS_EMAIL_OTP = "0"
          expect(await reason(start(owner(), "email"))).toBe("contact_otp_disabled")
          process.env.SEDRA_BUSINESS_EMAIL_OTP = "1"
          await setContact(shop.tenant.id, { email: null })
          expect(await reason(start(owner(), "email"))).toBe("contact_value_missing")
          expect(await reason(start(owner(), "sms"))).toBe("unknown_channel")
          expect(fake.sent).toHaveLength(0)
        })

        it("sends, stores only a hash, verifies, exposes the state on the profile, and keeps the code out of audit rows", async () => {
          const s = await start(manager(), "email")
          expect(s).toMatchObject({ channel: "email", expires_in: 600, code_length: 6, target_masked: "t***@shop.example" })
          expect(fake.sent).toHaveLength(1)
          expect(fake.sent[0].to).toBe("team@shop.example")
          const code = lastCode()
          const c = getContainer()
          const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
          const { rows } = await pg.raw(`select pending_ref, pending_attempts from foulad_business_contact_verification where tenant_id = ? and channel = 'email'`, [shop.tenant.id])
          expect(rows[0].pending_ref).toMatch(/^[0-9a-f]{64}$/)
          expect(rows[0].pending_ref).not.toContain(code)
          expect((await profileView(c, shop.tenant.id)).contact_verification.email.pending).toMatchObject({ attempts_remaining: 5 })

          const ok = await confirm(manager(), "email", { code })
          expect(ok).toMatchObject({ channel: "email", verified: true, verified_value: "team@shop.example" })
          const view = (await profileView(c, shop.tenant.id)).contact_verification
          expect(view.email).toMatchObject({ verified: true, verified_value: "team@shop.example", pending: null })
          expect(view.email_verified_at).toEqual(ok.verified_at)
          expect(view.email_verified_value).toBe("team@shop.example")
          expect(view.phone.verified).toBe(false)
          // The profile's own status vocabulary is untouched: contact fields stay "unverified" (commercial verification).
          expect((await profileView(c, shop.tenant.id)).contact.email.status).toBe("unverified")

          const audit = await (c.resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: shop.tenant.id }, { take: 100 })
          const mine = audit.filter((a: any) => String(a.capability).startsWith("business.contact_otp"))
          expect(mine.map((a: any) => a.capability).sort()).toEqual(["business.contact_otp.confirm", "business.contact_otp.start"])
          expect(JSON.stringify(mine)).not.toContain(code)
          expect(JSON.stringify(mine)).not.toContain("team@shop.example")
        })

        it("refuses a second start for an already verified address", async () => {
          await start(owner(), "email"); await confirm(owner(), "email", { code: lastCode() })
          await clearCounters()
          expect(await reason(start(owner(), "email"))).toBe("already_verified")
        })

        it("a wrong code counts down attempts; the 5th wrong code kills the challenge", async () => {
          await start(owner(), "email")
          const good = lastCode(), bad = wrong(good)
          const e1: any = await confirm(owner(), "email", { code: bad }).catch((e) => e)
          expect(e1.details).toMatchObject({ reason: "code_invalid", attempts_remaining: 4 })
          for (let i = 0; i < 4; i++) await confirm(owner(), "email", { code: bad }).catch(() => undefined)
          // Even the right code is refused now.
          expect(await reason(confirm(owner(), "email", { code: good }))).toBe("code_expired")
          expect((await contactVerificationView(getContainer(), shop.tenant.id)).email.verified).toBe(false)
        })

        it("parallel wrong guesses cannot exceed the attempt cap", async () => {
          await start(owner(), "email")
          const good = lastCode(), bad = wrong(good)
          const r = await Promise.all(Array.from({ length: 12 }, () => reason(confirm(owner(), "email", { code: bad }))))
          expect(r.filter((x) => x === "code_invalid").length).toBeLessThanOrEqual(5)
          expect(r.every((x) => ["code_invalid", "too_many_attempts", "code_expired"].includes(String(x)))).toBe(true)
          expect(await reason(confirm(owner(), "email", { code: good }))).toBe("code_expired")
        })

        it("expires after the time to live, and rejects a malformed code", async () => {
          await start(owner(), "email")
          const code = lastCode()
          expect(await reason(confirm(owner(), "email", { code: "12ab56" }))).toBe("invalid_code_format")
          await getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`update foulad_business_contact_verification set pending_expires_at = now() - interval '1 second' where tenant_id = ?`, [shop.tenant.id])
          expect(await reason(confirm(owner(), "email", { code }))).toBe("code_expired")
          expect((await contactVerificationView(getContainer(), shop.tenant.id)).email.pending).toBeNull()
        })

        it("a code works once: replay fails and 8 parallel confirmations produce exactly one success", async () => {
          await start(owner(), "email")
          const code = lastCode()
          const r = await Promise.all(Array.from({ length: 8 }, () => confirm(owner(), "email", { code }).then(() => "ok", (e: any) => e.details?.reason)))
          expect(r.filter((x) => x === "ok")).toHaveLength(1)
          expect(await reason(confirm(owner(), "email", { code }))).toBe("code_expired")
        })

        it("resend cooldown: 10 parallel starts send exactly one email", async () => {
          const r = await Promise.all(Array.from({ length: 10 }, () => reason(start(owner(), "email"))))
          expect(r.filter((x) => x === null)).toHaveLength(1)
          expect(r.filter((x) => x === "resend_cooldown")).toHaveLength(9)
          expect(fake.sent).toHaveLength(1)
        })

        it("shares the per-address hourly limit between businesses", async () => {
          const target = "shared@elsewhere.example"
          await setContact(shop.tenant.id, { email: target })
          await updateProfile(getContainer(), other.tenant.id, { actor: otherOwner() as any, channel: "app" }, { contact: { email: target } })
          const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION)
          const dropCooldowns = () => pg.raw(`delete from foulad_sms_counter where key like 'bco:ten%:cool'`)
          await start(owner(), "email"); await start(otherOwner(), "email", "bco-other"); await dropCooldowns()
          await start(owner(), "email"); await dropCooldowns()
          expect(await reason(start(otherOwner(), "email", "bco-other"))).toBe("too_many_codes")
          expect(fake.sent).toHaveLength(3)
        })

        it("a failed delivery drops the challenge and refunds the limits", async () => {
          setEmailOtpDeliveryForTests({ send: async () => { throw new Error("provider down") } })
          expect(await reason(start(owner(), "email"))).toBe("error")
          const { rows } = await getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select pending_ref from foulad_business_contact_verification where tenant_id = ? and channel = 'email'`, [shop.tenant.id])
          expect(rows[0].pending_ref).toBeNull()
          setEmailOtpDeliveryForTests(fake)
          await expect(start(owner(), "email")).resolves.toMatchObject({ channel: "email" }) // no cooldown left behind
        })

        it("changing the email clears verified state, and changing back does not revive it", async () => {
          const c = getContainer()
          await start(owner(), "email"); await confirm(owner(), "email", { code: lastCode() })
          expect((await contactVerificationView(c, shop.tenant.id)).email.verified).toBe(true)
          await setContact(shop.tenant.id, { email: "TEAM@shop.example" }) // same address, different case: stays verified
          expect((await contactVerificationView(c, shop.tenant.id)).email.verified).toBe(true)
          await setContact(shop.tenant.id, { email: "new@shop.example" })
          const v = await contactVerificationView(c, shop.tenant.id)
          expect(v.email).toMatchObject({ verified: false, verified_value: null })
          expect(v.email_verified_at).toBeNull()
          await setContact(shop.tenant.id, { email: "team@shop.example" })
          expect((await contactVerificationView(c, shop.tenant.id)).email.verified).toBe(false)
        })

        it("clearing verified state is part of the contact change: when it fails the change fails visibly and nothing changes", async () => {
          const c = getContainer()
          const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
          await start(owner(), "email"); await confirm(owner(), "email", { code: lastCode() })
          await pg.raw(`alter table foulad_business_contact_verification rename to foulad_bcv_tmp`)
          try {
            await expect(setContact(shop.tenant.id, { email: "changed@shop.example" })).rejects.toBeDefined()
          } finally {
            await pg.raw(`alter table foulad_bcv_tmp rename to foulad_business_contact_verification`)
          }
          expect((await profileView(c, shop.tenant.id)).contact.email.value).toBe("team@shop.example")
          expect((await contactVerificationView(c, shop.tenant.id)).email.verified).toBe(true)
        })

        it("with both flags off the profile read carries an empty, unavailable state", async () => {
          process.env.SEDRA_BUSINESS_EMAIL_OTP = "0"; process.env.SEDRA_BUSINESS_PHONE_OTP = "0"
          try {
            expect((await profileView(getContainer(), shop.tenant.id)).contact_verification).toMatchObject({ phone: { available: false, verified: false }, email: { available: false, verified: false } })
          } finally { process.env.SEDRA_BUSINESS_EMAIL_OTP = "1"; process.env.SEDRA_BUSINESS_PHONE_OTP = "1" }
        })

        it("a code sent to the old address cannot verify a changed contact", async () => {
          await start(owner(), "email"); const code = lastCode()
          await setContact(shop.tenant.id, { email: "other@shop.example" })
          expect(await reason(confirm(owner(), "email", { code }))).toBe("code_expired")
          expect((await contactVerificationView(getContainer(), shop.tenant.id)).email.verified).toBe(false)
        })
      })

      describe("roles and isolation", () => {
        it("viewers, outsiders, API clients and Act as Business sessions cannot start or confirm", async () => {
          expect(await reason(start(viewer(), "email"))).toBe("tenant_forbidden")
          expect(await reason(start(otherOwner(), "email"))).toBe("tenant_forbidden")
          expect(await reason(start({ type: "api_client", id: "apic_1", scopes: ["platform:write"], platformAdmin: false, memberships: { [shop.tenant.id]: "owner" } } as any, "email"))).toBe("people_only")
          expect(await reason(start(person(ids.owner, { [shop.tenant.id]: "manager" }, { actingAs: { grantId: "g1", tenantId: shop.tenant.id } }), "email"))).toBe("act_as_not_allowed")
          expect(fake.sent).toHaveLength(0)
        })

        it("the same address verified by another business does not verify this one; a code is not accepted across businesses", async () => {
          const c = getContainer()
          await updateProfile(c, other.tenant.id, { actor: otherOwner() as any, channel: "app" }, { contact: { email: "team@shop.example" } })
          await start(otherOwner(), "email", "bco-other"); const otherCode = lastCode()
          await start(owner(), "email"); const code = lastCode()
          // The other business's code (a different HMAC context) does not confirm this business.
          expect(await reason(confirm(owner(), "email", { code: otherCode === code ? wrong(code) : otherCode }))).toBe("code_invalid")
          await confirm(otherOwner(), "email", { code: otherCode }, "bco-other").catch(() => undefined)
          expect((await contactVerificationView(c, shop.tenant.id)).email.verified).toBe(false)
          expect(await reason(confirm(otherOwner(), "email", { code }, "bco-shop"))).toBe("tenant_forbidden")
        })
      })

      describe("phone (fake Firebase transport, fictional numbers)", () => {
        it("sends through the Core phone flow, verifies with the right code, and never reaches a real number", async () => {
          const s: any = await start(owner(), "phone", "bco-shop", { recaptcha: RECAPTCHA })
          expect(s.verification_id).toMatch(/^pv_/)
          expect(sends).toEqual([TEST_PHONES[0]])
          expect(await reason(confirm(owner(), "phone", { code: "654321", verification_id: s.verification_id }))).toBe("code_invalid")
          expect(await reason(confirm(owner(), "phone", { code: "123456" }))).toBe("code_invalid") // no verification id
          const ok = await confirm(owner(), "phone", { code: "123456", verification_id: s.verification_id })
          expect(ok).toMatchObject({ channel: "phone", verified: true, verified_value: TEST_PHONES[0] })
          const v = await contactVerificationView(getContainer(), shop.tenant.id)
          expect(v.phone_verified_value).toBe(TEST_PHONES[0]); expect(v.phone.verified).toBe(true)
          // Replay.
          expect(await reason(confirm(owner(), "phone", { code: "123456", verification_id: s.verification_id }))).toBe("code_expired")
          // Changing the number clears it.
          await setContact(shop.tenant.id, { phone: TEST_PHONES[1] })
          expect((await contactVerificationView(getContainer(), shop.tenant.id)).phone.verified).toBe(false)
        })

        it("a real number is refused until production SMS is activated: nothing is sent", async () => {
          await setContact(shop.tenant.id, { phone: "+973 3600 1234" })
          expect(await reason(start(owner(), "phone", "bco-shop", { recaptcha: RECAPTCHA }))).toBe("phone_test_only")
          expect(sends).toHaveLength(0)
          // The refusal did not leave a cooldown behind.
          await setContact(shop.tenant.id, { phone: TEST_PHONES[0] })
          await expect(start(owner(), "phone", "bco-shop", { recaptcha: RECAPTCHA })).resolves.toMatchObject({ channel: "phone" })
        })

        it("a verification id of another business cannot confirm this one", async () => {
          await updateProfile(getContainer(), other.tenant.id, { actor: otherOwner() as any, channel: "app" }, { contact: { phone: TEST_PHONES[2] } })
          const a: any = await start(otherOwner(), "phone", "bco-other", { recaptcha: RECAPTCHA })
          await start(owner(), "phone", "bco-shop", { recaptcha: RECAPTCHA })
          expect(await reason(confirm(owner(), "phone", { code: "123456", verification_id: a.verification_id }))).toBe("code_invalid")
          expect((await contactVerificationView(getContainer(), shop.tenant.id)).phone.verified).toBe(false)
        })

        it("is off by default (its own flag)", async () => {
          process.env.SEDRA_BUSINESS_PHONE_OTP = "0"
          expect(await reason(start(owner(), "phone", "bco-shop", { recaptcha: RECAPTCHA }))).toBe("contact_otp_disabled")
          process.env.SEDRA_BUSINESS_PHONE_OTP = "1"
          expect(sends).toHaveLength(0)
        })
      })

      describe("HTTP", () => {
        it("start, confirm and read over the app API; the profile carries contact_verification; viewer cannot start", async () => {
          const c = getContainer()
          const h = async (id: string) => ({ headers: { authorization: `Bearer ${(await issueSession(c, id, "email")).access_token}` }, validateStatus: () => true })
          const base = "/sedra/app/businesses/bco-shop/profile"
          const bad = await api.post(`${base}/contact-verification/email/start`, {}, await h(ids.viewer))
          expect(bad.status).toBe(403)
          const st = await api.post(`${base}/contact-verification/email/start`, {}, await h(ids.owner))
          expect(st.status).toBe(200)
          expect(JSON.stringify(st.data)).not.toContain(lastCode())
          const nope = await api.post(`${base}/contact-verification/email/confirm`, { code: wrong(lastCode()) }, await h(ids.owner))
          expect(nope.status).toBe(400); expect(nope.data.error.details.reason).toBe("code_invalid")
          const done = await api.post(`${base}/contact-verification/email/confirm`, { code: lastCode() }, await h(ids.owner))
          expect(done.status).toBe(200); expect(done.data.verified).toBe(true)
          const g = await api.get(`${base}/contact-verification`, await h(ids.viewer))
          expect(g.data).toMatchObject({ email_verified_value: "team@shop.example", phone_verified_at: null })
          const p = await api.get(base, await h(ids.viewer))
          expect(p.data.contact_verification.email.verified).toBe(true)
          const alias = await api.get("/foulad/app/businesses/bco-shop/profile/contact-verification", await h(ids.viewer))
          expect(alias.status).toBe(200)
        })
      })
    })
  },
})
