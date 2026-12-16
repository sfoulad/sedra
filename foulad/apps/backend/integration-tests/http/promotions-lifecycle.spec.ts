import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { getCapability } from "../../src/lib/foulad/capabilities"
import { invoke } from "../../src/lib/foulad/pipeline"
import { TenantScope } from "../../src/lib/foulad/scope"
import { promotionUsage } from "../../src/lib/foulad/promotion-usage"

jest.setTimeout(300 * 1000)

/**
 * Promotion validity, edit and delete on real Medusa and Postgres. The usage guard reads the codes that orders actually carry
 * (line item and shipping adjustments), not a counter Medusa 2.x does not keep on the promotion.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Promotions: validity, edit, delete", () => {
      const ctx: Record<string, any> = {}
      const owner = (tenantId: string) => ({ type: "user" as const, id: ctx.owner, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "owner" as const } })
      const run = (capability: string, input: any, key: string) => invoke(getContainer(), owner(ctx.t.id), { capability, tenant: ctx.t.id, input, idempotency_key: `it-promo-${key}` }, { channel: "app" }) as Promise<any>
      const FUTURE = "2099-01-01T00:00:00Z"
      /** promotions.delete is sensitive: through the pipeline it only creates an approval. Its handler is what runs once a person approves. */
      const approvedDelete = async (id: string) => {
        try { return { ok: true, data: await getCapability("promotions.delete")!.handler({ container: getContainer(), tenantId: ctx.t.id, actor: owner(ctx.t.id) } as any, { id }) } as any }
        catch (e: any) { return { ok: false, error: { details: e.details, message: e.message } } as any }
      }

      beforeEach(async () => {
        const c = getContainer()
        ctx.t = (await provisionTenant(c, { handle: "promoshop", name: "Promo Shop" })).tenant
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@promoshop.test" }] } as any })
        ctx.owner = result[0].id
        await (c.resolve("foulad_tenant") as any).createTenantMembers({ tenant_id: ctx.t.id, actor_type: "user", actor_id: ctx.owner, role: "owner" })
      })

      async function create(code: string, extra: Record<string, unknown> = {}) {
        const r = await run("promotions.create", { code, type: "percentage", value: 10, ...extra }, `c-${code}`)
        expect(r.ok).toBe(true)
        const list = await run("promotions.list", {}, `l-${code}-${Math.random()}`)
        if (!list.data) throw new Error(JSON.stringify(list).slice(0, 400))
        return list.data.find((p: any) => p.code.endsWith(code))
      }
      /** A completed order that carries the code exactly as checkout leaves it: an adjustment on a line item. */
      async function orderUsing(code: string, where: "item" | "shipping" = "item") {
        const order = getContainer().resolve(Modules.ORDER) as any
        return order.createOrders({
          currency_code: "bhd", email: "buyer@example.com", status: "completed",
          items: [{ title: "Gahwa", quantity: 1, unit_price: 5, ...(where === "item" ? { adjustments: [{ code, amount: 0.5 }] } : {}) }],
          ...(where === "shipping" ? { shipping_methods: [{ name: "Standard", amount: 1, adjustments: [{ code, amount: 0.1 }] }] } : {}),
        })
      }

      it("the window is stored on a native campaign and list reports it", async () => {
        const p = await create("WINDOW", { starts_at: "2098-01-01T00:00:00Z", ends_at: FUTURE })
        expect(p).toMatchObject({ starts_at: "2098-01-01T00:00:00.000Z", ends_at: "2099-01-01T00:00:00.000Z", schedule_state: "scheduled", used: 0 })
        const [row] = await (getContainer().resolve(Modules.PROMOTION) as any).listPromotions({ id: p.id }, { relations: ["campaign"] })
        expect(row.campaign).toMatchObject({ campaign_identifier: row.code })
      })

      it("usage is derived from orders: item and shipping adjustments count, a promotion used by an order cannot be deleted", async () => {
        const used = await create("USEDITEM")
        const usedShip = await create("USEDSHIP")
        const fresh = await create("FRESH")
        await orderUsing(used.code)
        await orderUsing(used.code)
        await orderUsing(usedShip.code, "shipping")
        const usage = await promotionUsage(getContainer(), [used.code, usedShip.code, fresh.code])
        expect(usage.get(used.code)).toBe(2)
        expect(usage.get(usedShip.code)).toBe(1)
        expect(usage.get(fresh.code)).toBe(0)
        const list = await run("promotions.list", {}, "l-used")
        expect(list.data.find((p: any) => p.id === used.id).used).toBe(2)
        for (const p of [used, usedShip]) {
          await run("promotions.set_status", { id: p.id, status: "inactive" }, `inact-${p.id}`)
          const del = await approvedDelete(p.id)
          expect(del.ok).toBe(false)
          expect(del.error.details.reason).toBe("promotion_used")
          expect((await (getContainer().resolve(Modules.PROMOTION) as any).listPromotions({ id: p.id })).length).toBe(1)
        }
      })

      it("an unused inactive promotion is deleted with its campaign and tenant link; an active one is refused", async () => {
        const p = await create("GONE", { ends_at: FUTURE })
        await run("promotions.set_status", { id: p.id, status: "active" }, "act")
        const refused = await approvedDelete(p.id)
        expect(refused.error.details.reason).toBe("promotion_active")
        await run("promotions.set_status", { id: p.id, status: "inactive" }, "inact")
        const promo = getContainer().resolve(Modules.PROMOTION) as any
        const [before] = await promo.listPromotions({ id: p.id }, { relations: ["campaign"] })
        const del = await approvedDelete(p.id)
        expect(del.ok).toBe(true)
        expect(await promo.listPromotions({ id: p.id })).toEqual([])
        expect(await promo.listCampaigns({ id: before.campaign.id })).toEqual([])
        expect(await TenantScope.promotionIds(getContainer(), ctx.t.id)).not.toContain(p.id)
      })

      it("a failure while deleting the campaign rolls everything back (no half-deleted promotion)", async () => {
        const p = await create("ROLLBACK", { ends_at: FUTURE })
        const promo = getContainer().resolve(Modules.PROMOTION) as any
        const real = promo.softDeleteCampaigns
        promo.softDeleteCampaigns = async () => { throw new Error("campaign store down") }
        try {
          const del = await approvedDelete(p.id)
          expect(del.ok).toBe(false)
        } finally {
          promo.softDeleteCampaigns = real
        }
        const [still] = await promo.listPromotions({ id: p.id }, { relations: ["campaign"] })
        expect(still?.campaign?.id).toBeTruthy()
        expect(await TenantScope.promotionIds(getContainer(), ctx.t.id)).toContain(p.id)
        const retry = await approvedDelete(p.id)
        expect(retry.ok).toBe(true)
        expect(await promo.listPromotions({ id: p.id })).toEqual([])
      })

      it("update moves the window and the value; an unused promotion's usage stays 0", async () => {
        const p = await create("EDIT", { ends_at: FUTURE })
        const up = await run("promotions.update", { id: p.id, value: 15, ends_at: "2099-06-01T00:00:00Z" }, "up")
        expect(up.ok).toBe(true)
        const row = (await run("promotions.list", {}, "l-edit")).data.find((x: any) => x.id === p.id)
        expect(row).toMatchObject({ value: 15, ends_at: "2099-06-01T00:00:00.000Z", used: 0 })
      })
    })
  },
})
