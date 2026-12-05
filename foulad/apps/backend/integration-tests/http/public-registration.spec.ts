import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { seedCommercialPackages } from "../../src/migration-scripts/seed-commercial-packages"
import { enablePublicRegistration } from "../../src/migration-scripts/zz-public-registration-2026-12-05"
import { TERMS_VERSION, eligibility, isTestIdentity, provisionBusiness, saveDraft } from "../../src/lib/foulad/onboarding/provisioning"
import { attachVerifiedPhone } from "../../src/lib/foulad/onboarding/phone"
import { PROVEN_EMAIL_KEY } from "../../src/lib/foulad/identity-policy"
import { getPolicy, invalidatePolicy, phoneRequiredToCreate, setPolicy } from "../../src/lib/foulad/onboarding/policy"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { BUSINESS_MODULE } from "../../src/modules/business"

jest.setTimeout(240 * 1000)

/**
 * Public self-service registration (owner decision 2026-12-05) on real Postgres: no invitation needed, the free Start
 * package for a new business with every module Start includes, a proven sign-in email instead of a phone while real
 * phone verification is not available, the per-account free business limit, and the verification lock still in place.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("public registration", () => {
      let n = 0
      const person = async (proven: boolean) => {
        // An address that can never be proven stands for an account whose sign-in did not prove its email.
        const email = proven ? `owner${Date.now()}${++n}@sedra-registration-it.dev` : `owner${Date.now()}${++n}@unproven.invalid`
        const [u] = await getContainer().resolve(Modules.USER).createUsers([{ email, first_name: "Owner", metadata: proven ? { [PROVEN_EMAIL_KEY]: email } : {} }])
        return { type: "user" as const, id: u.id, scopes: "*" as const, platformAdmin: false, memberships: {} } as any
      }
      const register = async (actor: any, name: string) => {
        await saveDraft(getContainer(), actor, { business: { name, country: "bh", activities: ["retail_goods"] }, personal: { first_name: "Owner" } } as any)
        return provisionBusiness(getContainer(), actor, `it-reg-${Date.now()}-${++n}`, { accept_terms: { accepted: true, version: TERMS_VERSION } } as any)
      }

      beforeAll(async () => {
        await seedCommercialPackages(getContainer())
        invalidatePolicy()
      })

      it("is public by default with the Start package, and the deploy script records it in the policy history", async () => {
        const c = getContainer()
        // Stored settings (as in production before) are switched by the one-time script.
        await setPolicy(c, "user_it_admin", "registration_mode", "invitation_only", "test")
        await setPolicy(c, "user_it_admin", "free_plan_code", null, "test")
        expect(await enablePublicRegistration(c)).toEqual({ changed: ["free_plan_code", "registration_mode"] })
        expect(await enablePublicRegistration(c)).toEqual({ changed: [] })
        const p = await getPolicy(c)
        expect(p).toMatchObject({ registration_mode: "public", free_plan_code: "start" })
        // No production phone verification in this environment: the phone is not required to create a business.
        expect(phoneRequiredToCreate(p)).toBe(false)
      })

      it("a new account with a proven sign-in email creates its business at once, on Start, with every module Start includes", async () => {
        const c = getContainer()
        const actor = await person(true)
        const el = await eligibility(c, actor)
        expect(el).toMatchObject({ eligible: true, reasons: [], registration_mode: "public", phone_required: false, free_plan: { code: "start" } })
        const r: any = await register(actor, "IT Registered Shop")
        expect(r.status).toBe("provisioned")
        const [m] = await c.resolve(TENANT_MODULE).listTenantMembers({ actor_type: "user", actor_id: actor.id, role: "owner" }, { take: 1 })
        const [t] = await c.resolve(TENANT_MODULE).listTenants({ id: m.tenant_id }, { take: 1 })
        expect(t.settings as any).toMatchObject({ plan_code: "start", onboarding: { self_service: true, free_plan: true } })
        expect((t.settings as any)?.test_business).toBeUndefined()
        const mods = await c.resolve(BUSINESS_MODULE).listBusinessModules({ tenant_id: t.id, status: "enabled" }, { take: 50 })
        expect(mods.map((x: any) => x.module_id).sort()).toEqual(["commerce.physical", "reservations"])
        // Cash on delivery is on for a new product business; bank transfer stays off until bank details are entered.
        const { offlineConfig } = require("../../src/lib/foulad/offline-payments")
        const pay = offlineConfig(await c.resolve(TENANT_MODULE).retrieveTenant(t.id))
        expect(pay.cash_on_delivery.enabled).toBe(true)
        expect(pay.bank_transfer.enabled).toBe(false)
        // Verification still applies to transacting (regulated operations): a new self-service business may not sell yet.
        const { commercialState } = require("../../src/lib/foulad/onboarding/verification")
        expect((await commercialState(c, t.id)).can_transact).toBe(false)
        // Abuse prevention: one free business per account.
        const again = await eligibility(c, actor)
        expect(again.reasons).toContain("free_business_limit_reached")
        await expect(register(actor, "IT Second Shop")).rejects.toMatchObject({ details: { reason: "free_business_limit_reached" } })
      })

      it("an account without a proven email or a verified phone cannot register", async () => {
        const el = await eligibility(getContainer(), await person(false))
        expect(el.eligible).toBe(false)
        expect(el.reasons).toContain("email_verification_required")
        expect(el.reasons).not.toContain("registration_invitation_required")
      })

      it("in production a fictional test number alone is neither a phone nor a test identity (G245-1)", async () => {
        const c = getContainer()
        const actor = await person(false)
        await attachVerifiedPhone(c, actor.id, { provider: "dev", subject: null, phone_e164: "+12025550142", country: "US", credential: "dev" })
        // Outside production (this test process) the number still marks a test identity, as before.
        expect(await isTestIdentity(c, actor.id)).toBe(true)
        expect(await isTestIdentity(c, actor.id, { NODE_ENV: "production" })).toBe(false)
        const env = process.env.NODE_ENV
        process.env.NODE_ENV = "production"
        try {
          const el = await eligibility(c, actor)
          expect(el.eligible).toBe(false)
          expect(el.reasons).toContain("email_verification_required")
          expect(el.qa_identity).toBeUndefined()
          expect(el.phone.verified).toBe(false)
          // A QA session keeps working with the same number.
          const qa = await eligibility(c, { ...actor, qaSession: true })
          expect(qa.reasons).not.toContain("email_verification_required")
          expect(qa.qa_identity).toBe(true)
        } finally {
          process.env.NODE_ENV = env
        }
      })
    })
  },
})
