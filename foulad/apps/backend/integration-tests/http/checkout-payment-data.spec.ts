import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { listOptions } from "../../src/lib/foulad/capabilities/delivery"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { mintCustomerToken } from "../../src/lib/foulad/customer-auth"
import { updateRegionsWorkflow } from "@medusajs/medusa/core-flows"

jest.setTimeout(240 * 1000)

/** Payment session data sent by a shopper never carries server-side payment state. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("shopper payment session data", () => {
      let shop: any
      let pk: string
      let variantId: string
      let inventoryItemId: string
      let pickupId: string
      let customerId: string
      let token: string
      let n = 0
      const owner = () => ({ type: "user" as const, id: "user_it_co_owner", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const } })
      const run = (cap: string, input: any) => invoke(getContainer(), owner(), { capability: cap, tenant: shop.tenant.id, input, idempotency_key: `it-co-${++n}-${Date.now()}` }, { channel: "app" }) as Promise<any>
      const signedIn = () => ({ headers: { "x-publishable-api-key": pk, authorization: `Bearer ${token}` }, validateStatus: () => true })
      /** Signed-in requests that carry the shopper's final confirmation (the order review step): sign-in-first checkout requires it. */
      const confirmed = async (cartId: string) => {
        const r = await api.post(`/store/sedra/carts/${cartId}/checkout-confirmation`, {}, signedIn())
        expect(r.status).toBe(200)
        expect(r.data.confirmation.can_confirm).toBe(true)
        const cfg = signedIn()
        ;(cfg.headers as any)["x-sedra-checkout-confirmation"] = r.data.confirmation.token
        return cfg
      }
      const guest = () => ({ headers: { "x-publishable-api-key": pk }, validateStatus: () => true })
      const level = async () => {
        const [l] = await getContainer().resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: inventoryItemId }, { take: 5 })
        return { stocked: Number((l as any).stocked_quantity), reserved: Number((l as any).reserved_quantity) }
      }
      const orderLinks = async (cartId: string) => (await getContainer().resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })).data as any[]
      const newCart = async (cfg: any, quantity = 2) => {
        const r = await api.post("/store/carts", { region_id: shop.region_id, email: "shopper@sedra-it.invalid", items: [{ variant_id: variantId, quantity }], metadata: { sedra_test_checkout: true } }, cfg)
        expect(r.status).toBe(200)
        return r.data.cart.id as string
      }
      const withPayment = async (cartId: string, cfg0: any) => {
        const cfg = cfg0.headers.authorization ? await confirmed(cartId) : cfg0
        const sm = await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickupId }, cfg)
        if (sm.status !== 200) throw new Error(`shipping ${sm.status} ${JSON.stringify(sm.data)}`)
        const pc = await api.post("/store/payment-collections", { cart_id: cartId }, cfg)
        expect(pc.status).toBe(200)
        const session = await api.post(`/store/payment-collections/${pc.data.payment_collection.id}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, cfg)
        if (session.status !== 200) throw new Error(`session ${session.status} ${JSON.stringify(session.data)}`)
        return { status: session.status, collectionId: pc.data.payment_collection.id as string }
      }

      beforeEach(async () => {
        const c = getContainer()
        // A test business: its web carts pay with the platform sandbox, which real businesses never take.
        shop = await provisionTenant(c, { handle: "coshop", name: "Checkout Shop", settings: { test_business: true } })
        pk = shop.publishable_key
        const p = await run("catalog.products.create", { title: "Checkout Mug", status: "published", variants: [{ price: 3.5, initial_stock: 5 }] })
        expect(p.ok).toBe(true)
        const { data: [prod] } = await c.resolve("query").graph({ entity: "product", fields: ["variants.id", "variants.inventory_items.inventory_item_id"], filters: { id: p.data.id } })
        variantId = (prod as any).variants[0].id
        inventoryItemId = (prod as any).variants[0].inventory_items[0].inventory_item_id
        const opts = await listOptions({ container: c, tenantId: shop.tenant.id, vendorId: null, actor: null })
        pickupId = opts.find((o: any) => o.name === "Pickup")!.id
        const [cu] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email: "shopper@sedra-it.invalid", first_name: "Layla", has_account: true }])
        customerId = cu.id
        const ai = await c.resolve(Modules.AUTH).createAuthIdentities({ provider_identities: [{ provider: "sedra_email", entity_id: cu.email!, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } } as any)
        token = mintCustomerToken(c, cu.id, (ai as any).id, "sedra_email").token
      })

      const openCollection = async () => {
        await updateRegionsWorkflow(getContainer()).run({ input: { selector: { id: shop.region_id }, update: { payment_providers: [SANDBOX_PROVIDER_ID, "pp_system_default", "pp_offline_sedra"] } } })
        const cartId = await newCart(signedIn())
        expect((await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickupId }, signedIn())).status).toBe(200)
        const cfg = await confirmed(cartId)
        const pc = await api.post("/store/payment-collections", { cart_id: cartId }, cfg)
        expect(pc.status).toBe(200)
        return { cartId, cfg, pcId: pc.data.payment_collection.id as string }
      }
      const start = (o: any, provider_id: string, data?: any) => api.post(`/store/payment-collections/${o.pcId}/payment-sessions`, { provider_id, ...(data ? { data } : {}) }, o.cfg)

      it("a method the business does not offer is refused, with or without extra fields", async () => {
        const o = await openCollection()
        const plain = await start(o, "pp_offline_sedra", { method: "bank_transfer" })
        expect(plain.status).toBe(400)
        const claimed = await start(o, "pp_offline_sedra", { method: "bank_transfer", recorded: true })
        expect(claimed.status).toBe(400)
      })

      it("only the known shopper fields reach the payment session", async () => {
        const o = await openCollection()
        const r = await start(o, SANDBOX_PROVIDER_ID, { scenario: "success", recorded: true, gateway_status: "captured", booking_id: "bkg_x", refunds: [] })
        expect(r.status).toBe(200)
        const data = r.data.payment_collection.payment_sessions[0].data
        expect(data.scenario).toBe("success")
        for (const k of ["recorded", "gateway_status", "booking_id", "refunds"]) expect(data).not.toHaveProperty(k)
      })

      it("the manual system provider is not a shopper choice", async () => {
        const o = await openCollection()
        expect((await start(o, "pp_system_default")).status).toBe(400)
      })
    })
  },
})
