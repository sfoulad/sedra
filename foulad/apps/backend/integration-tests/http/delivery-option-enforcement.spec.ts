import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { completeCartWorkflow, linkProductsToSalesChannelWorkflow, linkSalesChannelsToStockLocationWorkflow } from "@medusajs/medusa/core-flows"
import { Modules, PaymentWebhookEvents } from "@medusajs/framework/utils"
import paymentWebhookLocked from "../../src/subscribers/payment-webhook-locked"
import { provisionTenant, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { listOptions } from "../../src/lib/foulad/capabilities/delivery"
import { registerDevice, startVend, confirmVendPayment } from "../../src/lib/foulad/devices"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)
// This suite is about delivery options on a guest cart, the legacy path: sign-in-first is the default now, so pin the opt-out.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

/**
 * Core enforces that a cart's delivery option may still be used, on real Postgres: when it is added
 * (POST /store/carts/:id/shipping-methods), when a payment session is opened and when the cart completes (HTTP and
 * the workflow itself, as a payment webhook completes it). Before the fix only the storefront Worker checked.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("delivery option enforcement", () => {
      let pk: string
      let token: string
      let tenantId: string
      let regionId: string
      let variantId: string
      let opts: Record<string, string>
      let otherBusinessOption: string
      let t: any
      let other: any

      // Set-up runs as the businesses' owner (a person): for API clients, publishing a product and enabling or hiding
      // delivery options are approval requests (MCP-S-02), which is not what this suite tests.
      const invoke = async (cap: string, input: any, key: string, tenant = "dopt") => {
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "owner" as const, [other.tenant.id]: "owner" as const } }
        const r = await invokeCapability(getContainer(), owner, { capability: cap, tenant, input, idempotency_key: key }, { channel: "app" })
        return { status: r.ok && r.status === "success" ? 200 : 400, data: r as any }
      }
      const store = { headers: { "x-publishable-api-key": "" }, validateStatus: () => true }
      const setEnabled = async (id: string, enabled: boolean) => {
        const r = await invoke("delivery.options.update", { id, enabled }, `it-enable-${id}-${enabled}-${Date.now()}`)
        expect(r.status).toBe(200)
        expect(r.data.data.option.enabled).toBe(enabled)
      }
      const newCart = async (variant = variantId) => {
        const r = await api.post("/store/carts", { region_id: regionId, email: "shopper@sedra-it.invalid", items: [{ variant_id: variant, quantity: 1 }], metadata: { sedra_test_checkout: true } }, store)
        expect(r.status).toBe(200)
        return r.data.cart.id as string
      }
      const addMethod = (cartId: string, optionId: string) => api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: optionId }, store)
      const openSession = async (cartId: string) => {
        const pc = await api.post("/store/payment-collections", { cart_id: cartId }, store)
        expect(pc.status).toBe(200)
        return { id: pc.data.payment_collection.id as string, session: () => api.post(`/store/payment-collections/${pc.data.payment_collection.id}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID }, store) }
      }
      const expectRefused = (r: any, cause?: string) => {
        expect({ status: r.status, code: r.data?.code }).toEqual({ status: 409, code: "delivery_option_unavailable" })
        if (cause) expect(r.data.error.details.cause).toBe(cause)
        expect(r.data.error.details.reason).toBe("delivery_option_unavailable")
        expect(r.data.error.user_message.en).toBe("This delivery option is no longer available. Please choose another.")
        expect(r.data.error.user_message.ar).toEqual(expect.any(String))
      }

      beforeEach(async () => {
        const c = getContainer()
        // Test businesses: their web carts pay with the platform sandbox, which real businesses never take
        // (sandbox-payments-real-business.spec.ts).
        t = await provisionTenant(c, { handle: "dopt", name: "Delivery Opt", settings: { test_business: true } })
        other = await provisionTenant(c, { handle: "dotwo", name: "Other Shop", settings: { test_business: true } })
        tenantId = t.tenant.id
        pk = t.publishable_key
        regionId = t.region_id
        store.headers["x-publishable-api-key"] = pk
        const svc: any = c.resolve(TENANT_MODULE)
        const s = generateSecret("fos_ai")
        const client = await svc.createApiClients({ name: "dopt-agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES.filter((x) => x !== "payments:sensitive") } })
        await svc.createTenantMembers({ tenant_id: tenantId, actor_type: "api_client", actor_id: client.id, role: "manager" })
        await svc.createTenantMembers({ tenant_id: other.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        token = s.token
        const p = await invoke("catalog.products.create", { title: "Delivery Mug", status: "published", variants: [{ price: 3.5, initial_stock: 20 }] }, "it-dopt-product")
        expect(p.status).toBe(200)
        const { data: [prod] } = await c.resolve("query").graph({ entity: "product", fields: ["variants.id"], filters: { id: p.data.data.id } })
        variantId = prod.variants[0].id
        const list = await listOptions({ container: c, tenantId, vendorId: null, actor: null })
        opts = Object.fromEntries(list.map((o: any) => [o.name === "Pickup" ? "pickup" : o.name.startsWith("Express") ? "express" : "standard", o.id]))
        otherBusinessOption = (await listOptions({ container: c, tenantId: other.tenant.id, vendorId: null, actor: null }))[0].id
      })

      it("an enabled option can be added and the cart completes", async () => {
        const cartId = await newCart()
        const r = await addMethod(cartId, opts.pickup)
        expect(r.status).toBe(200)
        const pc = await openSession(cartId)
        expect((await pc.session()).status).toBe(200)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, store)
        expect(done.status).toBe(200)
        expect(done.data.type).toBe("order")
      })

      // The signed provider notification completes the cart through the production subscriber and processPaymentWorkflow.
      it.each(["payment.authorized", "payment.captured"])("a %s webhook still places the order of a paid cart that has no receipt email", async (type) => {
        const cartId = await newCart()
        expect((await addMethod(cartId, opts.pickup)).status).toBe(200)
        const paid = await (await openSession(cartId)).session()
        expect(paid.status).toBe(200)
        const session = paid.data.payment_collection.payment_sessions[0]
        const c = getContainer()
        await (c.resolve(Modules.CART) as any).updateCarts(cartId, { email: "phone.0123456789abcdef.abc123@customers.sedra.invalid" })
        const body = { type, session_id: session.id, amount: Number(session.amount) }
        const raw = JSON.stringify(body)
        const sig = crypto.createHmac("sha256", process.env.SANDBOX_PAYMENT_WEBHOOK_SECRET as string).update(raw).digest("hex")
        await paymentWebhookLocked({ event: { name: PaymentWebhookEvents.WebhookReceived, data: { provider: "sedra_sandbox", payload: { data: body, rawData: { type: "Buffer", data: [...Buffer.from(raw)] }, headers: { "x-foulad-sandbox-signature": sig } } } }, container: c } as any)
        const { data: links } = await c.resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
        expect(links).toHaveLength(1)
      })

      it("adding a disabled option is refused with delivery_option_unavailable", async () => {
        await setEnabled(opts.express, false)
        const cartId = await newCart()
        expectRefused(await addMethod(cartId, opts.express))
        const { data: [cart] } = await getContainer().resolve("query").graph({ entity: "cart", fields: ["shipping_methods.id"], filters: { id: cartId } })
        expect(cart.shipping_methods ?? []).toHaveLength(0)
      })

      it("adding another business's option is refused", async () => {
        const cartId = await newCart()
        // Answered like a missing option: no probing of other businesses' option ids.
        expectRefused(await addMethod(cartId, otherBusinessOption), "not_found")
      })

      it("pickup vs delivery: the shopper's chosen mode must match the option (kind_mismatch)", async () => {
        const cartId = await newCart()
        const u = await api.post(`/store/carts/${cartId}`, { metadata: { sedra_test_checkout: true, sedra_checkout: { mode: "delivery" } } }, store)
        expect(u.status).toBe(200)
        expectRefused(await addMethod(cartId, opts.pickup), "kind_mismatch")
        expect((await addMethod(cartId, opts.standard)).status).toBe(200)
      })

      it("marketplace: a vendor's option is usable on a cart with the vendor's item, not on other carts", async () => {
        const c = getContainer()
        // What approving the participation and the listing does (lib/foulad/participation.ts), set up directly.
        const vp = await invoke("catalog.products.create", { title: "Vendor Cup", status: "published", variants: [{ price: 2, initial_stock: 10 }] }, "it-dotwo-product", "dotwo")
        expect(vp.status).toBe(200)
        await (c.resolve(MARKETPLACE_MODULE) as any).createMarketplaceListings({ participation_id: "mpp_it", marketplace_tenant_id: tenantId, merchant_tenant_id: other.tenant.id, kind: "product", item_id: vp.data.data.id, status: "published" })
        await linkProductsToSalesChannelWorkflow(c).run({ input: { id: t.sales_channel_id, add: [vp.data.data.id] } })
        await linkSalesChannelsToStockLocationWorkflow(c).run({ input: { id: other.stock_location_id, add: [t.sales_channel_id] } })
        const { data: [prod] } = await c.resolve("query").graph({ entity: "product", fields: ["variants.id"], filters: { id: vp.data.data.id } })

        const vendorCart = await newCart(prod.variants[0].id)
        const ok = await addMethod(vendorCart, otherBusinessOption)
        expect(ok.status).toBe(200)
        const ownerOnlyCart = await newCart()
        expectRefused(await addMethod(ownerOnlyCart, otherBusinessOption), "not_found")
      })

      it("vending machine: its own cart completes with the vend option; a web cart cannot use it (device_only)", async () => {
        const c = getContainer()
        const { device } = await registerDevice(c, tenantId, { code: "VM1", name: "Machine 1" })
        const { data: [v] } = await c.resolve("query").graph({ entity: "variant", fields: ["inventory_items.inventory_item_id"], filters: { id: variantId } })
        await c.resolve(Modules.INVENTORY).createInventoryLevels([{ inventory_item_id: (v as any).inventory_items[0].inventory_item_id, location_id: device.stock_location_id, stocked_quantity: 5 }])
        const vend = await startVend(c, device, [{ variant_id: variantId, quantity: 1 }])
        // Completion goes through completeCartWorkflow and its validate hook (the delivery option check included).
        const paid = await confirmVendPayment(c, device, vend.vend_id, "it-terminal-ref")
        expect(paid).toMatchObject({ status: "paid", order_id: expect.any(String) })

        const webCart = await newCart()
        expectRefused(await addMethod(webCart, device.config.shipping_option_id), "device_only")
      })

      it("an option disabled after it was chosen: payment session and completion (HTTP and webhook path) are refused", async () => {
        const cartId = await newCart()
        expect((await addMethod(cartId, opts.pickup)).status).toBe(200)
        const pc = await openSession(cartId)
        expect((await pc.session()).status).toBe(200)

        await setEnabled(opts.pickup, false)
        expectRefused(await pc.session())
        expectRefused(await api.post(`/store/carts/${cartId}/complete`, {}, store))
        // Payment webhooks complete the cart through the workflow, without the HTTP middlewares.
        const { errors } = await completeCartWorkflow(getContainer()).run({ input: { id: cartId }, throwOnError: false })
        expect(errors.map((e: any) => e.error?.message).join(" ")).toMatch(/no longer available.*Reason: delivery_option_unavailable/)
        const { data: links } = await getContainer().resolve("query").graph({ entity: "order_cart", fields: ["order_id"], filters: { cart_id: cartId } })
        expect(links).toHaveLength(0)
        // Support can explain the automatic refund: the refusal is in the audit trail with cart, cause and business.
        const audits = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "checkout.complete.delivery_option_refused" })
        expect(audits).toEqual(expect.arrayContaining([expect.objectContaining({ tenant_id: tenantId, status: "denied", input_redacted: expect.objectContaining({ cart_id: cartId, cause: "disabled", option_id: opts.pickup }) })]))

        // Re-enabled: the same cart completes.
        await setEnabled(opts.pickup, true)
        const done = await api.post(`/store/carts/${cartId}/complete`, {}, store)
        expect(done.status).toBe(200)
        expect(done.data.type).toBe("order")
      })
    })
  },
})
