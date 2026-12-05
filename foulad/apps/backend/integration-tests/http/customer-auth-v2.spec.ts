import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(240 * 1000)

/**
 * Customer authentication v2 (D15, ADR 0019) over real HTTP and Postgres, in both flag states. Flag off: guests still
 * reach the cart-completion guard's pass-through and the customer email and password routes still answer. Flag on:
 * cart completion refuses a guest (401) on every business, including one that stored guest_checkout=true
 * (guest checkout is prohibited, owner 2026-12-04), the customer email code, password and registration routes answer 403
 * `customer_sign_in_method_retired`, the staff password route is untouched, and the providers answer announces v2.
 * Nothing here sends an email or an SMS or calls an external service.
 */
const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    const saved = process.env[FLAG]
    afterEach(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })
    const store = { headers: { "x-publishable-api-key": "" }, validateStatus: () => true }
    const guestStore = { headers: { "x-publishable-api-key": "" }, validateStatus: () => true }
    let cartId: string
    let guestCartId: string

    beforeEach(async () => {
      const c = getContainer()
      // A business with no checkout setting: under v2 the platform default (sign-in required) applies.
      const t = await provisionTenant(c, { handle: "authv2", name: "Auth V2", settings: { test_business: true } })
      store.headers["x-publishable-api-key"] = t.publishable_key as string
      const svc: any = c.resolve(TENANT_MODULE)
      expect((await svc.retrieveTenant(t.tenant.id)).id).toBe(t.tenant.id)
      const cart = await api.post("/store/carts", { region_id: t.region_id, email: "guest@sedra-it.invalid" }, store)
      expect(cart.status).toBe(200)
      cartId = cart.data.cart.id
      // A business that stored guest_checkout=true before the prohibition (2026-12-04): under v2 the stored value is ignored.
      const g = await provisionTenant(c, { handle: "authv2-guest", name: "Auth V2 Guest", settings: { test_business: true, checkout: { guest_checkout: true } } })
      guestStore.headers["x-publishable-api-key"] = g.publishable_key as string
      const gcart = await api.post("/store/carts", { region_id: g.region_id, email: "guest2@sedra-it.invalid" }, guestStore)
      expect(gcart.status).toBe(200)
      guestCartId = gcart.data.cart.id
    })

    const retired = (r: any) => {
      expect(r.status).toBe(403)
      expect(r.data.error.details.reason).toBe("customer_sign_in_method_retired")
      expect(r.data.error.user_message.ar).toEqual(expect.any(String))
    }

    describe("sign-in-first is the default (switch unset)", () => {
      it("providers announce customer_auth_v2=true and a guest cart is refused", async () => {
        delete process.env[FLAG]
        const r = await api.get("/sedra/customer/auth/providers", { validateStatus: () => true })
        expect(r.status).toBe(200)
        expect(r.data.customer_auth_v2).toBe(true)
        // Refused, never opened to a guest: 401 sign_in_required, or 403 sign_in_unavailable while no method is live here.
        const g = await api.post(`/store/carts/${cartId}/complete`, {}, store)
        expect([401, 403]).toContain(g.status)
        expect(JSON.stringify(g.data)).toMatch(/sign_in_(required|unavailable)/)
      })
    })

    describe("explicit opt-out (SEDRA_CUSTOMER_AUTH_V2=0): legacy behaviour unchanged", () => {
      beforeEach(() => { process.env[FLAG] = "0" })
      it("providers announce customer_auth_v2=false", async () => {
        const r = await api.get("/sedra/customer/auth/providers", { validateStatus: () => true })
        expect(r.status).toBe(200)
        expect(r.data.customer_auth_v2).toBe(false)
      })
      it("a guest cart is not stopped by the sign-in guard (the business allows guests)", async () => {
        const r = await api.post(`/store/carts/${cartId}/complete`, {}, store)
        expect(r.data?.code).not.toBe("sign_in_required")
        expect([401, 403]).not.toContain(r.status)
      })
      it("customer registration over the stock routes is not refused as retired", async () => {
        const r = await api.post("/auth/customer/emailpass/register", { email: "new@sedra-it.invalid", password: "a-long-password-1" }, { validateStatus: () => true })
        expect(r.data?.code).not.toBe("customer_sign_in_method_retired")
        expect(r.status).toBe(200)
      })
    })

    describe("flag on", () => {
      beforeEach(() => {
        process.env[FLAG] = "1"
        // A local test process counts a configured phone method as live (customer-auth-status.ts), so "no method" is not the case here.
        process.env.CUSTOMER_PHONE_SIGNIN = "1"; process.env.FIREBASE_PROJECT_ID = "it-project"
      })
      afterEach(() => { delete process.env.CUSTOMER_PHONE_SIGNIN; delete process.env.FIREBASE_PROJECT_ID })

      it("cart completion refuses a guest with 401 sign_in_required on a business with no checkout setting", async () => {
        const r = await api.post(`/store/carts/${cartId}/complete`, {}, store)
        expect(r.status).toBe(401)
        expect(r.data.code).toBe("sign_in_required")
        expect(r.data.error.details.reason).toBe("sign_in_required")
      })

      it("a business that STORED guest_checkout=true gets no guests either (owner 2026-12-04: the stored setting is ignored, guest checkout is prohibited)", async () => {
        const r = await api.post(`/store/carts/${guestCartId}/complete`, {}, guestStore)
        expect(r.status).toBe(401)
        expect(r.data.code).toBe("sign_in_required")
        const policy = await api.get(`/store/sedra/carts/${guestCartId}/checkout-policy`, guestStore)
        expect(policy.status).toBe(200)
        expect(policy.data.checkout).toMatchObject({ sign_in_required: true, customer_auth_v2: true })
      })

      it("the customer password routes and self-registration are closed (403), the staff route is not matched", async () => {
        const v = { validateStatus: () => true }
        for (const p of ["/auth/customer/emailpass", "/auth/customer/emailpass/register", "/auth/customer/emailpass/reset-password"])retired(await api.post(p, { email: "a@sedra-it.invalid", password: "a-long-password-1" }, v))
        // Medusa's own bearer check answers first on this route: an anonymous request is refused (401) before ours runs,
        // and the only token that could reach it comes from the closed register route.
        const reg = await api.post("/store/customers", { email: "a@sedra-it.invalid" }, store)
        expect([401, 403]).toContain(reg.status)
        const staff = await api.post("/auth/user/emailpass", { email: "nobody@sedra-it.invalid", password: "wrong-password" }, v)
        expect(staff.data?.code).not.toBe("customer_sign_in_method_retired")
        expect(staff.status).toBe(401)
      })

      it("with no method live the same guest cart is refused with 403 sign_in_unavailable (no guest fallback)", async () => {
        delete process.env.CUSTOMER_PHONE_SIGNIN
        const r = await api.post(`/store/carts/${cartId}/complete`, {}, store)
        expect(r.status).toBe(403)
        expect(r.data.error.details.reason).toBe("sign_in_unavailable")
      })

      it("customer email codes are closed in both path families, before anything is sent", async () => {
        const v = { validateStatus: () => true }
        for (const base of ["/sedra/customer/auth/email", "/foulad/customer/auth/email"]) {
          retired(await api.post(`${base}/start`, { email: "a@sedra-it.invalid" }, v))
          retired(await api.post(`${base}/verify`, { email: "a@sedra-it.invalid", code: "123456" }, v))
        }
      })

      it("providers announce v2 and report email off for customers", async () => {
        const r = await api.get("/sedra/customer/auth/providers", { validateStatus: () => true })
        expect(r.status).toBe(200)
        expect(r.data).toMatchObject({ customer_auth_v2: true, email: false })
        expect(r.data.methods.email).toMatchObject({ available: false, status: "off", reason: "not_offered_to_customers" })
      })
    })
  },
})
