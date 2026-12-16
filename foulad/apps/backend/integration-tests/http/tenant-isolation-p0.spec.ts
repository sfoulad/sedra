import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { notifyUsers, recipientsFor } from "../../src/lib/foulad/push"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"

jest.setTimeout(240 * 1000)

/**
 * P0 2026-12-05, tenant isolation regression: membership decides which businesses a person may open, the active
 * business decides what is returned, and platform administration is a separate, audited context. Synthetic businesses A, B and a marketplace M; people with one membership, two
 * memberships, a platform administrator who is a member of A only, and a member of B whose membership is revoked.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("tenant isolation (P0)", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const get = async (token: string, path: string) => { const r = await api.get(path, H(token)); expect(r.status).toBe(200); return r.data }
      const post = (token: string, path: string, body: any) => api.post(path, body, H(token))
      const inbox = (token: string, q = "") => get(token, `/sedra/app/notifications${q}`)
      const titles = (d: any) => (d.notifications as any[]).map((n) => n.title).sort()
      const user = async (email: string) => {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }

      beforeAll(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const A = (await provisionTenant(c, { handle: "iso-a", name: "Iso A" })).tenant
        const B = (await provisionTenant(c, { handle: "iso-b", name: "Iso B" })).tenant
        const M = (await provisionTenant(c, { handle: "iso-m", name: "Iso Market" })).tenant
        await tenants.updateTenants({ id: M.id, mode: "marketplace", settings: { accepting_vendors: true } })
        const uA = await user("single@iso-a.bh"), uAB = await user("multi@iso.bh"), admin = await user("admin@iso.bh"), uGone = await user("leaver@iso-b.bh")
        await tenants.createPlatformAdmins({ user_id: admin })
        const members = await tenants.createTenantMembers([
          { tenant_id: A.id, actor_type: "user", actor_id: uA, role: "owner" },
          { tenant_id: A.id, actor_type: "user", actor_id: uAB, role: "owner" },
          { tenant_id: B.id, actor_type: "user", actor_id: uAB, role: "manager" },
          { tenant_id: A.id, actor_type: "user", actor_id: admin, role: "owner" },
          { tenant_id: B.id, actor_type: "user", actor_id: uGone, role: "manager" },
          { tenant_id: M.id, actor_type: "user", actor_id: uAB, role: "manager" },
        ])
        const tok = async (id: string) => (await issueSession(c, id, "email")).access_token as string
        Object.assign(ctx, { A, B, M, uA, uAB, admin, uGone, goneMembership: members.find((m: any) => m.actor_id === uGone).id })
        Object.assign(ctx, { tA: await tok(uA), tAB: await tok(uAB), tAdmin: await tok(admin), tGone: await tok(uGone) })

        // A business event of B goes to B's members only: never to the platform administrator for being one.
        expect((await recipientsFor(c, B.id)).sort()).toEqual([uAB, uGone].sort())
        await notifyUsers(c, await recipientsFor(c, B.id), { title: "B approval", body: "x", data: { type: "approval", tenant_id: B.id } })
        await notifyUsers(c, await recipientsFor(c, A.id), { title: "A order", body: "x", data: { type: "order", tenant_id: A.id } })
        // A sender that names the wrong people: the central delivery guard drops everyone who is not a member of B.
        await notifyUsers(c, [uA, admin, uAB], { title: "B website offline", body: "x", data: { type: "website", tenant_id: B.id } })
        // Platform notifications about B reach platform administrators only.
        await notifyUsers(c, [admin, uA, uAB], { title: "Review B", body: "x", data: { type: "verification_review", tenant_id: B.id } })
        await notifyUsers(c, [uA], { title: "Your phone changed", body: "x", data: { type: "account_security" } })
        // A row delivered before the fix (the old fan-out to platform administrators) must stay invisible.
        await (c.resolve(APP_ACCESS_MODULE) as any).createAppNotifications({ user_id: admin, tenant_id: B.id, type: "approval", title: "Leaked B row", body: "x", data: { type: "approval" } })
      })

      it("delivers a business's notifications to its current members only", async () => {
        const rows = await (getContainer().resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ tenant_id: ctx.B.id }, { take: 100 })
        const byTitle = (t: string) => rows.filter((r: any) => r.title === t).map((r: any) => r.user_id).sort()
        expect(byTitle("B approval")).toEqual([ctx.uAB, ctx.uGone].sort())
        expect(byTitle("B website offline")).toEqual([ctx.uAB])
        expect(byTitle("Review B")).toEqual([ctx.admin])
      })

      it("a platform administrator's merchant workspace is their own businesses only; platform items live in the admin context", async () => {
        // Merchant inbox: the admin is a member of A only, so A is the active business; nothing of B, no platform items.
        const all = await inbox(ctx.tAdmin)
        expect(titles(all)).toEqual(["A order"])
        expect(all).toMatchObject({ unread_count: 1, business_context: ctx.A.id })
        expect(await inbox(ctx.tAdmin, `?tenant_id=${ctx.B.id}`)).toMatchObject({ notifications: [], unread_count: 0, business_context: null })
        expect(titles(await inbox(ctx.tAdmin, "?tenant_id=account"))).toEqual([])
        const sw = await get(ctx.tAdmin, "/sedra/app/notifications/summary?group_by=tenant")
        expect(sw.groups.map((g: any) => g.tenant_id)).toEqual([ctx.A.id])
        expect((await get(ctx.tAdmin, `/sedra/app/notifications/summary?tenant_id=${ctx.B.id}`)).totals.unread).toBe(0)
        // Platform inbox: separate route, platform notifications only, audited; refused in Merchant View.
        const plat = await get(ctx.tAdmin, "/sedra/app/admin/inbox")
        expect(titles(plat)).toEqual(["Review B"])
        expect(plat.business_context).toBe("platform")
        expect((await api.get("/sedra/app/admin/inbox", { headers: { authorization: `Bearer ${ctx.tAdmin}`, "x-sedra-context": "merchant" }, validateStatus: () => true })).status).toBe(403)
        // Admin status still protects in the merchant context: the account cannot delete itself (account route).
        const del = await api.post("/sedra/app/me/delete-request", { confirm: "DELETE" }, { headers: { authorization: `Bearer ${ctx.tAdmin}` }, validateStatus: () => true })
        expect([del.status, del.data?.error?.details?.reason]).toEqual([409, "platform_admin"])
        expect((await api.get("/sedra/app/admin/inbox", H(ctx.tA))).status).toBe(403)
        const audits = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "platform.admin_access", actor_id: ctx.admin }, { take: 50 })
        expect(audits.some((x: any) => x.input_redacted?.path?.includes("/admin/inbox"))).toBe(true)
        // The misdirected row (old fan-out) is unreachable through every merchant and platform inbox API.
        const leaked = (await (getContainer().resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ user_id: ctx.admin, title: "Leaked B row" }, { take: 1 }))[0]
        for (const path of ["/sedra/app/notifications/read", "/sedra/app/admin/inbox/read"]) expect((await post(ctx.tAdmin, path, { ids: [leaked.id] })).data.marked_read).toBe(0)
        expect((await post(ctx.tAdmin, "/sedra/app/notifications/archive", { ids: [leaked.id] })).data.archived).toBe(0)
        expect((await post(ctx.tAdmin, "/sedra/app/notifications/read", { ids: [leaked.id], tenant_id: ctx.B.id })).data.marked_read).toBe(0)
        // Business switcher: memberships only; the platform role is shown but opens no other merchant's workspace.
        const me = await get(ctx.tAdmin, "/sedra/app/me")
        expect(me.businesses.map((b: any) => b.tenant_id)).toEqual([ctx.A.id])
        expect(me).toMatchObject({ is_super_admin: true, experience: "super_admin" })
        expect((await api.get(`/sedra/app/businesses/${ctx.B.id}/profile`, H(ctx.tAdmin))).status).toBe(403)
        expect((await api.get(`/sedra/app/businesses/${ctx.A.id}/profile`, H(ctx.tAdmin))).status).toBe(200)
      })

      it("the active business decides what is returned: one membership implicit, several require tenant_id", async () => {
        // One membership: that business is the context; account items are a separate context.
        expect(titles(await inbox(ctx.tA))).toEqual(["A order"])
        expect(titles(await inbox(ctx.tA, "?tenant_id=account"))).toEqual(["Your phone changed"])
        expect(await inbox(ctx.tA, `?tenant_id=${ctx.B.id}`)).toMatchObject({ notifications: [], unread_count: 0 })
        // Several memberships: no business selected fails closed; each business shows only its own items and count.
        expect(await inbox(ctx.tAB)).toMatchObject({ notifications: [], unread_count: 0, unread_count_all: 3, business_context_required: true })
        const a = await inbox(ctx.tAB, `?tenant_id=${ctx.A.id}`)
        expect(titles(a)).toEqual(["A order"])
        expect(a).toMatchObject({ unread_count: 1, business_context: ctx.A.id })
        const b = await inbox(ctx.tAB, `?tenant_id=${ctx.B.id}`)
        expect(titles(b)).toEqual(["B approval", "B website offline"])
        expect(b.unread_count).toBe(2)
        expect((await get(ctx.tAB, "/sedra/app/notifications/summary")).business_context_required).toBe(true)
        expect((await get(ctx.tAB, `/sedra/app/notifications/summary?tenant_id=${ctx.B.id}`)).totals.unread).toBe(2)
        // Bulk actions act within the active business only.
        expect((await post(ctx.tAB, "/sedra/app/notifications/read", { all: true })).data.marked_read).toBe(0)
        expect((await post(ctx.tAB, "/sedra/app/notifications/read", { all: true, tenant_id: ctx.B.id })).data.marked_read).toBe(2)
        expect((await inbox(ctx.tAB, `?tenant_id=${ctx.A.id}`)).unread_count).toBe(1)
      })

      it("revoking a membership hides that business at once and stops further delivery", async () => {
        expect(titles(await inbox(ctx.tGone))).toEqual(["B approval"])
        await (getContainer().resolve(TENANT_MODULE) as any).deleteTenantMembers([ctx.goneMembership])
        expect(await inbox(ctx.tGone)).toMatchObject({ notifications: [], unread_count: 0, unread_count_all: 0 })
        expect(await inbox(ctx.tGone, `?tenant_id=${ctx.B.id}`)).toMatchObject({ notifications: [] })
        expect((await api.get(`/sedra/app/businesses/${ctx.B.id}/profile`, H(ctx.tGone))).status).toBe(403)
        await notifyUsers(getContainer(), [ctx.uGone, ctx.uAB], { title: "B after revoke", body: "x", data: { type: "booking", tenant_id: ctx.B.id } })
        const rows = await (getContainer().resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ title: "B after revoke" }, { take: 10 })
        expect(rows.map((r: any) => r.user_id)).toEqual([ctx.uAB])
      })

      it("approvals and the badge follow the active business; the platform list stays in the admin API", async () => {
        const apr = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).createApprovalRequests({ tenant_id: ctx.B.id, capability: "orders.refund", input: {}, requested_by_type: "api_client", requested_by_id: "cl_iso", expires_at: new Date(Date.now() + 3600e3) })
        const ids = (d: any) => (d.approvals as any[]).map((a) => a.id)
        expect(ids(await get(ctx.tAdmin, "/sedra/app/approvals"))).toEqual([])
        expect(ids(await get(ctx.tAdmin, `/sedra/app/approvals?tenant=${ctx.B.id}`))).toEqual([])
        expect((await get(ctx.tAdmin, "/sedra/app/me")).pending_approvals).toBe(0)
        expect(ids(await get(ctx.tA, "/sedra/app/approvals"))).toEqual([])
        const none = await get(ctx.tAB, "/sedra/app/approvals")
        expect(none).toMatchObject({ approvals: [], business_context_required: true })
        expect(none.by_business.map((x: any) => [x.tenant_id, x.pending])).toEqual([[ctx.B.id, 1]])
        expect(ids(await get(ctx.tAB, `/sedra/app/approvals?tenant=${ctx.B.id}`))).toEqual([apr.id])
        expect(ids(await get(ctx.tAB, `/sedra/app/approvals?tenant=${ctx.A.id}`))).toEqual([])
        const me = await get(ctx.tAB, `/sedra/app/me?tenant=${ctx.A.id}`)
        expect(me.pending_approvals).toBe(0)
        expect(me.businesses.find((x: any) => x.tenant_id === ctx.B.id).pending_approvals).toBe(1)
        expect((await get(ctx.tAB, `/sedra/app/me?tenant=${ctx.B.id}`)).pending_approvals).toBe(1)
        expect(ids(await get(ctx.tAdmin, "/sedra/app/admin/approvals?status=pending"))).toContain(apr.id)
      })

      it("an object id under another business's URL is refused (no cross-business action or audit)", async () => {
        const p = await (getContainer().resolve(MARKETPLACE_MODULE) as any).createMarketplaceParticipations({ marketplace_tenant_id: ctx.M.id, merchant_tenant_id: ctx.A.id, status: "pending", requested_by: "user:x" })
        // uAB manages both B and the marketplace M: through B's URL the participation of M is not found.
        const st = async (path: string, body: any) => { const r = await post(ctx.tAB, `/sedra/app/businesses/${ctx.B.id}/marketplace/${path}`, body); return `${r.status}:${r.data?.code ?? r.data?.type ?? ""}` }
        const got = {
          suspend: await st(`operator/participants/${p.id}/suspend`, {}),
          decide: await st(`operator/participants/${p.id}/decide`, { approve: false }),
          withdraw: await st(`participations/${p.id}/withdraw`, {}),
        }
        for (const v of Object.values(got)) expect(["403", "404"]).toContain(v.split(":")[0])
        expect((await (getContainer().resolve(MARKETPLACE_MODULE) as any).retrieveMarketplaceParticipation(p.id)).status).toBe("pending")
      })

      it("incident evidence counts misdirected rows without content, for platform administration only", async () => {
        expect((await api.get("/sedra/app/admin/incidents/p0-notifications", H(ctx.tA))).status).toBe(403)
        await (getContainer().resolve(TENANT_MODULE) as any).deleteTenantMembers([ctx.goneMembership])
        const e = await get(ctx.tAdmin, "/sedra/app/admin/incidents/p0-notifications")
        expect(e.rows_to_platform_admins).toBe(1) // the leaked B row
        // The revoked member's "B approval" (a hard-deleted membership leaves no trace, so it may count as never-member).
        expect(e.rows_to_former_members + e.rows_to_never_members).toBe(1)
        expect(e.recipient_ids.sort()).toEqual([ctx.admin, ctx.uGone].sort())
        expect(JSON.stringify(e)).not.toContain("Leaked B row")
        // Targeted cleanup: dry run selects only the admin's fan-out row (not the former member's), then soft-deletes
        // it, is idempotent, keeps the B members' own rows, and leaves an audit record.
        const { cleanupMisdirectedNotifications } = require("../../src/lib/foulad/incident-p0-notifications")
        const dry = await cleanupMisdirectedNotifications(getContainer(), { apply: false, operator: "test" })
        expect(dry).toMatchObject({ selected: 1, soft_deleted: 0, mode: "dry_run" })
        expect(await cleanupMisdirectedNotifications(getContainer(), { apply: true, operator: "test" })).toMatchObject({ selected: 1, soft_deleted: 1 })
        expect((await cleanupMisdirectedNotifications(getContainer(), { apply: true, operator: "test" })).selected).toBe(0)
        const access: any = getContainer().resolve(APP_ACCESS_MODULE)
        expect((await access.listAppNotifications({ title: "Leaked B row" }, { withDeleted: true })).every((r: any) => r.deleted_at)).toBe(true)
        expect((await access.listAppNotifications({ title: "B approval" })).length).toBe(2)
        const logs = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "security.incident.p0_notifications_cleanup" }, { take: 10 })
        expect(logs.length).toBe(3)
      })

      it("a data export and an applicant's decision follow the same rules", async () => {
        // The export of a platform administrator and of a revoked member holds no row of a business they do not belong to.
        const exp = await get(ctx.tAdmin, "/sedra/app/me/data-export")
        expect(exp.notifications.map((n: any) => n.title).sort()).toEqual(["A order"])
        await (getContainer().resolve(TENANT_MODULE) as any).deleteTenantMembers([ctx.goneMembership])
        expect((await get(ctx.tGone, "/sedra/app/me/data-export")).notifications).toEqual([])
        // An applicant (no business, not an administrator) receives the decision on their application.
        const applicant = await user("applicant@iso.bh")
        await notifyUsers(getContainer(), [applicant], { title: "You're approved!", body: "x", data: { type: "application_decision", event: "decided", application_id: "app_iso" } })
        const t = (await issueSession(getContainer(), applicant, "email")).access_token as string
        expect(titles(await inbox(t))).toEqual(["You're approved!"])
        // A business named on the request: no figure about any other business.
        const a = await inbox(ctx.tAB, `?tenant_id=${ctx.A.id}`)
        expect(a.unread_count_all).toBe(a.unread_count)
        const ap = await get(ctx.tAB, `/sedra/app/approvals?tenant=${ctx.A.id}`)
        expect(ap.by_business.every((x: any) => x.tenant_id === ctx.A.id)).toBe(true)
        const sum = await get(ctx.tAB, `/sedra/app/notifications/summary?group_by=tenant&tenant_id=${ctx.A.id}`)
        expect(sum.groups.map((g: any) => g.tenant_id)).toEqual([ctx.A.id])
      })
    })
  },
})
