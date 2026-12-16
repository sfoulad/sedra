import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"

jest.setTimeout(180 * 1000)

/**
 * D8b order preparation states on real Postgres through the capability pipeline (role checks, idempotency, audit):
 * placed -> accepted -> preparing -> ready, visible in orders.get / orders.list (with filter), safe under concurrency,
 * other metadata kept, other businesses refused, and canceled orders refused.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("order preparation states", () => {
      let tenantId: string
      let orderId: string
      const user = (id: string, role: "viewer" | "operator" | "owner", tenant: () => string) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenant()]: role } })
      const operator = () => user("user_it_operator", "operator", () => tenantId)
      let n = 0
      const run = (actor: any, capability: string, input: any, extra: any = {}) =>
        invoke(getContainer(), actor, { capability, tenant: tenantId, input, idempotency_key: `it-prep-${++n}-${Date.now()}`, ...extra }, { channel: "test" })

      beforeEach(async () => {
        const c = getContainer()
        const t = await provisionTenant(c, { handle: `prep${Date.now()}`, name: "Prep" })
        tenantId = t.tenant.id
        const [order] = await c.resolve(Modules.ORDER).createOrders([{
          email: "prep-customer@example.com", currency_code: "bhd", sales_channel_id: (t as any).sales_channel_id, region_id: (t as any).region_id, status: "pending",
          items: [{ title: "Prep item", quantity: 1, unit_price: 2.5 }], metadata: { keep_me: "yes", note: "ring twice" },
        } as any])
        orderId = order.id
      })

      it("moves placed > accepted > preparing > ready, with times, history, list filter and other metadata kept", async () => {
        const c = getContainer()
        const dry = await run(operator(), "orders.accept", { order_id: orderId }, { dry_run: true })
        expect(dry).toMatchObject({ ok: true, status: "dry_run", data: { preview: { from: "placed", to: "accepted", already: false } } })

        const before = await run(operator(), "orders.get", { id: orderId })
        expect((before as any).data).toMatchObject({ preparation_status: "placed", preparation: { status: "placed", accepted_at: null } })

        const skip = await run(operator(), "orders.ready", { order_id: orderId, ready_for: "pickup" })
        expect(skip).toMatchObject({ ok: false, error: { code: "conflict", details: { reason: "invalid_transition", current_status: "placed", allowed_next: "accepted" } } })

        for (const [cap, input] of [["orders.accept", {}], ["orders.prepare", {}], ["orders.ready", { ready_for: "pickup" }]] as const) {
          const r: any = await run(operator(), cap, { order_id: orderId, ...input })
          expect(r.ok).toBe(true)
          expect(r.data.already).toBe(false)
          expect(r.meta.audit_id).toBeTruthy()
        }
        const got: any = (await run(operator(), "orders.get", { id: orderId })).data
        expect(got.preparation_status).toBe("ready")
        expect(got.preparation).toMatchObject({ status: "ready", ready_for: "pickup", implied_by_fulfillment: false })
        expect(got.preparation.accepted_at && got.preparation.preparing_at && got.preparation.ready_at).toBeTruthy()
        expect(got.history.filter((e: any) => ["accepted", "preparing", "ready"].includes(e.type)).map((e: any) => [e.type, e.actor])).toEqual([
          ["accepted", "user:user_it_operator"], ["preparing", "user:user_it_operator"], ["ready", "user:user_it_operator"],
        ])
        expect(got.note).toBe("ring twice")

        const ready: any = await run(operator(), "orders.list", { preparation_status: "ready" })
        expect(ready.data.orders.map((o: any) => o.id)).toContain(orderId)
        expect(ready.data.orders.find((o: any) => o.id === orderId)).toMatchObject({ preparation_status: "ready" })
        const placed: any = await run(operator(), "orders.list", { preparation_status: "placed" })
        expect(placed.data.orders.map((o: any) => o.id)).not.toContain(orderId)

        const [stored] = await c.resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "metadata", "status"] })
        expect((stored as any).metadata).toMatchObject({ keep_me: "yes", note: "ring twice", sedra_preparation: { status: "ready", ready_for: "pickup" } })
        expect((stored as any).status).toBe("pending") // the Medusa order status is not changed
      })

      it("B1: note writes racing preparation steps never wipe each other (or other metadata keys)", async () => {
        const c = getContainer()
        const calls: Promise<any>[] = []
        for (let i = 0; i < 4; i++) calls.push(run(operator(), "orders.note.update", { order_id: orderId, note: `note ${i}` }))
        calls.push(run(operator(), "orders.accept", { order_id: orderId }))
        const res = await Promise.all(calls)
        expect(res.every((r: any) => r.ok)).toBe(true)
        const [stored] = await c.resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "metadata"] })
        const m = (stored as any).metadata
        expect(m.keep_me).toBe("yes")
        expect(m.note).toMatch(/^note [0-3]$/)
        expect(m.sedra_preparation).toMatchObject({ status: "accepted" })
      })

      it("B2: shopper-visible metadata has no user, api_client or vendor ids; staff history still names who acted", async () => {
        const c = getContainer()
        await (c.resolve(MARKETPLACE_MODULE) as any).createVendorOrders({ tenant_id: tenantId, vendor_id: "ven_it_alpha", order_id: orderId, item_ids: [], currency_code: "bhd", subtotal: 0, commission: 0, payout: 0, status: "open" })
        const vendorSeat = { ...user("user_it_vendor", "operator", () => tenantId), vendorScopes: { [tenantId]: "ven_it_alpha" } }
        const v: any = await run(vendorSeat, "orders.accept", { order_id: orderId })
        expect(v.data).toMatchObject({ preparation_status: "accepted", vendor_id: "ven_it_alpha" })
        for (const cap of ["orders.accept", "orders.prepare"]) expect((await run(operator(), cap, { order_id: orderId })).ok).toBe(true)
        const api = { type: "api_client" as const, id: "apic_it_robot", scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "operator" as const } }
        expect((await run(api, "orders.ready", { order_id: orderId, ready_for: "dispatch" })).ok).toBe(true)

        // What GET /store/orders returns as metadata is the order's metadata column.
        const [stored] = await c.resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "metadata"] })
        const json = JSON.stringify((stored as any).metadata)
        for (const id of ["user_it_operator", "user_it_vendor", "apic_it_robot", "ven_it_alpha", "user:", "api_client", "_by"]) expect(json).not.toContain(id)
        expect(Object.keys((stored as any).metadata.sedra_preparation.vendors)[0]).toMatch(/^vord_/)

        const got: any = (await run(operator(), "orders.get", { id: orderId })).data
        expect(got.preparation.vendors).toEqual([expect.objectContaining({ vendor_id: "ven_it_alpha", status: "accepted" })])
        expect(got.history.filter((e: any) => ["accepted", "preparing", "ready"].includes(e.type)).map((e: any) => [e.type, e.actor])).toEqual([
          ["accepted", "user:user_it_operator"], ["preparing", "user:user_it_operator"], ["ready", "api_client:apic_it_robot"],
        ])
        const mine: any = (await run(vendorSeat, "orders.get", { id: orderId })).data
        expect(mine).toMatchObject({ preparation_status: "accepted" })
        expect(mine.preparation.vendors).toBeUndefined()
      })

      it("8 concurrent accepts: exactly one moves the order, the others report already=true", async () => {
        const results: any[] = await Promise.all(Array.from({ length: 8 }, () => run(operator(), "orders.accept", { order_id: orderId })))
        expect(results.every((r) => r.ok)).toBe(true)
        expect(results.filter((r) => r.data.already === false)).toHaveLength(1)
        const next: any = await run(operator(), "orders.prepare", { order_id: orderId })
        expect(next.data).toMatchObject({ preparation_status: "preparing", already: false })
      })

      it("a viewer cannot move the order; another business cannot see it", async () => {
        const viewer = await run(user("user_it_viewer", "viewer", () => tenantId), "orders.accept", { order_id: orderId })
        expect(viewer).toMatchObject({ ok: false, error: { code: "tenant_forbidden" } })
        const other = await provisionTenant(getContainer(), { handle: `prepother${Date.now()}`, name: "Other" })
        const foreign: any = await invoke(getContainer(), user("user_it_other", "owner", () => other.tenant.id), { capability: "orders.accept", tenant: other.tenant.id, input: { order_id: orderId }, idempotency_key: `it-prep-foreign-${Date.now()}` }, { channel: "test" })
        expect(foreign).toMatchObject({ ok: false, error: { code: "not_found" } })
      })

      it("a canceled order is refused with order_canceled and reads as canceled", async () => {
        const c = getContainer()
        await run(operator(), "orders.accept", { order_id: orderId })
        await c.resolve(Modules.ORDER).cancel(orderId)
        const r: any = await run(operator(), "orders.prepare", { order_id: orderId })
        expect(r).toMatchObject({ ok: false, error: { code: "conflict", details: { reason: "order_canceled" } } })
        const got: any = (await run(operator(), "orders.get", { id: orderId })).data
        expect(got.preparation_status).toBe("canceled")
        const canceled: any = await run(operator(), "orders.list", { preparation_status: "canceled" })
        expect(canceled.data.orders.map((o: any) => o.id)).toContain(orderId)
      })
    })
  },
})
