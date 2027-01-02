import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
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

      // Exercise one continuous order history, without a gateway, captures or payment records.
      // All fixtures belong to this spec's disposable test business.
      describe("cash at pickup, before collection", () => {
        const pickupCart = async (quantity: number) => {
          const id = await newCart(signedIn(), quantity)
          const shipping = await api.post(`/store/carts/${id}/shipping-methods`, { option_id: pickupId }, signedIn())
          expect(shipping.status).toBe(200)
          return { id, lineId: shipping.data.cart.items[0].id as string }
        }
        const collection = async (id: string) => {
          const result = await api.post("/store/payment-collections", { cart_id: id }, signedIn())
          expect(result.status).toBe(200)
          return result.data.payment_collection.id as string
        }
        const session = (id: string, cfg: ReturnType<typeof signedIn>) =>
          api.post(`/store/payment-collections/${id}/payment-sessions`, { provider_id: "pp_offline_sedra", data: { method: "cash_at_pickup" } }, cfg)

        const complete = async (cartId: string, pc: string, quantity: number) => {
          const cfg = await confirmed(cartId)
          expect((await session(pc, cfg)).status).toBe(200)
          // Two tabs submit the same confirmation before either sees a response.
          const submit = () => api.post(`/store/carts/${cartId}/complete`, {}, cfg)
          const [a, b] = await Promise.all([submit(), submit()])
          expect([a.status, b.status]).toEqual([200, 200])
          expect([a.data.type, b.data.type]).toEqual(["order", "order"])
          const id = a.data.order.id as string
          expect(b.data.order.id).toBe(id)
          expect(await orderLinks(cartId)).toEqual([{ order_id: id }])
          expect(await level()).toEqual({ stocked: 5, reserved: quantity })

          const detail = await run("orders.get", { id })
          expect(detail).toMatchObject({
            ok: true,
            data: {
              currency_code: "bhd",
              payment_summary: { payment_state: "not_paid", paid: 0, awaiting_offline_method: "cash_at_pickup" },
              payment_records: [],
              payments: [{ source: "offline", method: "cash_at_pickup", status: "awaiting_payment", captured_amount: 0, refunded_amount: 0 }],
              items_detail: [{ quantity, unit_price: 3.5 }],
            },
          })
          expect(detail.data.payment_summary.outstanding).toBe(detail.data.total)
          expect(detail.data.total).toBeGreaterThan(0)
          return { id, item: detail.data.items_detail[0].id as string }
        }

        beforeEach(async () => {
          const methods = await run("payments.offline_methods.set", { methods: { cash_at_pickup: { enabled: true } } })
          expect(methods.ok).toBe(true)
        })

        it("rejects an outdated review in both languages, accepts the revised cart once and releases its stock once on cancellation", async () => {
          const { id: cartId, lineId } = await pickupCart(1)
          const old = await confirmed(cartId)
          const update = await api.post(`/store/carts/${cartId}/line-items/${lineId}`, { quantity: 2 }, signedIn())
          expect(update.status).toBe(200)
          expect(update.data.cart.items).toMatchObject([{ quantity: 2 }])
          const pc = await collection(cartId)
          const stale = await session(pc, old)
          expect(stale.status).toBe(409)
          const error = stale.data.error.details
          expect(error).toMatchObject({ reason: "total_changed", currency_code: "bhd", confirmation: { can_confirm: true } })
          expect(error.previous_total).toMatch(/^\d+\.\d{3}$/)
          expect(error.new_total).toMatch(/^\d+\.\d{3}$/)
          expect(Number(error.new_total)).toBeGreaterThan(Number(error.previous_total))
          expect(error.changes).toContainEqual(expect.objectContaining({
            kind: "items", message: { en: expect.stringMatching(/items/i), ar: expect.stringMatching(/سلتك/) },
          }))
          expect(await orderLinks(cartId)).toHaveLength(0)
          expect(await level()).toEqual({ stocked: 5, reserved: 0 })

          const { id } = await complete(cartId, pc, 2)
          const request = { order_id: id, reason: "Customer withdrew before collection" }
          // Same database, different merchant. An owner in the second business cannot
          // see or cancel the first one's order, even with the correct order id.
          const other = await provisionTenant(getContainer(), {
            handle: "other-pickup", name: "Other Pickup", settings: { test_business: true },
          })
          const otherOwner = { ...owner(), id: "user_other_pickup", memberships: { [other.tenant.id]: "owner" as const } }
          const asOther = (capability: string, input: Record<string, unknown>) =>
            invoke(getContainer(), otherOwner, {
              tenant: other.tenant.id, capability, input, idempotency_key: `other-pickup-${++n}`,
            }, { channel: "app" })
          expect(await asOther("orders.list", {})).toMatchObject({ ok: true, data: { orders: [], count: 0 } })
          expect(await asOther("orders.get", { id })).toMatchObject({ ok: false, error: { code: "not_found" } })
          expect(await asOther("orders.cancel", request)).toMatchObject({ ok: false, error: { code: "not_found" } })
          expect(await level()).toEqual({ stocked: 5, reserved: 2 })

          const key = `cancel-${id}`
          const cancel = (input = request) => invoke(getContainer(), owner(), {
            tenant: shop.tenant.id, capability: "orders.cancel", input, idempotency_key: key,
          }, { channel: "app" })
          expect(await cancel()).toMatchObject({ ok: true, status: "success", data: { order_id: id, status: "canceled" } })
          expect(await level()).toEqual({ stocked: 5, reserved: 0 })
          expect(await cancel()).toMatchObject({ ok: true, status: "replayed", data: { order_id: id, status: "canceled" } })
          expect(await cancel({ ...request, reason: "Changed payload" })).toMatchObject({ ok: false, error: { code: "idempotency_conflict" } })
          expect(await run("orders.get", { id })).toMatchObject({
            ok: true, data: { status: "canceled", payments: [{ status: "canceled", captured_amount: 0, refunded_amount: 0 }], payment_records: [] },
          })
          expect(await level()).toEqual({ stocked: 5, reserved: 0 })
        })

        it("distinguishes an unpaid pickup return from a refund and restocks only the undamaged unit", async () => {
          const { id: cartId } = await pickupCart(2)
          const { id, item } = await complete(cartId, await collection(cartId), 2)
          const fulfil = await run("orders.fulfillment.create", { order_id: id })
          expect(fulfil.ok).toBe(true)
          const shipment = { order_id: id, fulfillment_id: fulfil.data.fulfillment_id }
          expect(await run("orders.shipment.create", shipment)).toMatchObject({ ok: true, data: { status: "shipped" } })
          expect(await run("orders.delivery.mark_delivered", shipment)).toMatchObject({ ok: true, data: { status: "delivered" } })
          expect(await level()).toEqual({ stocked: 3, reserved: 0 })

          const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
          const options = await pg.raw(`select so.id from shipping_option so join shipping_option_type t
            on t.id = so.shipping_option_type_id where t.code = ? and so.deleted_at is null`, [`${shop.tenant.handle}-return`])
          expect(options.rows).toHaveLength(1)
          const requested = await api.post("/store/returns", {
            order_id: id, items: [{ id: item, quantity: 2 }], return_shipping: { option_id: options.rows[0].id },
          }, signedIn())
          expect(requested.status).toBe(200)
          expect(await level()).toEqual({ stocked: 3, reserved: 0 })
          const returns = await pg.raw('select id from "return" where order_id = ? and deleted_at is null', [id])
          expect(returns.rows).toHaveLength(1)
          const receipt = { return_id: returns.rows[0].id, lines: [{ item_id: item, received_quantity: 1, damaged_quantity: 1 }] }
          expect(await run("orders.returns.confirm_receipt", receipt)).toMatchObject({
            ok: true, data: { order_id: id, fully_received: true, location_id: shop.stock_location_id },
          })
          expect(await level()).toEqual({ stocked: 4, reserved: 0 })
          expect(await run("orders.returns.confirm_receipt", receipt)).toMatchObject({
            ok: false, error: { code: "conflict", details: { reason: "already_received" } },
          })

          // The order was never paid. Even one fils must be refused.
          const refund = await run("payments.refund_record", { order_id: id, method: "cash_at_pickup", amount: 0.001, note: "Uncollected order" })
          expect(refund).toMatchObject({ ok: false, error: { code: "conflict", details: { reason: "exceeds_refundable" } } })
          expect(await run("orders.get", { id })).toMatchObject({
            ok: true, data: { payment_records: [], payments: [{ captured_amount: 0, refunded_amount: 0 }] },
          })
          expect(await level()).toEqual({ stocked: 4, reserved: 0 })
        })
      })
    })
  },
})
