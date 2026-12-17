import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { getSite } from "../../src/lib/foulad/website"
import { ensureAddress } from "../../src/lib/foulad/website-address"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { writeTenantSettingKeys } from "../../src/lib/foulad/tenant-settings"
import { issueQaLinkToken } from "../../src/lib/foulad/qa-link"

jest.setTimeout(240 * 1000)

/**
 * D15 QA mode (SEDRA_CUSTOMER_AUTH_V2=qa) over real HTTP and Postgres: the QA context follows the publishable key of a flagged test
 * business, real businesses behave exactly as with the switch off, and the signed QA storefront link opens only the flagged test
 * business it names, never cached or indexable. Nothing here sends an email or an SMS or calls an external service.
 */
const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    const saved = process.env[FLAG]
    afterEach(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })
    const v = { validateStatus: () => true }
    let real: any, test: any, other: any
    let realCart: string, testCart: string
    const keyed = (t: any) => ({ headers: { "x-publishable-api-key": t.publishable_key as string }, validateStatus: () => true })
    const jwtSecret = () => getContainer().resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig.http.jwtSecret as string

    beforeEach(async () => {
      const c = getContainer()
      real = await provisionTenant(c, { handle: "qamode-real", name: "QA Mode Real", settings: { checkout: { guest_checkout: true } } })
      test = await provisionTenant(c, { handle: "qamode-test", name: "QA Mode Test", settings: { test_business: true } })
      other = await provisionTenant(c, { handle: "qamode-other", name: "QA Mode Other", settings: { test_business: true } })
      for (const t of [real, test, other]) await ensureAddress(c, t.tenant.id)
      // A real business's public checkout needs a published storefront (N5); these tests are about the sign-in policy.
      const site: any = await getSite(c, real.tenant.id)
      await (c.resolve(WEBSITE_MODULE) as any).updateWebsites({ id: site.id, published: site.draft, published_version: 1 })
      realCart = (await api.post("/store/carts", { region_id: real.region_id, email: "g1@sedra-it.invalid" }, keyed(real))).data.cart.id
      testCart = (await api.post("/store/carts", { region_id: test.region_id, email: "g2@sedra-it.invalid" }, keyed(test))).data.cart.id
      process.env.CUSTOMER_PHONE_SIGNIN = "1"; process.env.FIREBASE_PROJECT_ID = "it-project"
    })
    afterEach(() => { delete process.env.CUSTOMER_PHONE_SIGNIN; delete process.env.FIREBASE_PROJECT_ID })

    describe("qa mode", () => {
      beforeEach(() => { process.env[FLAG] = "qa" })

      it("cart completion: a guest on a real business's cart is not stopped (as off); on a test business's cart it is refused 401", async () => {
        const r = await api.post(`/store/carts/${realCart}/complete`, {}, keyed(real))
        expect(r.data?.code).not.toBe("sign_in_required")
        expect([401, 403]).not.toContain(r.status)
        const t = await api.post(`/store/carts/${testCart}/complete`, {}, keyed(test))
        expect(t.status).toBe(401)
        expect(t.data.code).toBe("sign_in_required")
      })

      it("customer password routes: closed in a test business's store context, and for the real business and the central account exactly as off", async () => {
        const body = { email: "a@sedra-it.invalid", password: "a-long-password-1" }
        const closed = await api.post("/auth/customer/emailpass/register", body, keyed(test))
        expect(closed.status).toBe(403)
        expect(closed.data.error.details.reason).toBe("customer_sign_in_method_retired")
        for (const cfg of [keyed(real), v]) {
          const r = await api.post("/auth/customer/emailpass/register", { ...body, email: `b${Math.random().toString(36).slice(2)}@sedra-it.invalid` }, cfg)
          expect(r.data?.code).not.toBe("customer_sign_in_method_retired")
          expect(r.status).toBe(200)
        }
        const staff = await api.post("/auth/user/emailpass", { email: "nobody@sedra-it.invalid", password: "wrong-password" }, keyed(test))
        expect(staff.data?.code).not.toBe("customer_sign_in_method_retired")
      })

      it("providers: the v2 answer (email off, test-number phone shown) in a test store context or with a QA link; the off answer otherwise", async () => {
        const central = await api.get("/sedra/customer/auth/providers", v)
        expect(central.data.customer_auth_v2).toBe(false)
        const realView = await api.get("/sedra/customer/auth/providers", keyed(real))
        expect(realView.data).toEqual(central.data)
        const testView = await api.get("/sedra/customer/auth/providers", keyed(test))
        expect(testView.data).toMatchObject({ customer_auth_v2: true, email: false })
        const link = issueQaLinkToken(jwtSecret(), test.tenant.id, 600).token
        const viaLink = await api.get("/sedra/customer/auth/providers", { headers: { "x-sedra-qa-link": link }, validateStatus: () => true })
        expect(viaLink.data.customer_auth_v2).toBe(true)
        // A link never makes a real business's store request QA.
        const realWithLink = await api.get("/sedra/customer/auth/providers", { headers: { "x-publishable-api-key": real.publishable_key, "x-sedra-qa-link": link }, validateStatus: () => true })
        expect(realWithLink.data.customer_auth_v2).toBe(false)
        const bad = await api.get("/sedra/customer/auth/providers", { headers: { "x-sedra-qa-link": link.slice(0, -2) + "xx" }, validateStatus: () => true })
        expect(bad.data.customer_auth_v2).toBe(false)
      })

      it("phone config in a QA context never reports production and says only test numbers work; central is untouched", async () => {
        const link = issueQaLinkToken(jwtSecret(), test.tenant.id, 600).token
        const qa = await api.get("/sedra/customer/auth/phone/config", { headers: { "x-sedra-qa-link": link }, validateStatus: () => true })
        expect(qa.status).toBe(200)
        expect(qa.data.status).not.toBe("production")
        if (qa.data.status === "test_only") expect(qa.data.qa_test_numbers_only).toBe(true)
        const central = await api.get("/sedra/customer/auth/phone/config", v)
        expect(central.data.qa_test_numbers_only).toBeUndefined()
      })

      describe("the QA storefront link at the public site resolver", () => {
        const addressOf = async (t: any) => (await getContainer().resolve(WEBSITE_MODULE).listWebsites({ tenant_id: t.tenant.id }, { take: 1 }))[0].address as string
        it("a test business does not open publicly; with its own link it does, privately", async () => {
          const addr = await addressOf(test)
          expect((await api.get(`/sedra/sites/resolve?address=${addr}`, v)).status).toBe(404)
          const link = issueQaLinkToken(jwtSecret(), test.tenant.id, 600).token
          const r = await api.get(`/sedra/sites/resolve?address=${addr}&qa=${link}`, v)
          expect(r.status).toBe(200)
          expect(r.data.publishable_key).toBe(test.publishable_key)
          expect(r.headers["cache-control"]).toMatch(/no-store/)
          expect(r.headers["x-robots-tag"]).toMatch(/noindex/)
        })
        it("a link for one test business opens no other business, test or real; expired, forged and unflagged links open nothing", async () => {
          const link = issueQaLinkToken(jwtSecret(), test.tenant.id, 600).token
          expect((await api.get(`/sedra/sites/resolve?address=${await addressOf(other)}&qa=${link}`, v)).status).toBe(404)
          const realAddr = await addressOf(real)
          // A real business resolves publicly (when active) exactly as before, with or without a link, and the link changes nothing about it.
          const plain = await api.get(`/sedra/sites/resolve?address=${realAddr}`, v)
          const withLink = await api.get(`/sedra/sites/resolve?address=${realAddr}&qa=${link}`, v)
          expect(withLink.status).toBe(plain.status)
          expect(withLink.headers["x-robots-tag"]).toBe(plain.headers["x-robots-tag"])
          const forgedForReal = issueQaLinkToken(jwtSecret(), real.tenant.id, 600).token
          const realViaLink = await api.get(`/sedra/sites/resolve?address=${realAddr}&qa=${forgedForReal}`, v)
          expect(realViaLink.headers["cache-control"]).toBe(plain.headers["cache-control"])
          const addr = await addressOf(test)
          expect((await api.get(`/sedra/sites/resolve?address=${addr}&qa=${issueQaLinkToken(jwtSecret(), test.tenant.id, 600, Date.now() - 3 * 3600_000).token}`, v)).status).toBe(404)
          expect((await api.get(`/sedra/sites/resolve?address=${addr}&qa=${link.slice(0, -2)}xx`, v)).status).toBe(404)
          expect((await api.get(`/sedra/sites/resolve?address=${addr}&qa=${issueQaLinkToken("x".repeat(40), test.tenant.id, 600).token}`, v)).status).toBe(404)
          // Unflagging the business ends every link at once: it is a real business again (resolved publicly, as any real one), and the link
          // neither makes it private nor does anything else.
          const c = getContainer()
          await writeTenantSettingKeys(c, test.tenant.id, {}, ["test_business"])
          const after = await api.get(`/sedra/sites/resolve?address=${addr}&qa=${link}`, v)
          const plainAfter = await api.get(`/sedra/sites/resolve?address=${addr}`, v)
          expect(after.status).toBe(plainAfter.status)
          expect(after.headers["cache-control"]).toBe(plainAfter.headers["cache-control"])
          expect(after.headers["x-robots-tag"]).toBeUndefined()
        })
      })
    })

    describe("the other switch values", () => {
      it('"1" still applies D15 to every business; unset is on too; "0" changes nothing', async () => {
        process.env[FLAG] = "1"
        // D15 applies to every business: guest checkout is prohibited (owner 2026-12-04), so the real business that stored
        // guest_checkout=true is refused too (its stored setting is ignored).
        expect((await api.post(`/store/carts/${testCart}/complete`, {}, keyed(test))).status).toBe(401)
        expect((await api.post(`/store/carts/${realCart}/complete`, {}, keyed(real))).status).toBe(401)
        delete process.env[FLAG] // sign-in-first is the default: the same as "1"
        expect((await api.post(`/store/carts/${realCart}/complete`, {}, keyed(real))).status).toBe(401)
        expect((await api.get("/sedra/customer/auth/providers", keyed(test))).data.customer_auth_v2).toBe(true)
        for (const off of ["0"]) {
          process.env[FLAG] = off
          const r = await api.post(`/store/carts/${testCart}/complete`, {}, keyed(test))
          expect(r.data?.code).not.toBe("sign_in_required")
          expect((await api.get("/sedra/customer/auth/providers", keyed(test))).data.customer_auth_v2).toBe(false)
        }
      })
    })
  },
})
