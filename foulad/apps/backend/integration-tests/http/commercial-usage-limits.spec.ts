import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { assignPlan } from "../../src/lib/foulad/plans"
import { invalidateModuleGate } from "../../src/lib/foulad/business-modules"
import { assertCartOrderAllowance, assertUsage, calendarMonthBahrain, countUsage, usageSnapshot } from "../../src/lib/foulad/usage-limits"
import { createHold } from "../../src/lib/foulad/booking/engine"
import { provisionTenant as provision, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { OfferSchema } from "../../src/lib/foulad/commercial-catalogue"

jest.setTimeout(240 * 1000)
// Written for the pre-v2 path (flag unset meant off). Sign-in-first is the default since 2026-12-05; pin the opt-out so this suite keeps testing what it tested.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

/**
 * Package usage limits on real Postgres: products (concurrent creates cannot pass the limit), monthly orders (counting
 * rules, shopper checkout overflow, no plan details for shoppers), monthly reservations (counting rules, advisory lock),
 * and nothing deleted over a limit.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("commercial usage limits", () => {
      let shop: any
      const owner = () => ({ type: "user" as const, id: "user_it_ul_owner", scopes: "*" as const, platformAdmin: false, memberships: { [shop.tenant.id]: "owner" as const } })
      let n = 0
      const run = (actor: any, capability: string, input: any) =>
        invokeCapability(getContainer(), actor, { capability, tenant: shop.tenant.handle, input, idempotency_key: `it-ul-${++n}-${Date.now()}` }, { channel: "app" }) as Promise<any>
      const plan = async (limits: Record<string, number | null>, overflow = 2, features: Record<string, boolean> = {}) => {
        const code = `ul-${Date.now()}-${++n}`
        await (getContainer().resolve(BUSINESS_MODULE) as any).createPlans({ code, name: code, version: 1, status: "active", classification: "commercial", entitlements: { modules: { "commerce.physical": true, reservations: true }, features, limits }, prices: null, offer: OfferSchema.parse({ internal: { checkout_overflow: overflow } }) })
        await assignPlan(getContainer(), shop.tenant.id, code)
        invalidateModuleGate(shop.tenant.id)
      }
      const product = (title: string) => run(owner(), "catalog.products.create", { title, variants: [{ title: "Default", price: 1 }] })
      const order = (status = "pending", extra: any = {}) => getContainer().resolve(Modules.ORDER).createOrders([{
        email: "ul@example.com", currency_code: "bhd", sales_channel_id: shop.sales_channel_id, region_id: shop.region_id, status, items: [{ title: "x", quantity: 1, unit_price: 1 }], ...extra,
      } as any])
      const booking = (status: string, extra: any = {}) => (getContainer().resolve(BOOKING_MODULE) as any).createBookings({
        tenant_id: shop.tenant.id, reference: `UL${Date.now()}${++n}`, location_id: "loc_x", service_id: "svc_x", starts_at: new Date(), ends_at: new Date(), block_starts_at: new Date(), block_ends_at: new Date(),
        status, price: 1, currency_code: "bhd", deposit_amount: 0, paid_amount: 0, payment_mode: "free", ...extra,
      })

      beforeEach(async () => {
        shop = await provision(getContainer(), { handle: `ul-shop-${Date.now()}`, name: "Usage Shop", currency_code: "bhd" } as any)
      })

      it("products: refuses past the limit, concurrent creates cannot pass it, nothing is deleted", async () => {
        await plan({ products: 3 })
        expect((await product("A")).ok).toBe(true)
        expect((await product("B")).ok).toBe(true)
        const race = await Promise.all([product("C1"), product("C2"), product("C3")])
        expect(race.filter((r) => r.ok)).toHaveLength(1)
        const refused = race.find((r) => !r.ok)
        expect(refused.error).toMatchObject({ code: "forbidden", details: { reason: "plan_limit_reached", limit_key: "limits.products", limit: 3, used: 3 } })
        expect(await countUsage(getContainer(), shop.tenant.id, "products")).toBe(3)
        // Downgrade below usage: products stay, new ones are refused.
        await plan({ products: 1 })
        expect(await countUsage(getContainer(), shop.tenant.id, "products")).toBe(3)
        expect((await run(owner(), "catalog.products.search", {})).ok).toBe(true)
        expect((await product("D")).ok).toBe(false)
        // Unset means unlimited.
        await plan({})
        expect((await product("E")).ok).toBe(true)
      })

      it("monthly orders: cancelled count, drafts do not; shoppers get the overflow without plan details", async () => {
        const c = getContainer()
        await plan({ monthly_orders: 2 }, 1)
        await order("pending")
        await order("canceled")
        await order("draft", { is_draft_order: true })
        expect(await countUsage(c, shop.tenant.id, "monthly_orders")).toBe(2)
        await expect(assertUsage(c, shop.tenant.id, "monthly_orders")).rejects.toMatchObject({ details: { reason: "plan_limit_reached", limit_key: "limits.monthly_orders", limit: 2, used: 2 } })

        const [cart] = await c.resolve(Modules.CART).createCarts([{ currency_code: "bhd", sales_channel_id: shop.sales_channel_id, region_id: shop.region_id }])
        // Overflow 1: one more shopper order may still go through.
        await expect(assertCartOrderAllowance(c, cart.id, { atCompletion: false })).resolves.toBeUndefined()
        await order("pending")
        const e = await assertCartOrderAllowance(c, cart.id, { atCompletion: true }).catch((x) => x)
        expect(e).toMatchObject({ code: "forbidden", details: { reason: "capacity_reached", code: "store_unavailable", channel: "checkout" } })
        expect(JSON.stringify(e.details)).not.toMatch(/limit_key|used|plan/)
        expect(e.userMessage.ar).toBeTruthy()

        const snap = await usageSnapshot(c, shop.tenant.id)
        expect(snap.limits.monthly_orders).toEqual({ used: 3, limit: 2, percent: 150 })
        expect(snap.period.source).toBe("calendar_month")
      })

      it("monthly orders over HTTP: a payment session is refused before it is created; an online session is never refused at completion", async () => {
        const c = getContainer()
        const qa = await provision(c, { handle: `qa-ul-${Date.now()}`, name: "QA Usage Shop", currency_code: "bhd" } as any)
        const h = { headers: { "x-publishable-api-key": qa.publishable_key }, validateStatus: () => true }
        const qaOwner = { type: "user" as const, id: "user_it_ul_qa", scopes: "*" as const, platformAdmin: false, memberships: { [qa.tenant.id]: "owner" as const } }
        const made: any = await invokeCapability(c, qaOwner, { capability: "catalog.products.create", tenant: qa.tenant.handle, input: { title: "Mug", status: "published", variants: [{ price: 3.5, initial_stock: 20 }] }, idempotency_key: `it-ul-qa-${Date.now()}` }, { channel: "app" })
        expect(made.ok).toBe(true)
        const { data: [p] } = await c.resolve("query").graph({ entity: "product", fields: ["variants.id"], filters: { id: made.data.id } })
        const cartWithCollection = async () => {
          const cart = await api.post("/store/carts", { region_id: qa.region_id, email: "shopper@sedra-it.invalid", items: [{ variant_id: p.variants[0].id, quantity: 1 }] }, h)
          expect(cart.status).toBe(200)
          const pc = await api.post("/store/payment-collections", { cart_id: cart.data.cart.id }, h)
          expect(pc.status).toBe(200)
          return { cartId: cart.data.cart.id as string, pcId: pc.data.payment_collection.id as string }
        }
        const sessions = async (pcId: string) => (await c.resolve("query").graph({ entity: "payment_collection", fields: ["payment_sessions.id"], filters: { id: pcId } })).data[0].payment_sessions ?? []
        const setPlan = async (limit: number | null) => {
          const code = `ul-qa-${Date.now()}-${++n}`
          await (c.resolve(BUSINESS_MODULE) as any).createPlans({ code, name: code, version: 1, status: "active", classification: "commercial", entitlements: { modules: { "commerce.physical": true }, features: {}, limits: limit === null ? {} : { monthly_orders: limit } }, prices: null, offer: OfferSchema.parse({ internal: { checkout_overflow: 0 } }) })
          await assignPlan(c, qa.tenant.id, code)
          invalidateModuleGate(qa.tenant.id)
        }
        const orderAt = () => c.resolve(Modules.ORDER).createOrders([{ email: "ul@example.com", currency_code: "bhd", sales_channel_id: qa.sales_channel_id, region_id: qa.region_id, status: "pending", items: [{ title: "x", quantity: 1, unit_price: 1 }] } as any])

        // Under the limit: an online (sandbox) payment session opens.
        await setPlan(1)
        const early = await cartWithCollection()
        const opened = await api.post(`/store/payment-collections/${early.pcId}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID, data: { scenario: "success" } }, h)
        expect(opened.status).toBe(200)
        expect(await sessions(early.pcId)).toHaveLength(1)

        // The limit is reached meanwhile.
        await orderAt()
        expect(await countUsage(c, qa.tenant.id, "monthly_orders")).toBe(1)

        // A new checkout is refused before any payment session exists (no gateway is reached).
        const late = await cartWithCollection()
        const refused = await api.post(`/store/payment-collections/${late.pcId}/payment-sessions`, { provider_id: SANDBOX_PROVIDER_ID, data: { scenario: "success" } }, h)
        expect(refused.status).toBe(403)
        expect(refused.data.error ?? refused.data).toMatchObject({ details: { reason: "capacity_reached", code: "store_unavailable", channel: "checkout" } })
        expect(JSON.stringify(refused.data)).not.toMatch(/limit_key|plan_limit|"used"/)
        expect(await sessions(late.pcId)).toHaveLength(0)

        // The cart that already has an online session is not refused at completion, at or over the limit.
        await expect(assertCartOrderAllowance(c, early.cartId, { atCompletion: true })).resolves.toBeUndefined()
        await orderAt()
        await expect(assertCartOrderAllowance(c, early.cartId, { atCompletion: true })).resolves.toBeUndefined()
        const done = await api.post(`/store/carts/${early.cartId}/complete`, {}, h)
        const reasonOf = (r: any) => (r.data?.error ?? r.data)?.details?.reason
        expect(reasonOf(done)).not.toBe("capacity_reached")
        // A cart without an online session is refused at completion (offline methods, free carts).
        const offline = await api.post(`/store/carts/${late.cartId}/complete`, {}, h)
        expect(offline.status).toBe(403)
        expect(reasonOf(offline)).toBe("capacity_reached")
      })

      it("monthly reservations through createHold: expired holds and reschedules do not count; parallel holds beyond the pool size neither stall nor pass the limit", async () => {
        const c = getContainer()
        const t = shop.tenant.id
        await plan({ monthly_reservations: 4 }, 0)
        await booking("confirmed")
        await booking("cancelled")
        await booking("expired")
        await booking("confirmed", { rescheduled_from_id: "bkg_prev" })
        expect(await countUsage(c, t, "monthly_reservations")).toBe(2)

        const bk = c.resolve(BOOKING_MODULE) as any
        const loc = await bk.createBookingLocations({ tenant_id: t, name: "Main", timezone: "Asia/Bahrain" })
        const staff = await bk.createBookingStaffs({ tenant_id: t, display_name: "Staff", location_ids: [loc.id] })
        const svc = await bk.createBookingServices({ tenant_id: t, name: "Session", price: 0, currency_code: "bhd", duration_min: 30, min_notice_min: 0, max_advance_days: 30, slot_interval_min: 30, location_ids: [loc.id] })
        const rules: any[] = []
        for (let weekday = 0; weekday < 7; weekday++) {
          rules.push({ tenant_id: t, owner_type: "location", owner_id: loc.id, weekday, start_time: "00:00", end_time: "24:00" })
          rules.push({ tenant_id: t, owner_type: "staff", owner_id: staff.id, location_id: loc.id, weekday, start_time: "00:00", end_time: "24:00" })
        }
        await bk.createBookingRules(rules)

        // A connection pool smaller than the number of parallel holds: a hold that needed a second connection while it
        // held the reservation lock would stall here until the acquire timeout.
        const real = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const small = require("knex")({ client: "pg", connection: real.client.config.connection, pool: { min: 0, max: 2, acquireTimeoutMillis: 8000 } })
        const container = { resolve: (k: string, o?: any) => (k === ContainerRegistrationKeys.PG_CONNECTION ? small : c.resolve(k, o)) }
        const base = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 2, 6, 0))
        const hold = (i: number, channel = "app") => createHold({ container, tenantId: t }, {
          serviceId: svc.id, locationId: loc.id, startsAt: new Date(base.getTime() + i * 60 * 60 * 1000), channel,
          ...(channel === "app" ? { staffRecorded: true, guest: { name: "Walk-in", phone: "+15555550123" }, createdBy: "user:user_it_ul_owner" } : { customerId: "cus_it_ul", createdBy: "customer:cus_it_ul" }),
        }).then(() => "ok", (e: any) => e?.details?.reason ?? e?.message)
        try {
          const started = Date.now()
          const results = await Promise.all(Array.from({ length: 6 }, (_, i) => hold(i)))
          expect(Date.now() - started).toBeLessThan(8000)
          expect(results.filter((r) => r === "ok")).toHaveLength(2)
          expect(results.filter((r) => r === "plan_limit_reached")).toHaveLength(4)
          expect(await countUsage(c, t, "monthly_reservations")).toBe(4)
          // Online channel: the shopper message, no plan details.
          const online = await hold(10, "website")
          expect(online).toBe("capacity_reached")
          // Unset limit: no lock and no limit.
          await plan({}, 0)
          expect(await hold(11)).toBe("ok")
        } finally {
          await small.destroy()
        }
      })

      it("billing month is the calendar month in Bahrain time", () => {
        const p = calendarMonthBahrain(new Date("2026-12-31T22:30:00Z"))
        expect(p.start.toISOString()).toBe("2026-12-31T21:00:00.000Z")
        expect(p.end.toISOString()).toBe("2027-01-31T21:00:00.000Z")
      })
    })
  },
})
