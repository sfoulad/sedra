import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { registerDevice, startVend, confirmVendPayment } from "../../src/lib/foulad/devices"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { getSite } from "../../src/lib/foulad/website"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)
// Written for the pre-v2 path (flag unset meant off). Sign-in-first is the default since 2026-12-05; pin the opt-out so this suite keeps testing what it tested.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

/**
 * Sandbox payment methods (pp_sedra_sandbox and the Tap, BENEFIT and CrediMax sandbox providers) belong to test
 * businesses only. A real business that enables a sandbox gateway account does not offer it on its storefront, and a
 * client that asks for a sandbox payment session on its cart anyway is refused (403
 * sandbox_not_available_for_real_business): otherwise a shopper could "pay" with a test card and the business would
 * fulfil an unpaid order. Test businesses keep sandbox as before; live payments stay blocked.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("sandbox payments: test businesses only", () => {
      const SANDBOX_GATEWAYS = ["pp_tap-sandbox_sedra", "pp_benefit-sandbox_sedra", "pp_credimax-sandbox_sedra"]
      let real: any
      let test: any
      let realVariant: string
      let testVariant: string

      const headers = (pk: string) => ({ headers: { "x-publishable-api-key": pk }, validateStatus: () => true })
      const product = async (biz: any, key: string) => {
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [biz.tenant.id]: "owner" as const } }
        const r: any = await invokeCapability(getContainer(), owner, { capability: "catalog.products.create", tenant: biz.tenant.handle, input: { title: `Mug ${key}`, status: "published", variants: [{ price: 3.5, initial_stock: 20 }] }, idempotency_key: `it-sbx-${key}` }, { channel: "app" })
        expect(r.ok).toBe(true)
        const { data: [p] } = await getContainer().resolve("query").graph({ entity: "product", fields: ["variants.id"], filters: { id: r.data.id } })
        return p.variants[0].id as string
      }
      const enableSandboxAccounts = async (tenantId: string) => {
        const now = new Date()
        for (const provider of ["tap", "benefit", "credimax"]) {
          await (getContainer().resolve(MERCHANT_PAYMENTS_MODULE) as any).createMerchantPaymentAccounts({ tenant_id: tenantId, provider, mode: "sandbox", status: "enabled", config: {}, secret_fields: {}, verified_at: now, enabled_at: now })
        }
      }
      const cartWithCollection = async (biz: any, variant: string) => {
        const h = headers(biz.publishable_key)
        const cart = await api.post("/store/carts", { region_id: biz.region_id, email: "shopper@sedra-it.invalid", items: [{ variant_id: variant, quantity: 1 }] }, h)
        expect(cart.status).toBe(200)
        const pc = await api.post("/store/payment-collections", { cart_id: cart.data.cart.id }, h)
        expect(pc.status).toBe(200)
        return { cartId: cart.data.cart.id as string, pcId: pc.data.payment_collection.id as string }
      }
      const session = (biz: any, pcId: string, provider_id: string) => api.post(`/store/payment-collections/${pcId}/payment-sessions`, { provider_id, data: { scenario: "success" } }, headers(biz.publishable_key))
      const reasonOf = (r: any) => r.data?.error?.details?.reason

      const publish = async (biz: any) => {
        const site: any = await getSite(getContainer(), biz.tenant.id)
        await (getContainer().resolve(WEBSITE_MODULE) as any).updateWebsites({ id: site.id, published: site.draft, published_version: 1 })
      }

      beforeEach(async () => {
        const c = getContainer()
        real = await provisionTenant(c, { handle: "sbx-real", name: "Real Shop" })
        test = await provisionTenant(c, { handle: "qa-sbx", name: "QA Sandbox Shop" })
        await enableSandboxAccounts(real.tenant.id)
        await enableSandboxAccounts(test.tenant.id)
        // A real business's public checkout needs a published storefront (N5); these tests are about sandbox, so publish it.
        await publish(real)
        realVariant = await product(real, "real")
        testVariant = await product(test, "test")
      })

      it("a real business's storefront list leaves out every sandbox method, even enabled sandbox accounts", async () => {
        const r = await api.get("/store/sedra/payment-providers", headers(real.publishable_key))
        expect(r.status).toBe(200)
        expect(r.data.payment_providers).toEqual([])
      })

      it("a test business still lists the platform sandbox and its enabled sandbox gateways", async () => {
        const r = await api.get("/store/sedra/payment-providers", headers(test.publishable_key))
        expect(r.status).toBe(200)
        const ids = r.data.payment_providers.map((p: any) => p.id)
        expect(ids).toEqual(expect.arrayContaining([SANDBOX_PROVIDER_ID, "pp_tap-sandbox_sedra", "pp_credimax-sandbox_sedra"]))
        expect(r.data.payment_providers.every((p: any) => p.mode === "sandbox")).toBe(true)
      })

      it("a sandbox payment session on a real business's cart is refused server-side (403)", async () => {
        const { pcId } = await cartWithCollection(real, realVariant)
        for (const pid of [SANDBOX_PROVIDER_ID, ...SANDBOX_GATEWAYS]) {
          const r = await session(real, pcId, pid)
          expect({ pid, status: r.status, reason: reasonOf(r) }).toEqual({ pid, status: 403, reason: "sandbox_not_available_for_real_business" })
        }
        const { data: [pc] } = await getContainer().resolve("query").graph({ entity: "payment_collection", fields: ["payment_sessions.id"], filters: { id: pcId } })
        expect(pc.payment_sessions ?? []).toHaveLength(0)
      })

      it("a test business's cart still opens a sandbox session and completes", async () => {
        const { cartId, pcId } = await cartWithCollection(test, testVariant)
        const opts = await api.get(`/store/shipping-options?cart_id=${cartId}`, headers(test.publishable_key))
        const pickup = opts.data.shipping_options.find((o: any) => /pickup/i.test(o.name)) ?? opts.data.shipping_options[0]
        expect((await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickup.id }, headers(test.publishable_key))).status).toBe(200)
        const r = await session(test, pcId, SANDBOX_PROVIDER_ID)
        expect(r.status).toBe(200)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, headers(test.publishable_key))
        expect(done.status).toBe(200)
        expect(done.data.type).toBe("order")
      })

      it("live gateways stay blocked: refused for a test business (S4) and never opened for a real one", async () => {
        const t = await cartWithCollection(test, testVariant)
        const tr = await session(test, t.pcId, "pp_tap_sedra")
        expect({ status: tr.status, reason: reasonOf(tr) }).toEqual({ status: 403, reason: "test_business_sandbox_only" })
        const r = await cartWithCollection(real, realVariant)
        const rr = await session(real, r.pcId, "pp_tap_sedra")
        expect(rr.status).toBeGreaterThanOrEqual(400)
        const { data: [pc] } = await getContainer().resolve("query").graph({ entity: "payment_collection", fields: ["payment_sessions.id"], filters: { id: r.pcId } })
        expect(pc.payment_sessions ?? []).toHaveLength(0)
      })

      it("backstop: a sandbox session that reached a real business's cart another way never completes (preview marker included)", async () => {
        const { cartId, pcId } = await cartWithCollection(real, realVariant)
        const opts = await api.get(`/store/shipping-options?cart_id=${cartId}`, headers(real.publishable_key))
        expect((await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: opts.data.shipping_options[0].id }, headers(real.publishable_key))).status).toBe(200)
        // The old client-set preview marker no longer unlocks anything for a real business.
        expect((await api.post(`/store/carts/${cartId}`, { metadata: { sedra_test_checkout: true } }, headers(real.publishable_key))).status).toBe(200)
        // Created directly on the payment module, skipping the store middleware (as a session made before this rule).
        await (getContainer().resolve(Modules.PAYMENT) as any).createPaymentSession(pcId, { provider_id: SANDBOX_PROVIDER_ID, currency_code: "bhd", amount: 5, data: { scenario: "success" } })
        const http = await api.post(`/store/carts/${cartId}/complete`, {}, headers(real.publishable_key))
        expect(http.status).toBeGreaterThanOrEqual(400)
        expect(http.status).toBeLessThan(500)
        expect(JSON.stringify(http.data)).toMatch(/sandbox_not_available_for_real_business/)
        const { errors } = await completeCartWorkflow(getContainer()).run({ input: { id: cartId }, throwOnError: false })
        expect(errors.map((e: any) => e.error?.message).join(" ")).toMatch(/Reason: sandbox_not_available_for_real_business/)
        const { data: links } = await getContainer().resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
        expect(links).toHaveLength(0)
      })

      it("a booking deposit's payment collection (no cart): its business decides, real is refused, test is not", async () => {
        const c = getContainer()
        const deposit = async (biz: any, ref: string) => {
          const pc = await (c.resolve(Modules.PAYMENT) as any).createPaymentCollections({ currency_code: "bhd", amount: 5 })
          const at = new Date(Date.now() + 864e5)
          await (c.resolve(BOOKING_MODULE) as any).createBookings({ tenant_id: biz.tenant.id, reference: ref, location_id: "loc_it", service_id: "svc_it", guest: { name: "Guest", email: "guest@sedra-it.invalid" }, starts_at: at, ends_at: at, block_starts_at: at, block_ends_at: at, status: "hold", price: 5, currency_code: "bhd", deposit_amount: 5, paid_amount: 0, payment_mode: "deposit", payment_status: "awaiting_payment", payment_collection_id: pc.id })
          return pc.id as string
        }
        const r = await session(real, await deposit(real, "IT-SBX-R"), SANDBOX_PROVIDER_ID)
        expect({ status: r.status, reason: reasonOf(r) }).toEqual({ status: 403, reason: "sandbox_not_available_for_real_business" })
        const t = await session(test, await deposit(test, "IT-SBX-T"), SANDBOX_PROVIDER_ID)
        expect(reasonOf(t)).not.toBe("sandbox_not_available_for_real_business")
      })

      it("N5: a real business that was never published takes no public order or payment session (generic refusal); staff, device and published carts are unaffected", async () => {
        const c = getContainer()
        const fresh = await provisionTenant(c, { handle: "sbx-new", name: "Never Published Shop" })
        const freshVariant = await product(fresh, "fresh")
        const { cartId, pcId } = await cartWithCollection(fresh, freshVariant)
        const generic = { status: 403, message: "This business is not accepting orders, payments or reservations yet.", code: "business_not_commercially_active" }
        const shape = (r: any) => ({ status: r.status, message: r.data?.error?.message, code: r.data?.error?.details?.code })
        // Public payment session and public completion: refused, no publication or billing state in the body.
        const s = await session(fresh, pcId, "pp_offline_sedra")
        expect(shape(s)).toEqual(generic)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, headers(fresh.publishable_key!))
        expect(shape(done)).toEqual(generic)
        expect(JSON.stringify([s.data, done.data])).not.toMatch(/never_published|publish/i)
        const { data: links } = await c.resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
        expect(links).toHaveLength(0)
        // Authorized internal sale: a staff-recorded manual order is not a public storefront order.
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [fresh.tenant.id]: "owner" as const } }
        const manual: any = await invokeCapability(c, owner, { capability: "orders.create", tenant: fresh.tenant.handle!, input: { contact: { name: "Walk In", phone: "+97333000999" }, items: [{ variant_id: freshVariant, quantity: 1 }] }, idempotency_key: "it-n5-manual" }, { channel: "app" })
        expect(manual.ok).toBe(true)
        // Published storefront: the same shape of cart is not refused for publication.
        const live = await cartWithCollection(real, realVariant)
        expect(shape(await session(real, live.pcId, "pp_offline_sedra")).code).not.toBe("business_not_commercially_active")
      })

      it("vending machines are unaffected: the device's server-side session completes for a real business", async () => {
        const c = getContainer()
        const { device } = await registerDevice(c, real.tenant.id, { code: "VMX", name: "Machine X" })
        const { data: [v] } = await c.resolve("query").graph({ entity: "variant", fields: ["inventory_items.inventory_item_id"], filters: { id: realVariant } })
        await c.resolve(Modules.INVENTORY).createInventoryLevels([{ inventory_item_id: (v as any).inventory_items[0].inventory_item_id, location_id: device.stock_location_id, stocked_quantity: 5 }])
        const vend = await startVend(c, device, [{ variant_id: realVariant, quantity: 1 }])
        const paid = await confirmVendPayment(c, device, vend.vend_id, "it-terminal-ref")
        expect(paid).toMatchObject({ status: "paid", order_id: expect.any(String) })
      })
    })
  },
})
