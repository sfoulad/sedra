import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import {
  addShippingMethodToCartWorkflow,
  createCartWorkflow,
  linkProductsToSalesChannelWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
  updateTaxRegionsWorkflow,
} from "@medusajs/medusa/core-flows"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant, SANDBOX_PROVIDER_ID, SEDRA_TAX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { listOptions } from "../../src/lib/foulad/capabilities/delivery"
import { setVatRegistration } from "../../src/lib/foulad/vat"
import { assertTaxPointCurrent } from "../../src/lib/foulad/tax-point-guard"
import { businessDateOf } from "../../src/lib/foulad/tax-decision"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)
// Written for the pre-v2 path (flag unset meant off). Sign-in-first is the default since 2026-12-05; pin the opt-out so this suite keeps testing what it tested.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

/**
 * (Effective dates, #338.) Real carts through the Sedra tax provider: scheduled, started, deregistered, a cart priced
 * before the start date and completed after it, and the business-timezone boundary.
 *
 * Original header: VAT by registration status (owner directive 2026-12-01), on real Postgres: the Bahrain tax region uses the Sedra
 * VAT provider; a business that has not recorded a VAT registration (the default) is charged no VAT; a registered one
 * keeps 10 % on top of exclusive prices, shipping included; a marketplace cart is decided per line; orders already
 * placed keep their tax.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("VAT by registration effective dates", () => {
      let shop: any
      let merchant: any
      let shopVariant: string
      let merchantProduct: string
      let merchantVariant: string
      let standard: string
      let pickup: string
      const address = { first_name: "Test", last_name: "Buyer", address_1: "Road 2803, Block 428", city: "Seef", country_code: "bh" }

      const owner = () => ({ type: "user" as const, id: "user_it_vat_owner", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const, [merchant.tenant.id]: "owner" as const } })
      const product = async (tenant: string, title: string, price: number) => {
        const r: any = await invokeCapability(getContainer(), owner(), { capability: "catalog.products.create", tenant, input: { title, status: "published", variants: [{ price, initial_stock: 50 }] }, idempotency_key: `it-vat-${tenant}-${title}` }, { channel: "app" })
        expect(r.ok).toBe(true)
        const { data: [p] }: any = await getContainer().resolve("query").graph({ entity: "product", fields: ["id", "variants.id"], filters: { id: r.data.id } })
        return { id: p.id as string, variant: p.variants[0].id as string }
      }
      const cart = async (items: { variant_id: string; quantity: number }[], optionId = standard): Promise<any> => {
        const c = getContainer()
        const { result } = await createCartWorkflow(c).run({ input: { region_id: shop.region_id, sales_channel_id: shop.sales_channel_id, currency_code: "bhd", email: "shopper@sedra-it.invalid", shipping_address: address, items } as any })
        await addShippingMethodToCartWorkflow(c).run({ input: { cart_id: result.id, options: [{ id: optionId }] } })
        const { data: [x] }: any = await c.resolve("query").graph({
          entity: "cart",
          fields: ["id", "tax_total", "item_tax_total", "shipping_tax_total", "item_subtotal", "shipping_subtotal", "items.id", "items.product_id", "items.tax_lines.*", "shipping_methods.tax_lines.*"],
          filters: { id: result.id },
        })
        return x
      }

      beforeEach(async () => {
        const c = getContainer()
        shop = await provisionTenant(c, { handle: "vatshop", name: "VAT Shop", settings: { test_business: true } })
        merchant = await provisionTenant(c, { handle: "vatmerch", name: "VAT Merchant", settings: { test_business: true } })
        shopVariant = (await product("vatshop", "Shop Mug", 5)).variant
        const m = await product("vatmerch", "Merchant Lamp", 20)
        merchantProduct = m.id
        merchantVariant = m.variant
        const opts = await listOptions({ container: c, tenantId: shop.tenant.id, vendorId: null, actor: null })
        standard = opts.find((o: any) => o.name === "Standard delivery")!.id
        pickup = opts.find((o: any) => o.name === "Pickup")!.id
      })

      const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
      const today = () => businessDateOf({ timezone: "Asia/Bahrain" })
      const NUMBER = "200000000000003"
      const setTz = async (tz: string) => {
        await getContainer().resolve("__pg_connection__").raw(`update foulad_tenant set timezone = ? where id = ?`, [tz, shop.tenant.id])
      }
      /** Writes settings.vat directly, as if the recorded dates were reached by the passing of time (no recalculation). */
      const setVatRaw = async (vat: any) => {
        await getContainer().resolve("__pg_connection__").raw(`update foulad_tenant set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{vat}', ?::jsonb, true) where id = ?`, [JSON.stringify(vat), shop.tenant.id])
      }

      it("(1) scheduled (effective_from in the future): no VAT on items or shipping", async () => {
        await setVatRegistration(getContainer(), shop.tenant.id, { registered: true, number: NUMBER, effective_from: addDays(today(), 3) }, "user:it")
        const x = await cart([{ variant_id: shopVariant, quantity: 2 }])
        expect(Number(x.tax_total)).toBe(0)
        expect(x.items[0].tax_lines ?? []).toEqual([])
        expect(x.shipping_methods[0].tax_lines ?? []).toEqual([])
      })

      it("(2) the same business once effective_from has passed (and on the day itself): 10 % on items and shipping", async () => {
        for (const from of [addDays(today(), -1), today()]) {
          await setVatRaw({ registered: true, number: NUMBER, effective_from: from, effective_to: null })
          const x = await cart([{ variant_id: shopVariant, quantity: 2 }])
          expect(Number(x.item_tax_total)).toBeCloseTo(1, 3)
          expect(Number(x.shipping_tax_total)).toBeCloseTo(0.15, 3)
        }
      })

      it("(3) deregistered (effective_to in the past): no VAT on a new cart; still registered on the end date itself", async () => {
        await setVatRaw({ registered: false, number: null, effective_from: addDays(today(), -400), effective_to: addDays(today(), -1) })
        const x = await cart([{ variant_id: shopVariant, quantity: 2 }])
        expect(Number(x.tax_total)).toBe(0)
        await setVatRaw({ registered: false, number: null, effective_from: addDays(today(), -400), effective_to: today() })
        const y = await cart([{ variant_id: shopVariant, quantity: 2 }])
        expect(Number(y.tax_total)).toBeCloseTo(1.15, 3) // registered up to and including effective_to
      })

      it("a registration without effective_from keeps charging VAT (existing behaviour)", async () => {
        await setVatRaw({ registered: true, number: NUMBER })
        const x = await cart([{ variant_id: shopVariant, quantity: 2 }])
        expect(Number(x.tax_total)).toBeCloseTo(1.15, 3)
      })

      it("business-timezone boundary: the same effective_from is started in a zone ahead of UTC and still scheduled in a zone behind it", async () => {
        const ahead = businessDateOf({ timezone: "Pacific/Kiritimati" }) // UTC+14
        const behind = businessDateOf({ timezone: "Pacific/Pago_Pago" }) // UTC-11
        expect(ahead > behind).toBe(true)
        await setVatRaw({ registered: true, number: NUMBER, effective_from: ahead, effective_to: null })
        await setTz("Pacific/Kiritimati")
        expect(Number((await cart([{ variant_id: shopVariant, quantity: 2 }])).tax_total)).toBeCloseTo(1.15, 3)
        await setTz("Pacific/Pago_Pago")
        expect(Number((await cart([{ variant_id: shopVariant, quantity: 2 }])).tax_total)).toBe(0)
      })

      const store = () => ({ headers: { "x-publishable-api-key": shop.publishable_key }, validateStatus: () => true })
      const startCheckout = async (withSession: boolean) => {
        const r = await api.post("/store/carts", { region_id: shop.region_id, email: "shopper@sedra-it.invalid", shipping_address: address, items: [{ variant_id: shopVariant, quantity: 2 }], metadata: { sedra_test_checkout: true } }, store())
        expect(r.status).toBe(200)
        const cartId: string = r.data.cart.id
        expect((await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickup }, store())).status).toBe(200)
        if (withSession) await openSession(cartId)
        return cartId
      }
      const openSession = async (cartId: string) => {
        const pc = await api.post("/store/payment-collections", { cart_id: cartId }, store())
        expect((await api.post(`/store/payment-collections/${pc.data.payment_collection.id}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, store())).status).toBe(200)
      }
      const cartTax = async (cartId: string) => Number((await getContainer().resolve("query").graph({ entity: "cart", fields: ["id", "tax_total"], filters: { id: cartId } })).data[0].tax_total)

      it("(4a) held across effective_from with a PENDING (not authorised) payment session: refused (tax_point_changed), recalculated with the payment refreshed, no order; the retry completes with VAT", async () => {
        await setVatRaw({ registered: true, number: NUMBER, effective_from: addDays(today(), 1), effective_to: null })
        const cartId = await startCheckout(true)
        expect(await cartTax(cartId)).toBe(0)
        await setVatRaw({ registered: true, number: NUMBER, effective_from: today(), effective_to: null }) // the start date is reached, no recalculation ran
        const refused = await api.post(`/store/carts/${cartId}/complete`, {}, store())
        expect(refused.data?.type).not.toBe("order")
        expect(JSON.stringify(refused.data)).toMatch(/tax_point_changed/)
        const { data: orders }: any = await getContainer().resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
        expect(orders).toEqual([])
        // The recalculation runs once the refused completion has released the cart lock.
        for (let i = 0; i < 20 && Math.abs((await cartTax(cartId)) - 1) > 0.001; i++) await new Promise((r) => setTimeout(r, 500))
        expect(await cartTax(cartId)).toBeCloseTo(1, 3)
        // The refreshed payment collection dropped the pending session (its amount was stale): the shopper pays the new total.
        const stale = await api.post(`/store/carts/${cartId}/complete`, {}, store())
        expect(stale.data?.type).not.toBe("order")
        await openSession(cartId)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, store())
        expect(done.data.type).toBe("order")
        expect(Number(done.data.order.tax_total)).toBeCloseTo(1, 3)
      })

      it("(4e) held across effective_from with an AUTHORISED payment: refused and the authorised amount is never changed; no order", async () => {
        await setVatRaw({ registered: true, number: NUMBER, effective_from: addDays(today(), 1), effective_to: null })
        const cartId = await startCheckout(true)
        await getContainer().resolve("__pg_connection__").raw(`update payment_session set status = 'authorized' where payment_collection_id in (select payment_collection_id from cart_payment_collection where cart_id = ?)`, [cartId])
        await setVatRaw({ registered: true, number: NUMBER, effective_from: today(), effective_to: null })
        await expect(assertTaxPointCurrent(getContainer(), cartId)).rejects.toThrow(/tax_point_changed/)
        expect(await cartTax(cartId)).toBe(0) // not recalculated: the customer authorised this amount
        const { data: orders }: any = await getContainer().resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
        expect(orders).toEqual([])
      })

      it("(4b) held across effective_from with NO live payment session: the guard refuses and recalculates the cart at once, so the retry completes with VAT", async () => {
        await setVatRaw({ registered: true, number: NUMBER, effective_from: addDays(today(), 1), effective_to: null })
        const cartId = await startCheckout(false)
        expect(await cartTax(cartId)).toBe(0)
        await setVatRaw({ registered: true, number: NUMBER, effective_from: today(), effective_to: null })
        // Medusa itself refuses to complete a cart with no payment collection before our hook runs, so the guard is exercised directly.
        await expect(assertTaxPointCurrent(getContainer(), cartId)).rejects.toThrow(/tax_point_changed/)
        expect(await cartTax(cartId)).toBeCloseTo(1, 3)
        await assertTaxPointCurrent(getContainer(), cartId) // now agrees: no refusal
        await openSession(cartId)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, store())
        expect(done.data.type).toBe("order")
        expect(Number(done.data.order.tax_total)).toBeCloseTo(1, 3)
      })

      it("(4c) a cart that already agrees with today's decision completes untouched (the check never changes an unaffected order)", async () => {
        await setVatRaw({ registered: true, number: NUMBER, effective_from: addDays(today(), -5), effective_to: null })
        const cartId = await startCheckout(true)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, store())
        expect(done.data.type).toBe("order")
        expect(Number(done.data.order.tax_total)).toBeCloseTo(1, 3)
      })

      it("(4d) deregistration reached while the cart was held: refused, not completed with VAT for a business that no longer charges it", async () => {
        await setVatRaw({ registered: false, number: null, effective_from: addDays(today(), -400), effective_to: today() })
        const cartId = await startCheckout(true)
        expect(await cartTax(cartId)).toBeCloseTo(1, 3)
        await setVatRaw({ registered: false, number: null, effective_from: addDays(today(), -400), effective_to: addDays(today(), -1) })
        const refused = await api.post(`/store/carts/${cartId}/complete`, {}, store())
        expect(refused.data?.type).not.toBe("order")
        expect(JSON.stringify(refused.data)).toMatch(/tax_point_changed/)
      })
    })
  },
})
