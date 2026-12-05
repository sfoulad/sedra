import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { notifyUsers } from "../../src/lib/foulad/push"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import expireApprovals from "../../src/jobs/expire-approvals"

jest.setTimeout(240 * 1000)

/**
 * Grouped notifications (CORE-105): mark unread and by filter, prominence, grouping keys, resolution and the summary,
 * strictly per person. Two people share a business; neither can read, mark or count the other's notifications.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Grouped notifications", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const inbox = async (token: string, q = "") => (await api.get(`/sedra/app/notifications${q}`, H(token))).data

      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      async function approval(tenantId: string, extra: Record<string, any> = {}) {
        return (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).createApprovalRequests({
          tenant_id: tenantId, capability: "orders.refund", input: {}, requested_by_type: "api_client", requested_by_id: "cl_x", expires_at: new Date(Date.now() + 3600e3), ...extra,
        })
      }

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const t = (await provisionTenant(c, { handle: "groupco", name: "Group Co" })).tenant
        const t2 = (await provisionTenant(c, { handle: "otherco", name: "Other Co" })).tenant
        ctx.a = await user("owner-a@groupco.bh")
        ctx.b = await user("owner-b@groupco.bh")
        await tenants.createTenantMembers([
          { tenant_id: t.id, actor_type: "user", actor_id: ctx.a, role: "owner" },
          { tenant_id: t.id, actor_type: "user", actor_id: ctx.b, role: "owner" },
          { tenant_id: t2.id, actor_type: "user", actor_id: ctx.a, role: "owner" },
        ])
        ctx.tA = (await issueSession(c, ctx.a, "email")).access_token
        ctx.tB = (await issueSession(c, ctx.b, "email")).access_token
        Object.assign(ctx, { t, t2 })

        ctx.apr = await approval(t.id)
        await notifyUsers(c, [ctx.a, ctx.b], { title: "Approval needed", body: "Refund", data: { type: "approval", approval_id: ctx.apr.id, tenant_id: t.id, specialist: "finance", display_name: "Flat" } })
        await notifyUsers(c, [ctx.a, ctx.b], { title: "New order", body: "1.000 BHD", data: { type: "order", order_id: "order_1", tenant_id: t.id } })
        await notifyUsers(c, [ctx.a], { title: "Other business order", body: "2.000 BHD", data: { type: "order", order_id: "order_2", tenant_id: t2.id } })
        await notifyUsers(c, [ctx.a], { title: "Phone changed", body: "b", data: { type: "account_security", event: "phone_changed" } })
        await notifyUsers(c, [ctx.b], { title: "Licence", body: "b", data: { type: "business_verification", tenant_id: t.id, status: "suspended" } })
      })

      it("returns prominence, grouping keys and targets; never a flat display_name", async () => {
        // A belongs to two businesses: each inbox call names one (P0 2026-12-05); account items are their own context.
        const r = { notifications: [...(await inbox(ctx.tA, `?tenant_id=${ctx.t.id}`)).notifications, ...(await inbox(ctx.tA, "?tenant_id=account")).notifications] }
        expect(r.notifications).toHaveLength(3)
        const apr = r.notifications.find((n: any) => n.type === "approval")
        expect(apr).toMatchObject({ tenant_id: ctx.t.id, specialist: "finance", severity: "info", requires_action: true, action_resolved_at: null, target: { kind: "approval", id: ctx.apr.id } })
        expect(apr.data.sender).toMatchObject({ key: "finance", display_name: "Zain", role: { en: "Finance", ar: "المالية" }, avatar_ref: expect.stringMatching(/^look:v1:/) })
        expect(apr.data).not.toHaveProperty("display_name")
        expect(apr.data.target).toEqual({ kind: "approval", id: ctx.apr.id })
        const sec = r.notifications.find((n: any) => n.type === "account_security")
        expect(sec).toMatchObject({ tenant_id: null, specialist: null, severity: "critical", requires_action: false, target: { kind: "account_security", id: null } })
        expect(sec.data.sender).toMatchObject({ key: "general", display_name: "Sedra" })
        const order = r.notifications.find((n: any) => n.data.order_id === "order_1")
        expect(order).toMatchObject({ specialist: "sales", target: { kind: "order", id: "order_1" } })
        expect(JSON.stringify(r)).not.toContain("action_ref")
      })

      it("Sedra-Apple compat: top-level specialist and origin are strings or null, also for malformed legacy rows", async () => {
        // A legacy row written before CORE-105 with a non-string data.specialist and no new columns set.
        await (getContainer().resolve(APP_ACCESS_MODULE) as any).createAppNotifications({ user_id: ctx.a, tenant_id: null, type: "general", title: "Legacy", body: "b", data: { type: "general", specialist: { key: "finance" }, display_name: "Flat" } })
        const r = await api.get("/sedra/app/notifications?tenant_id=account", H(ctx.tA))
        expect(r.status).toBe(200)
        expect(r.data.notifications).toHaveLength(2)
        for (const n of r.data.notifications) {
          expect(n.specialist === null || typeof n.specialist === "string").toBe(true)
          if ("origin" in n) expect(n.origin === null || typeof n.origin === "string").toBe(true)
          expect(n.data).not.toHaveProperty("display_name")
        }
        const legacy = r.data.notifications.find((n: any) => n.title === "Legacy")
        expect(legacy).toMatchObject({ specialist: null, severity: "info", requires_action: false, target: { kind: "inbox", id: null } })
        expect(legacy.data.sender.key).toBe("general")
      })

      it("summary accepts tenant_id and scopes to that business, for the caller's own items only", async () => {
        const sum = async (token: string, q: string) => (await api.get(`/sedra/app/notifications/summary${q}`, H(token))).data
        const a1 = await sum(ctx.tA, `?group_by=specialist&tenant_id=${ctx.t.id}`)
        expect(a1.totals).toEqual({ unread: 2, requires_action: 1 })
        expect(a1.groups).toEqual(expect.arrayContaining([{ key: "finance", unread: 1, requires_action: 1 }, { key: "sales", unread: 1, requires_action: 0 }]))
        const a2 = await sum(ctx.tA, `?group_by=tenant&tenant_id=${ctx.t2.id}`)
        expect(a2.groups).toEqual([{ key: ctx.t2.id, tenant_id: ctx.t2.id, unread: 1, requires_action: 0 }])
        expect((await sum(ctx.tA, "?tenant_id=account")).totals).toEqual({ unread: 1, requires_action: 0 })
        // Cross-tenant: B is not a member of t2 and has no items there; A's items of t2 never count for B.
        expect((await sum(ctx.tB, `?tenant_id=${ctx.t2.id}`)).totals).toEqual({ unread: 0, requires_action: 0 })
        // B in their own business counts only their own items (3), not A's.
        expect((await sum(ctx.tB, `?tenant_id=${ctx.t.id}`)).totals).toEqual({ unread: 3, requires_action: 1 })
        // Unknown tenant: empty totals, the same as the list's empty page.
        const unk = await sum(ctx.tA, "?tenant_id=ten_does_not_exist")
        expect(unk).toMatchObject({ group_by: "specialist", groups: [], totals: { unread: 0, requires_action: 0 } })
        expect((await inbox(ctx.tA, "?tenant_id=ten_does_not_exist")).notifications).toEqual([])
        // Without tenant_id, someone with two businesses gets no business figures (fail closed, P0 2026-12-05).
        expect(await sum(ctx.tA, "")).toMatchObject({ totals: { unread: 0, requires_action: 0 }, business_context_required: true })
        expect((await api.get("/foulad/app/notifications/summary?tenant_id=" + ctx.t.id, H(ctx.tA))).data.totals).toEqual({ unread: 2, requires_action: 1 })
      })

      it("the list's unread_count follows its business selection; unread_count_all only on the account-level call", async () => {
        expect(await inbox(ctx.tA)).toMatchObject({ notifications: [], unread_count: 0, unread_count_all: 4, business_context_required: true })
        expect(await inbox(ctx.tA, `?tenant_id=${ctx.t.id}`)).toMatchObject({ unread_count: 2, unread_count_all: 2 })
        expect(await inbox(ctx.tA, `?tenant_id=${ctx.t2.id}`)).toMatchObject({ unread_count: 1, unread_count_all: 1 })
        expect(await inbox(ctx.tA, "?tenant_id=account")).toMatchObject({ unread_count: 1, unread_count_all: 1 })
        // unread=1 narrows the list, not the count.
        expect(await inbox(ctx.tA, `?tenant_id=${ctx.t.id}&unread=1`)).toMatchObject({ unread_count: 2 })
        expect(await inbox(ctx.tA, "?tenant_id=ten_does_not_exist")).toMatchObject({ unread_count: 0, unread_count_all: 0 })
        // B's count is B's own only.
        expect(await inbox(ctx.tB, `?tenant_id=${ctx.t.id}`)).toMatchObject({ unread_count: 3, unread_count_all: 3 })
      })

      it("summary counts unread and requires_action per specialist and per tenant, for the caller only", async () => {
        const s = (await api.get(`/sedra/app/notifications/summary?group_by=specialist&tenant_id=${ctx.t.id}`, H(ctx.tA))).data
        expect(s.group_by).toBe("specialist")
        expect(s.groups).toEqual(expect.arrayContaining([
          { key: "finance", unread: 1, requires_action: 1 },
          { key: "sales", unread: 1, requires_action: 0 },
        ]))
        expect(s.totals).toEqual({ unread: 2, requires_action: 1 })
        const t = (await api.get("/sedra/app/notifications/summary?group_by=tenant", H(ctx.tA))).data
        expect(t.groups).toEqual(expect.arrayContaining([
          { key: ctx.t.id, tenant_id: ctx.t.id, unread: 2, requires_action: 1 },
          { key: ctx.t2.id, tenant_id: ctx.t2.id, unread: 1, requires_action: 0 },
          { key: "account", tenant_id: null, unread: 1, requires_action: 0 },
        ]))
        // B: their own three notifications only (approval, order, verification), nothing of A's.
        const b = (await api.get("/sedra/app/notifications/summary?group_by=tenant", H(ctx.tB))).data
        expect(b.groups).toEqual([{ key: ctx.t.id, tenant_id: ctx.t.id, unread: 3, requires_action: 1 }])
        expect((await api.get("/sedra/app/notifications/summary?group_by=nope", H(ctx.tA))).status).toBe(400)
        expect((await api.get("/sedra/app/notifications/summary", { validateStatus: () => true })).status).toBe(401)
      })

      it("marks read and unread by ids and by filter; another person's ids are ignored", async () => {
        const mine = (await inbox(ctx.tA, `?tenant_id=${ctx.t.id}`)).notifications
        const theirs = (await inbox(ctx.tB)).notifications
        // B tries to mark A's notifications: nothing changes for A.
        let r = await api.post("/sedra/app/notifications/read", { ids: mine.map((n: any) => n.id) }, H(ctx.tB))
        expect(r.status).toBe(200)
        expect(r.data).toEqual({ marked_read: 0 })
        expect((await inbox(ctx.tA)).unread_count_all).toBe(4)

        // Legacy body still works (Build 12/13): ids.
        r = await api.post("/sedra/app/notifications/read", { ids: [mine[0].id, theirs[0].id] }, H(ctx.tA))
        expect(r.data).toEqual({ marked_read: 1 })
        expect((await inbox(ctx.tB)).unread_count).toBe(3)

        // Unread again by ids (other's id ignored).
        r = await api.post("/sedra/app/notifications/unread", { ids: [mine[0].id, theirs[0].id] }, H(ctx.tA))
        expect(r.data).toEqual({ marked_unread: 1 })

        // By filter: one business, one specialist.
        r = await api.post("/sedra/app/notifications/read", { tenant_id: ctx.t.id, specialist: "sales" }, H(ctx.tA))
        expect(r.data).toEqual({ marked_read: 1 })
        // Account-level.
        r = await api.post("/sedra/app/notifications/read", { tenant_id: "account" }, H(ctx.tA))
        expect(r.data).toEqual({ marked_read: 1 })
        // before: nothing older than the epoch.
        r = await api.post("/sedra/app/notifications/read", { before: "2000-01-01T00:00:00Z" }, H(ctx.tA))
        expect(r.data).toEqual({ marked_read: 0 })
        expect((await inbox(ctx.tB)).unread_count).toBe(3)

        // Unread by filter, then all read (legacy body).
        r = await api.post("/sedra/app/notifications/unread", { tenant_id: ctx.t.id }, H(ctx.tA))
        expect(r.data).toEqual({ marked_unread: 1 })
        // "All" without a business is refused for someone with two (fail closed); per business it acts there only.
        r = await api.post("/sedra/app/notifications/read", { all: true }, H(ctx.tA))
        expect(r.data).toEqual({ marked_read: 0 })
        r = await api.post("/sedra/app/notifications/read", { all: true, tenant_id: ctx.t.id }, H(ctx.tA))
        expect(r.data).toEqual({ marked_read: 2 }) // approval and order_1 (marked unread again)
        expect((await inbox(ctx.tA, `?tenant_id=${ctx.t2.id}`)).unread_count).toBe(1)
        r = await api.post("/sedra/app/notifications/read", { all: true, tenant_id: ctx.t2.id }, H(ctx.tA))
        expect(r.data).toEqual({ marked_read: 1 })
        expect((await inbox(ctx.tA)).unread_count_all).toBe(0)
        expect((await inbox(ctx.tB)).unread_count).toBe(3)

        // Validation: an empty body and someone else's user_id are refused.
        expect((await api.post("/sedra/app/notifications/unread", {}, H(ctx.tA))).status).toBe(400)
        expect((await api.post("/sedra/app/notifications/read", { all: true, user_id: ctx.b }, H(ctx.tA))).status).toBe(400)
        // The /foulad alias behaves identically.
        expect((await api.post("/foulad/app/notifications/unread", { all: true, tenant_id: ctx.t.id }, H(ctx.tA))).data).toEqual({ marked_unread: 2 })
      })

      it("list filters by group and requires_action, within the caller's own notifications", async () => {
        expect((await inbox(ctx.tA, `?tenant_id=${ctx.t2.id}`)).notifications.map((n: any) => n.data.order_id)).toEqual(["order_2"])
        expect((await inbox(ctx.tA, "?tenant_id=account&specialist=general")).notifications.map((n: any) => n.type)).toEqual(["account_security"])
        expect((await inbox(ctx.tA, `?tenant_id=${ctx.t.id}&requires_action=1`)).notifications.map((n: any) => n.type)).toEqual(["approval"])
        expect((await inbox(ctx.tA, "?requires_action=1")).notifications).toEqual([])
        expect((await inbox(ctx.tB, `?tenant_id=${ctx.t2.id}`)).notifications).toHaveLength(0)
      })

      it("clears requires_action when the approval is decided", async () => {
        const r = await api.post(`/sedra/app/approvals/${ctx.apr.id}/decide`, { decision: "reject" }, H(ctx.tB))
        expect(r.status).toBe(200)
        for (const token of [ctx.tA, ctx.tB]) {
          const apr = (await inbox(token, `?tenant_id=${ctx.t.id}`)).notifications.find((n: any) => n.type === "approval")
          expect(apr.requires_action).toBe(false)
          expect(apr.action_resolved_at).toBeTruthy()
          expect((await inbox(token, `?tenant_id=${ctx.t.id}&requires_action=1`)).notifications).toHaveLength(0)
        }
        const s = (await api.get(`/sedra/app/notifications/summary?group_by=specialist&tenant_id=${ctx.t.id}`, H(ctx.tA))).data
        expect(s.totals.requires_action).toBe(0)
      })

      it("clears requires_action when an approval expires", async () => {
        const c = getContainer()
        const stale = await approval(ctx.t.id, { expires_at: new Date(Date.now() - 1000) })
        await notifyUsers(c, [ctx.a], { title: "Approval needed", body: "x", data: { type: "approval", approval_id: stale.id, tenant_id: ctx.t.id } })
        await expireApprovals(c as any)
        const rows = await (c.resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ action_ref: `approval:${stale.id}` })
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ requires_action: false, action_resolved_at: expect.any(Date) })
        // The other, still pending approval is untouched.
        const [other] = await (c.resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ action_ref: `approval:${ctx.apr.id}`, user_id: ctx.a })
        expect(other).toMatchObject({ requires_action: true, action_resolved_at: null })
      })
    })
  },
})
