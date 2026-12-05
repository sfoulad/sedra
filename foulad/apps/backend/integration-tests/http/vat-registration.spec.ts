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
import { recalcAfterVatChange, setVatRegistration } from "../../src/lib/foulad/vat"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)
// Written for the pre-v2 path (flag unset meant off). Sign-in-first is the default since 2026-12-05; pin the opt-out so this suite keeps testing what it tested.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

/**
 * VAT by registration status (owner directive 2026-12-01), on real Postgres: the Bahrain tax region uses the Sedra
 * VAT provider; a business that has not recorded a VAT registration (the default) is charged no VAT; a registered one
 * keeps 10 % on top of exclusive prices, shipping included; a marketplace cart is decided per line; orders already
 * placed keep their tax.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("VAT by registration status", () => {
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

      it("the Bahrain tax region uses the Sedra VAT provider; the rate is unchanged", async () => {
        const regions: any[] = await getContainer().resolve(Modules.TAX).listTaxRegions({ country_code: "bh" }, { relations: ["tax_rates"] })
        expect(regions.map((r: any) => r.provider_id)).toEqual([SEDRA_TAX_PROVIDER_ID])
        expect(regions[0].tax_rates.find((r: any) => r.is_default)).toMatchObject({ rate: 10, code: "VAT" })
      })

      it("a manual revert to tp_system (rollback runbook) is never undone by provisioning", async () => {
        const c = getContainer()
        const [r]: any[] = await c.resolve(Modules.TAX).listTaxRegions({ country_code: "bh", parent_id: null } as any)
        await updateTaxRegionsWorkflow(c).run({ input: [{ id: r.id, provider_id: "tp_system" }] as any })
        try {
          await provisionTenant(c, { handle: "vatthree", name: "VAT Three", settings: { test_business: true } })
          const after: any[] = await c.resolve(Modules.TAX).listTaxRegions({ country_code: "bh", parent_id: null } as any)
          expect(after.map((x: any) => x.provider_id)).toEqual(["tp_system"])
        } finally {
          await updateTaxRegionsWorkflow(c).run({ input: [{ id: r.id, provider_id: SEDRA_TAX_PROVIDER_ID }] as any })
        }
      })

      it("registering recalculates the business's open carts (no cart completes under the old status)", async () => {
        const x = await cart([{ variant_id: shopVariant, quantity: 2 }])
        expect(Number(x.tax_total)).toBe(0)
        await setVatRegistration(getContainer(), shop.tenant.id, { registered: true, number: "200000000000003" }, "user:it")
        await recalcAfterVatChange(getContainer(), shop.tenant.id)
        const { data: [y] }: any = await getContainer().resolve("query").graph({ entity: "cart", fields: ["id", "tax_total"], filters: { id: x.id } })
        expect(Number(y.tax_total)).toBeCloseTo(1.15, 3)
        await setVatRegistration(getContainer(), shop.tenant.id, { registered: false }, "user:it")
        await recalcAfterVatChange(getContainer(), shop.tenant.id)
        const { data: [z] }: any = await getContainer().resolve("query").graph({ entity: "cart", fields: ["id", "tax_total"], filters: { id: x.id } })
        expect(Number(z.tax_total)).toBe(0)
      })

      it("default (not registered): no VAT on items or shipping", async () => {
        const x = await cart([{ variant_id: shopVariant, quantity: 2 }])
        expect(Number(x.tax_total)).toBe(0)
        expect(x.items[0].tax_lines ?? []).toEqual([])
        expect(x.shipping_methods[0].tax_lines ?? []).toEqual([])
      })

      it("registered: 10 % added on top of items and shipping", async () => {
        await setVatRegistration(getContainer(), shop.tenant.id, { registered: true, number: "200000000000003" }, "user:it")
        const x = await cart([{ variant_id: shopVariant, quantity: 2 }])
        expect(x.items[0].tax_lines.map((l: any) => [l.code, Number(l.rate)])).toEqual([["VAT", 10]])
        expect(x.shipping_methods[0].tax_lines.map((l: any) => [l.code, Number(l.rate)])).toEqual([["VAT", 10]])
        expect(Number(x.item_tax_total)).toBeCloseTo(1, 3) // 2 x 5.000 x 10 %
        expect(Number(x.shipping_tax_total)).toBeCloseTo(0.15, 3) // 1.500 x 10 %
        expect(Number(x.tax_total)).toBeCloseTo(1.15, 3)
      })

      it("marketplace cart: VAT per line from the business that owns the item; shipping follows the storefront", async () => {
        const c = getContainer()
        // The merchant's product is sold on the shop's storefront (as a published marketplace listing would be).
        await linkProductsToSalesChannelWorkflow(c).run({ input: { id: shop.sales_channel_id, add: [merchantProduct] } })
        await linkSalesChannelsToStockLocationWorkflow(c).run({ input: { id: merchant.stock_location_id, add: [shop.sales_channel_id] } })
        await setVatRegistration(c, merchant.tenant.id, { registered: true, number: "200000000000003" }, "user:it")
        const x = await cart([{ variant_id: shopVariant, quantity: 1 }, { variant_id: merchantVariant, quantity: 1 }])
        const byProduct = Object.fromEntries(x.items.map((i: any) => [i.product_id, (i.tax_lines ?? []).length]))
        expect(byProduct).toEqual({ [merchantProduct]: 1, [x.items.find((i: any) => i.product_id !== merchantProduct).product_id]: 0 })
        expect(x.shipping_methods[0].tax_lines ?? []).toEqual([]) // the shop (storefront owner) is not registered
        expect(Number(x.tax_total)).toBeCloseTo(2, 3) // 20.000 x 10 %
      })

      it("orders already placed keep their tax when the registration changes", async () => {
        const store = { headers: { "x-publishable-api-key": shop.publishable_key }, validateStatus: () => true }
        const r = await api.post("/store/carts", { region_id: shop.region_id, email: "shopper@sedra-it.invalid", shipping_address: address, items: [{ variant_id: shopVariant, quantity: 1 }], metadata: { sedra_test_checkout: true } }, store)
        expect(r.status).toBe(200)
        const cartId = r.data.cart.id
        expect((await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickup }, store)).status).toBe(200)
        const pc = await api.post("/store/payment-collections", { cart_id: cartId }, store)
        expect((await api.post(`/store/payment-collections/${pc.data.payment_collection.id}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, store)).status).toBe(200)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, store)
        expect(done.data.type).toBe("order")
        expect(Number(done.data.order.tax_total)).toBe(0)
        await setVatRegistration(getContainer(), shop.tenant.id, { registered: true, number: "200000000000003" }, "user:it")
        const { data: [o] }: any = await getContainer().resolve("query").graph({ entity: "order", fields: ["id", "tax_total", "items.tax_lines.*"], filters: { id: done.data.order.id } })
        expect(Number(o.tax_total)).toBe(0)
        expect(o.items[0].tax_lines ?? []).toEqual([])
      })
    })
  },
})
