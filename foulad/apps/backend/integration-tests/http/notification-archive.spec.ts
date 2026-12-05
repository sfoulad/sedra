import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { notifyUsers } from "../../src/lib/foulad/push"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(240 * 1000)

/** Archive of a person's own inbox items: scoped to the caller, hidden from list, count and summary, idempotent. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Notification archive", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const inbox = async (token: string, q = "") => (await api.get(`/sedra/app/notifications${q}`, H(token))).data
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      beforeEach(async () => {
        const c = getContainer()
        const t = (await provisionTenant(c, { handle: "archco", name: "Arch Co" })).tenant
        ctx.a = await user("a@archco.bh")
        ctx.b = await user("b@archco.bh")
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([
          { tenant_id: t.id, actor_type: "user", actor_id: ctx.a, role: "owner" },
          { tenant_id: t.id, actor_type: "user", actor_id: ctx.b, role: "owner" },
        ])
        ctx.tA = (await issueSession(c, ctx.a, "email")).access_token
        ctx.tB = (await issueSession(c, ctx.b, "email")).access_token
        ctx.t = t
        const apr = await (c.resolve(AGENT_GOVERNANCE_MODULE) as any).createApprovalRequests({ tenant_id: t.id, capability: "orders.refund", input: {}, requested_by_type: "api_client", requested_by_id: "cl_x", expires_at: new Date(Date.now() + 3600e3) })
        await notifyUsers(c, [ctx.a, ctx.b], { title: "Approval needed", body: "Refund", data: { type: "approval", approval_id: apr.id, tenant_id: t.id, specialist: "finance" } })
        await notifyUsers(c, [ctx.a, ctx.b], { title: "New order", body: "1.000 BHD", data: { type: "order", order_id: "order_1", tenant_id: t.id } })
        await notifyUsers(c, [ctx.a, ctx.b], { title: "Phone changed", body: "b", data: { type: "account_security", event: "phone_changed" } })
      })

      it("archives my own items by ids and filters; another person's ids and inbox are untouched", async () => {
        const mine = (await inbox(ctx.tA)).notifications
        const order = mine.find((n: any) => n.type === "order")
        // B cannot archive A's item.
        let r = await api.post("/sedra/app/notifications/archive", { ids: [order.id] }, H(ctx.tB))
        expect(r.status).toBe(200)
        expect(r.data).toEqual({ archived: 0 })
        // One membership: the inbox is that business (approval, order); account items are at tenant_id=account.
        expect((await inbox(ctx.tA)).notifications).toHaveLength(2)
        // A archives it: gone from list, count and summary; B's copy stays.
        r = await api.post("/sedra/app/notifications/archive", { ids: [order.id] }, H(ctx.tA))
        expect(r.data).toEqual({ archived: 1 })
        const after = await inbox(ctx.tA)
        expect(after.notifications.map((n: any) => n.id)).not.toContain(order.id)
        expect(after.unread_count).toBe(1)
        expect((await inbox(ctx.tB)).notifications).toHaveLength(2)
        const s = (await api.get("/sedra/app/notifications/summary?group_by=specialist", H(ctx.tA))).data
        expect(s.groups.find((g: any) => g.key === "sales")).toBeUndefined()
        // Idempotent: a repeat archives nothing.
        r = await api.post("/sedra/app/notifications/archive", { ids: [order.id] }, H(ctx.tA))
        expect(r.data).toEqual({ archived: 0 })
      })

      it("a bulk archive keeps a pending approval notification unless explicitly included", async () => {
        // A bulk action acts within the active business (the only membership here); the account item stays.
        let r = await api.post("/sedra/app/notifications/archive", { all: true }, H(ctx.tA))
        expect(r.data).toEqual({ archived: 1 })
        expect((await inbox(ctx.tA, "?tenant_id=account")).notifications).toHaveLength(1)
        const left = (await inbox(ctx.tA)).notifications
        expect(left.map((n: any) => n.type)).toEqual(["approval"])
        r = await api.post("/sedra/app/notifications/archive", { all: true, include_action_required: true }, H(ctx.tA))
        expect(r.data).toEqual({ archived: 1 })
        expect((await inbox(ctx.tA)).notifications).toEqual([])
        // Filters: specialist/tenant only touch matching rows of the caller.
        r = await api.post("/sedra/app/notifications/archive", { tenant_id: ctx.t.id, specialist: "sales" }, H(ctx.tB))
        expect(r.data).toEqual({ archived: 1 })
        expect((await inbox(ctx.tB)).notifications).toHaveLength(1)
      })

      it("validates the body and requires sign-in", async () => {
        expect((await api.post("/sedra/app/notifications/archive", {}, H(ctx.tA))).status).toBe(400)
        expect((await api.post("/sedra/app/notifications/archive", { all: true, user_id: ctx.b }, H(ctx.tA))).status).toBe(400)
        expect((await api.post("/sedra/app/notifications/archive", { all: true }, { validateStatus: () => true })).status).toBe(401)
        // Legacy alias path behaves the same.
        expect((await api.post("/foulad/app/notifications/archive", { ids: ["nope"] }, H(ctx.tA))).data).toEqual({ archived: 0 })
      })
    })
  },
})
