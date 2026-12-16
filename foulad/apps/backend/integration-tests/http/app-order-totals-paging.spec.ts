import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"

jest.setTimeout(180 * 1000)

/**
 * Build 15 (D8, additive) on real Postgres through the capability pipeline:
 * - orders.get adds item_subtotal, shipping_subtotal and discount_subtotal, Medusa's own computed totals;
 * - orders.list rows add payment_summary, the same object orders.get returns, computed for the page in one batch;
 * - finance.reconciliation (and GET payments/reconciliation) is paged with count and next_cursor.
 * Another business's orders and payments never appear; vendor seats see only their share, as before.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("app order totals, list payment summary and reconciliation paging", () => {
      let a: any, b: any
      let orderA: string, orderA2: string, orderB: string
      const manager = (id: string, tenant: () => string) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenant()]: "manager" as const } })
      let n = 0
      const run = (actor: any, capability: string, input: any, tenant: string) =>
        invoke(getContainer(), actor, { capability, tenant, input, idempotency_key: `it-d8p-${++n}-${Date.now()}` }, { channel: "test" })

      const mkOrder = async (t: any, title: string) => {
        const [o] = await getContainer().resolve(Modules.ORDER).createOrders([{
          email: "d8p-customer@example.com", currency_code: "bhd", sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending",
          items: [{ title, quantity: 2, unit_price: 5.5, adjustments: [{ code: "SAVE1", amount: 1 }] }, { title: `${title} extra`, quantity: 1, unit_price: 0.75 }],
          shipping_methods: [{ name: "Delivery", amount: 1.25 }],
        } as any])
        return o.id as string
      }

      beforeAll(async () => {
        const c = getContainer()
        const s = Date.now()
        a = await provisionTenant(c, { handle: `d8pa${s}`, name: "D8P A" })
        b = await provisionTenant(c, { handle: `d8pb${s}`, name: "D8P B" })
        orderA = await mkOrder(a, "A item")
        orderA2 = await mkOrder(a, "A second")
        orderB = await mkOrder(b, "B item")
      })

      const tA = () => a.tenant.id, tB = () => b.tenant.id

      it("orders.get returns Medusa's item, shipping and discount subtotals (identity with total holds)", async () => {
        const r: any = await run(manager("user_d8p_a", tA), "orders.get", { id: orderA }, tA())
        expect(r.ok).toBe(true)
        const o = r.data
        expect(o.item_subtotal).toBeCloseTo(11.75, 3) // 2 x 5.5 + 0.75
        expect(o.shipping_subtotal).toBeCloseTo(1.25, 3)
        expect(o.discount_subtotal).toBeCloseTo(1, 3)
        expect(o.total).toBeCloseTo(o.item_subtotal + o.shipping_subtotal + o.tax_total - o.discount_subtotal, 3)
        // Existing fields unchanged.
        for (const k of ["total", "subtotal", "shipping_total", "discount_total", "tax_total", "taxes", "payment_summary", "payments"]) expect(o).toHaveProperty(k)
      })

      it("orders.list rows carry payment_summary equal to orders.get's, and only this business's orders", async () => {
        const list: any = await run(manager("user_d8p_a", tA), "orders.list", { limit: 20, offset: 0 }, tA())
        expect(list.ok).toBe(true)
        const ids = list.data.orders.map((o: any) => o.id)
        expect(ids).toEqual(expect.arrayContaining([orderA, orderA2]))
        expect(ids).not.toContain(orderB)
        expect(list.data.count).toBe(2)
        for (const row of list.data.orders) {
          const got: any = (await run(manager("user_d8p_a", tA), "orders.get", { id: row.id }, tA())).data
          expect(row.payment_summary).toEqual(got.payment_summary)
          expect(row.payment_summary).toMatchObject({ target_type: "order", target_id: row.id, currency_code: "bhd", paid: 0, payment_state: "not_paid" })
        }
        // The other business: its own order only, and A's order is not found there.
        const listB: any = await run(manager("user_d8p_b", tB), "orders.list", { limit: 20, offset: 0 }, tB())
        expect(listB.data.orders.map((o: any) => o.id)).toEqual([orderB])
        const cross: any = await run(manager("user_d8p_b", tB), "orders.get", { id: orderA }, tB())
        expect(cross).toMatchObject({ ok: false, error: { code: "not_found" } })
      })

      it("vendor seats: only their orders, their share as the subtotals, no payment_summary (as before)", async () => {
        const c = getContainer()
        const [full] = await c.resolve(Modules.ORDER).listOrders({ id: orderA }, { relations: ["items"] })
        const mine = (full as any).items.find((i: any) => i.title === "A item")
        await (c.resolve(MARKETPLACE_MODULE) as any).createVendorOrders({ tenant_id: tA(), vendor_id: "ven_d8p", order_id: orderA, item_ids: [mine.id], currency_code: "bhd", subtotal: 10, commission: 1, payout: 9, status: "open" })
        const vendor = { type: "user" as const, id: "user_d8p_vendor", scopes: "*" as const, platformAdmin: false, memberships: { [tA()]: "viewer" as const }, vendorScopes: { [tA()]: "ven_d8p" } }
        const list: any = await run(vendor, "orders.list", { limit: 20, offset: 0 }, tA())
        expect(list.ok).toBe(true)
        expect(list.data.orders.map((o: any) => o.id)).toEqual([orderA])
        expect(list.data.orders[0]).not.toHaveProperty("payment_summary")
        expect(list.data.orders[0].items.map((i: any) => i.id)).toEqual([mine.id])
        const got: any = (await run(vendor, "orders.get", { id: orderA }, tA())).data
        expect(got).toMatchObject({ total: 10, subtotal: 10, item_subtotal: 10, shipping_subtotal: 0, discount_subtotal: 0, payments: [], shipping_methods: [] })
        expect(got).not.toHaveProperty("payment_summary")
        expect((await run(vendor, "orders.get", { id: orderA2 }, tA()))).toMatchObject({ ok: false, error: { code: "not_found" } })
      })

      it("finance.reconciliation pages with count and next_cursor; the first page is unchanged and other businesses never appear", async () => {
        const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const base = Date.now() - 3600e3
        const pay = async (tenant: string, i: number, provider = "pp_tap_sedra") => {
          const id = `pay_d8p_${tenant.slice(-6)}_${i}_${provider.length}`
          await pg.raw(`insert into payment_collection (id, currency_code, amount, raw_amount) values (?, 'bhd', 1, '{"value":"1","precision":20}') on conflict do nothing`, [`pcol_${id}`])
          await pg.raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, payment_collection_id) values (?, 'bhd', 1, '{"value":"1","precision":20}', ?, '{}', ?)`, [`payses_${id}`, provider, `pcol_${id}`])
          await pg.raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, created_at) values (?, 1, '{"value":"1","precision":20}', 'bhd', ?, ?::jsonb, ?, ?, ?)`,
            [id, provider, JSON.stringify({ tenant_id: tenant }), `pcol_${id}`, `payses_${id}`, new Date(base + i * 60e3).toISOString()])
          return id
        }
        const mineIds: string[] = []
        for (let i = 0; i < 5; i++) mineIds.push(await pay(tA(), i))
        await pay(tA(), 9, "pp_sedra_sandbox") // sandbox: never part of reconciliation
        const theirs = [await pay(tB(), 0), await pay(tB(), 1)]

        const mgr = manager("user_d8p_a", tA)
        const all: any = (await run(mgr, "finance.reconciliation", {}, tA())).data
        expect(all.count).toBe(5)
        expect(all.next_cursor).toBeNull()
        expect(all.items.map((x: any) => x.payment_id)).toEqual([...mineIds].reverse()) // newest first, as before
        expect(all.summary).toMatchObject({ checked: 5, not_checkable: 5 })
        for (const k of ["period", "description", "summary", "items"]) expect(all).toHaveProperty(k)

        const seen: string[] = []
        let cursor: string | undefined, pages = 0
        do {
          const r: any = await run(mgr, "finance.reconciliation", { limit: 2, ...(cursor ? { cursor } : {}) }, tA())
          expect(r.ok).toBe(true)
          expect(r.data.count).toBe(5)
          expect(r.data.summary.checked).toBe(r.data.items.length)
          seen.push(...r.data.items.map((x: any) => x.payment_id))
          cursor = r.data.next_cursor ?? undefined
          pages++
        } while (cursor && pages < 10)
        expect(pages).toBe(3)
        expect(seen).toEqual([...mineIds].reverse())
        for (const id of theirs) expect(seen).not.toContain(id)

        const bad: any = await run(mgr, "finance.reconciliation", { cursor: "not-a-cursor" }, tA())
        expect(bad).toMatchObject({ ok: false, error: { code: "invalid_input" } })

        const other: any = (await run(manager("user_d8p_b", tB), "finance.reconciliation", {}, tB())).data
        expect(other.count).toBe(2)
        expect(other.items.map((x: any) => x.payment_id).sort()).toEqual([...theirs].sort())
      })
    })
  },
})
