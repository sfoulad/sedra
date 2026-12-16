import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(240 * 1000)

/**
 * Business activity timeline (docs/contracts/business-activity.md): allow-listed business actions from the audit log,
 * worded for the owner, with actors, burst folding, an opaque cursor, managers only and tenant isolation.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Business activity", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
      async function user(email: string, first_name?: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email, first_name }] } as any })
        return result[0].id as string
      }
      const t0 = Date.parse("2026-12-01T10:00:00Z")
      const row = (o: any) => ({ actor_type: "user", action_class: "write", status: "success", channel: "app", ...o })

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const pg: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const biz = (await provisionTenant(c, { handle: "act-shop", name: "Act Shop" })).tenant
        const other = (await provisionTenant(c, { handle: "act-other", name: "Act Other" })).tenant
        ctx.biz = biz
        ctx.other = other
        ctx.ownerId = await user("act-owner@sedra.test", "Khalid")
        ctx.opId = await user("act-operator@sedra.test")
        await tenants.createTenantMembers([
          { tenant_id: biz.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
          { tenant_id: biz.id, actor_type: "user", actor_id: ctx.opId, role: "operator" },
        ])
        ctx.owner = (await issueSession(c, ctx.ownerId, "email")).access_token
        ctx.op = (await issueSession(c, ctx.opId, "email")).access_token

        const rows = [
          row({ actor_id: ctx.ownerId, tenant_id: biz.id, capability: "orders.accept", result_summary: { order_id: "order_1", display_id: 17 } }),
          row({ actor_id: ctx.ownerId, tenant_id: biz.id, capability: "orders.list", action_class: "read" }), // read: never shown
          row({ actor_id: ctx.ownerId, tenant_id: biz.id, capability: "orders.cancel", status: "dry_run" }), // dry run: never shown
          row({ actor_id: ctx.ownerId, tenant_id: biz.id, capability: "orders.cancel", status: "failed" }), // failure: never shown
          // Three stock updates by the specialist within minutes: one folded event.
          row({ actor_type: "system", actor_id: `sedra_workforce:${biz.id}:inventory`, tenant_id: biz.id, capability: "inventory.levels.set" }),
          row({ actor_type: "system", actor_id: `sedra_workforce:${biz.id}:inventory`, tenant_id: biz.id, capability: "inventory.levels.set" }),
          row({ actor_type: "system", actor_id: `sedra_workforce:${biz.id}:inventory`, tenant_id: biz.id, capability: "inventory.levels.set" }),
          row({ actor_id: ctx.ownerId, tenant_id: biz.id, capability: "payments.record", status: "denied", result_summary: { approval_id: "apr_1", decision: "reject" } }),
          row({ actor_id: ctx.ownerId, tenant_id: other.id, capability: "orders.accept" }), // another business
          row({ actor_type: "api_client", actor_id: "cl_unknown", tenant_id: biz.id, capability: "catalog.products.create", result_summary: { product_id: "prod_1" } }),
        ]
        const created = await gov.createAuditLogs(rows)
        // Explicit times, oldest first: accept 10:00, reads 10:01-10:03, stock 10:10/10:12/10:14, rejection 10:20, other 10:21, product 10:30.
        const mins = [0, 1, 2, 3, 10, 12, 14, 20, 21, 30]
        for (let i = 0; i < created.length; i++) {
          await pg.raw("update foulad_audit_log set created_at = ? where id = ?", [new Date(t0 + mins[i] * 60000), created[i].id])
        }
      })

      it("lists allow-listed business events newest first with actors, folding bursts", async () => {
        const r = await api.get(`/sedra/app/businesses/${ctx.biz.id}/activity`, H(ctx.owner))
        expect(r.status).toBe(200)
        const kinds = r.data.events.map((e: any) => e.kind)
        expect(kinds).toEqual(["product.created", "approval.rejected", "inventory.updated", "order.accepted"])
        const [product, rejected, stock, order] = r.data.events
        expect(product.actor).toMatchObject({ type: "assistant", id: "cl_unknown", name: "Assistant" })
        expect(product.subject).toEqual({ type: "product", id: "prod_1", label: null })
        expect(rejected).toMatchObject({ title: "Request declined", subject: { type: "approval", id: "apr_1" }, actor: { type: "person", name: "Khalid" } })
        expect(stock).toMatchObject({ count: 3, title: "Stock updated for 3 items", actor: { type: "specialist", specialist: "inventory" } })
        expect(order).toMatchObject({ title: "Order accepted", subject: { type: "order", id: "order_1", label: "#17" } })
        expect(order.id).toMatch(/^act_/)
        expect(r.data.next_cursor).toBeNull()
      })

      it("pages with an opaque cursor and speaks Arabic", async () => {
        const p1 = await api.get(`/sedra/app/activity?tenant_id=${ctx.biz.id}&limit=2`, H(ctx.owner, { "accept-language": "ar" }))
        expect(p1.status).toBe(200)
        expect(p1.data.events.map((e: any) => e.kind)).toEqual(["product.created", "approval.rejected"])
        expect(p1.data.events[1].title).toBe("تم رفض الطلب")
        expect(typeof p1.data.next_cursor).toBe("string")
        const p2 = await api.get(`/sedra/app/activity?tenant_id=${ctx.biz.id}&limit=2&cursor=${encodeURIComponent(p1.data.next_cursor)}`, H(ctx.owner))
        expect(p2.data.events.map((e: any) => e.kind)).toEqual(["inventory.updated", "order.accepted"])
        const bad = await api.get(`/sedra/app/activity?tenant_id=${ctx.biz.id}&cursor=nonsense`, H(ctx.owner))
        expect(bad.status).toBe(400)
      })

      it("is for managers and members only, and needs tenant_id on the account-level path", async () => {
        expect((await api.get(`/sedra/app/businesses/${ctx.biz.id}/activity`, H(ctx.op))).status).toBe(403)
        expect((await api.get(`/sedra/app/activity?tenant_id=${ctx.other.id}`, H(ctx.owner))).status).toBe(403)
        const none = await api.get(`/sedra/app/activity`, H(ctx.owner))
        expect(none.status).toBe(400)
        expect(none.data.details?.reason ?? none.data.error?.details?.reason).toBe("business_context_required")
        // The legacy path answers the same.
        expect((await api.get(`/foulad/app/businesses/${ctx.biz.id}/activity`, H(ctx.owner))).data.events).toHaveLength(4)
      })
    })
  },
})
