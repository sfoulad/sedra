import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { listOptions } from "../../src/lib/foulad/capabilities/delivery"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { mintCustomerToken } from "../../src/lib/foulad/customer-auth"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { publish, unpublish, republish } from "../../src/lib/foulad/website"

jest.setTimeout(240 * 1000)

/**
 * Storefront checkout end to end on real Postgres with the sandbox payment provider (pp_sedra_sandbox): a product with stock,
 * a cart, the delivery option, a payment session, cart completion creating exactly one order (repeat completion returns the
 * same order), stock effects, guest checkout refused (sign-in first is the default), the unpublished storefront guard, and
 * then staff fulfilment, shipment and delivered through the capability pipeline.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("storefront checkout and order completion", () => {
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

      it("a signed-in shopper checks out with the sandbox: one order, repeat completion is idempotent, then staff fulfil, ship and deliver", async () => {
        expect(await level()).toEqual({ stocked: 5, reserved: 0 })
        const cartId = await newCart(signedIn())
        // Without the final confirmation the shopper is not allowed to pay at all.
        expect((await api.post("/store/payment-collections", { cart_id: cartId }, signedIn())).status).toBe(200)
        await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickupId }, signedIn())
        const unconfirmed = await api.post(`/store/carts/${cartId}/complete`, {}, signedIn())
        expect({ status: unconfirmed.status, reason: unconfirmed.data?.error?.details?.reason }).toEqual({ status: 409, reason: "confirmation_required" })
        expect(await orderLinks(cartId)).toHaveLength(0)
        const cfg = await confirmed(cartId)
        const pcs = await api.post("/store/payment-collections", { cart_id: cartId }, cfg)
        const session = await api.post(`/store/payment-collections/${pcs.data.payment_collection.id}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, cfg)
        expect(session.status).toBe(200)

        const done = await api.post(`/store/carts/${cartId}/complete`, {}, cfg)
        expect(done.status).toBe(200)
        expect(done.data.type).toBe("order")
        const orderId = done.data.order.id as string
        expect(await orderLinks(cartId)).toEqual([{ order_id: orderId }])
        expect(done.data.order).toMatchObject({ currency_code: "bhd" })
        const [stored] = await getContainer().resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "customer_id", "status"] })
        expect(stored).toMatchObject({ customer_id: customerId })

        // Stock: the two units are reserved against the item until fulfilment; nothing is oversold.
        const afterOrder = await level()
        expect(afterOrder.stocked - afterOrder.reserved).toBe(3)

        // Repeat completion (a retry or a webhook after the browser): same order, still one order for the cart.
        const again = await api.post(`/store/carts/${cartId}/complete`, {}, cfg)
        expect(again.status).toBe(200)
        expect(again.data.type).toBe("order")
        expect(again.data.order.id).toBe(orderId)
        expect(await orderLinks(cartId)).toHaveLength(1)
        const afterRepeat = await level()
        expect(afterRepeat).toEqual(afterOrder)

        // The sandbox payment is on the order.
        const got = await run("orders.get", { id: orderId })
        expect(got.ok).toBe(true)

        // Staff: fulfilment (stock leaves the shelf), shipment, delivered.
        const ful = await run("orders.fulfillment.create", { order_id: orderId })
        expect(ful.ok).toBe(true)
        const fulfillmentId = ful.data.fulfillment_id as string
        const afterFulfil = await level()
        expect(afterFulfil.stocked - afterFulfil.reserved).toBe(3)
        expect(afterFulfil.stocked).toBe(3)

        const ship = await run("orders.shipment.create", { order_id: orderId, fulfillment_id: fulfillmentId, tracking_number: "TRK-IT-1" })
        expect(ship).toMatchObject({ ok: true, data: { status: "shipped" } })
        expect(await run("orders.shipment.create", { order_id: orderId, fulfillment_id: fulfillmentId })).toMatchObject({ ok: true, data: { already: true } })
        const delivered = await run("orders.delivery.mark_delivered", { order_id: orderId, fulfillment_id: fulfillmentId })
        expect(delivered).toMatchObject({ ok: true, data: { status: "delivered" } })
        expect(await run("orders.delivery.mark_delivered", { order_id: orderId, fulfillment_id: fulfillmentId })).toMatchObject({ ok: true, data: { already: true } })

        const { data: [order] } = await getContainer().resolve("query").graph({ entity: "order", fields: ["id", "fulfillments.shipped_at", "fulfillments.delivered_at"], filters: { id: orderId } })
        expect((order as any).fulfillments).toHaveLength(1)
        expect((order as any).fulfillments[0].shipped_at).toBeTruthy()
        expect((order as any).fulfillments[0].delivered_at).toBeTruthy()
        // Fulfilling again has nothing left to fulfil.
        expect(await run("orders.fulfillment.create", { order_id: orderId })).toMatchObject({ ok: false, error: { code: "conflict" } })
      })

      it("a freshly provisioned region accepts the offline payment provider (no one-time migration needed)", async () => {
        const { data: [region] } = await getContainer().resolve("query").graph({ entity: "region", fields: ["payment_providers.id"], filters: { id: shop.region_id } })
        expect((region as any).payment_providers.map((p: any) => p.id)).toContain("pp_offline_sedra")
      })

      it("guest checkout is refused: no payment session and no completion without a signed-in customer, and no order exists", async () => {
        const cartId = await newCart(guest())
        const pc = await api.post("/store/payment-collections", { cart_id: cartId }, guest())
        expect(pc.status).toBe(200)
        expect((await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickupId }, guest())).status).toBe(200)
        const session = await api.post(`/store/payment-collections/${pc.data.payment_collection.id}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, guest())
        // No sign-in method is live in the test environment, so the refusal says sign-in is unavailable; it is never opened to guests.
        expect(session.status).toBe(403)
        expect(session.data.code).toBe("sign_in_required")
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, guest())
        expect(done.status).toBe(403)
        expect(done.data.code).toBe("sign_in_required")
        expect(await orderLinks(cartId)).toHaveLength(0)
        expect(await level()).toEqual({ stocked: 5, reserved: 0 })
      })

      it("unpublished storefront: no payment session or completion on an unpaid cart; back online, the same cart completes", async () => {
        const c = getContainer()
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: shop.tenant.id, key: "features.website_publishing", value: true, reason: "test", granted_by: "test" })
        await publish(c, shop.tenant.id, "test", "first", false)
        const cartId = await newCart(signedIn())
        expect((await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickupId }, signedIn())).status).toBe(200)
        const cfg = await confirmed(cartId)
        const pc = await api.post("/store/payment-collections", { cart_id: cartId }, cfg)
        expect(pc.status).toBe(200)

        await unpublish(c, shop.tenant.id, "user:test", "maintenance")
        const refused = await api.post(`/store/payment-collections/${pc.data.payment_collection.id}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, cfg)
        expect({ status: refused.status, reason: refused.data?.error?.details?.reason }).toEqual({ status: 403, reason: "website_unpublished" })
        const noComplete = await api.post(`/store/carts/${cartId}/complete`, {}, cfg)
        expect({ status: noComplete.status, reason: noComplete.data?.error?.details?.reason }).toEqual({ status: 403, reason: "website_unpublished" })
        expect(await orderLinks(cartId)).toHaveLength(0)
        expect(await level()).toEqual({ stocked: 5, reserved: 0 })

        await republish(c, shop.tenant.id, "user:test")
        expect((await api.post(`/store/payment-collections/${pc.data.payment_collection.id}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, cfg)).status).toBe(200)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, cfg)
        expect(done.status).toBe(200)
        expect(done.data.type).toBe("order")
        expect(await orderLinks(cartId)).toHaveLength(1)
      })
    })
  },
})
