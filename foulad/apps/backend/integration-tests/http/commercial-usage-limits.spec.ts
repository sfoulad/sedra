import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { assignPlan } from "../../src/lib/foulad/plans"
import { invalidateModuleGate } from "../../src/lib/foulad/business-modules"
import { assertCartOrderAllowance, assertReservationAllowance, assertUsage, calendarMonthBahrain, countUsage, usageSnapshot } from "../../src/lib/foulad/usage-limits"
import { OfferSchema } from "../../src/lib/foulad/commercial-catalogue"

jest.setTimeout(240 * 1000)

/**
 * Package usage limits on real Postgres: products (concurrent creates cannot pass the limit), monthly orders (counting
 * rules, shopper checkout overflow, no plan details for shoppers), monthly reservations (counting rules, advisory lock),
 * and nothing deleted over a limit.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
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
        shop = await provisionTenant(getContainer(), { handle: `ul-shop-${Date.now()}`, name: "Usage Shop", currency_code: "bhd" } as any)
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

      it("monthly reservations: expired holds and reschedules do not count; the lock serialises concurrent holds", async () => {
        const c = getContainer()
        await plan({ monthly_reservations: 3 }, 0)
        await booking("confirmed")
        await booking("cancelled")
        await booking("expired")
        await booking("confirmed", { rescheduled_from_id: "bkg_prev" })
        expect(await countUsage(c, shop.tenant.id, "monthly_reservations")).toBe(2)
        const knex = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const attempt = () => knex.transaction(async (trx: any) => {
          await assertReservationAllowance(c, trx, shop.tenant.id, false)
          await booking("hold")
        }).then(() => "ok", (e: any) => e?.details?.reason)
        const results = await Promise.all([attempt(), attempt(), attempt()])
        expect(results.filter((r) => r === "ok")).toHaveLength(1)
        expect(results.filter((r) => r === "plan_limit_reached")).toHaveLength(2)
        // Online channel: shopper message, no plan details.
        const online = await knex.transaction((trx: any) => assertReservationAllowance(c, trx, shop.tenant.id, true)).catch((x: any) => x)
        expect(online).toMatchObject({ details: { reason: "capacity_reached", code: "store_unavailable", channel: "booking" } })
      })

      it("billing month is the calendar month in Bahrain time", () => {
        const p = calendarMonthBahrain(new Date("2026-12-31T22:30:00Z"))
        expect(p.start.toISOString()).toBe("2026-12-31T21:00:00.000Z")
        expect(p.end.toISOString()).toBe("2027-01-31T21:00:00.000Z")
      })
    })
  },
})
