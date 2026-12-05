import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { QA_SESSION_PROVIDER } from "../../src/lib/foulad/qa-auth"
import { notifyUsers } from "../../src/lib/foulad/push"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { expireTestApprovals } from "../../src/jobs/expire-test-approvals"

jest.setTimeout(240 * 1000)

/**
 * QA isolation for approvals (release blocker): approvals, counts, notifications and briefs of TEST businesses are
 * shown to QA sessions only. A platform administrator and a real owner never see them; a real business's approval is
 * always visible. Test business here = qa-shop (permanent QA business, flagged).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("QA approvals isolation", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })

      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      async function credential(name: string, seats: { tenant_id: string; role: string }[], testIdentity = false) {
        const svc: any = getContainer().resolve(TENANT_MODULE)
        const s = generateSecret("fos_ai")
        const c = await svc.createApiClients({ name, key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES }, test_identity: testIdentity })
        await svc.createTenantMembers(seats.map((x) => ({ ...x, actor_type: "api_client", actor_id: c.id })))
        return s.token as string
      }
      const apr = (tenant_id: string, o: any = {}) => ({ tenant_id, capability: "payments.offline_methods.set", input: {}, requested_by_type: "api_client", requested_by_id: "cl_x", expires_at: new Date(Date.now() + 864e5), ...o })
      const agent = (token: string, cap: string, tenant: string, input: any = {}) => api.post(`/foulad/agent/invoke/${cap}`, { tenant, input }, H(token))

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const real = (await provisionTenant(c, { handle: "foulad-store", name: "Foulad Store" })).tenant
        const real2 = (await provisionTenant(c, { handle: "midad-store", name: "Midad Store" })).tenant
        const test = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        await tenants.updateTenants({ id: test.id, settings: { ...(test.settings ?? {}), test_business: true, qa_created: true } })
        Object.assign(ctx, { real, real2, test })

        ctx.adminId = await user("owner-admin@sedra.test")
        await tenants.createPlatformAdmins({ user_id: ctx.adminId })
        ctx.admin = (await issueSession(c, ctx.adminId, "email")).access_token
        // A real owner who also holds a seat on the test business.
        ctx.ownerId = await user("real-owner@foulad.test")
        await tenants.createTenantMembers([
          { tenant_id: real.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
          { tenant_id: test.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
        ])
        ctx.owner = (await issueSession(c, ctx.ownerId, "email")).access_token
        // The QA owner in a QA session.
        ctx.qaId = await user("qa-owner@example.com")
        await tenants.createTenantMembers({ tenant_id: test.id, actor_type: "user", actor_id: ctx.qaId, role: "owner" })
        ctx.qa = (await issueSession(c, ctx.qaId, QA_SESSION_PROVIDER)).access_token

        // 3 real approvals (oldest) and 105 newer test approvals: newest-first take:100 used to push the real ones out.
        await gov.createApprovalRequests([apr(real.id), apr(real.id), apr(real2.id)])
        await gov.createApprovalRequests(Array.from({ length: 105 }, () => apr(test.id)))

        ctx.realCred = await credential("real-agent", [{ tenant_id: test.id, role: "manager" }, { tenant_id: real.id, role: "manager" }])
        ctx.qaCred = await credential("qa-agent", [{ tenant_id: test.id, role: "manager" }], true)
      })

      // P0 2026-12-05: the merchant feed shows the businesses a person is a member of, platform administrators included;
      // the platform-wide list is the admin API. Memberships make the administrator see these businesses.
      const adminJoins = async (...ts: any[]) => (getContainer().resolve(TENANT_MODULE) as any).createTenantMembers(ts.map((t) => ({ tenant_id: t.id, actor_type: "user", actor_id: ctx.adminId, role: "owner" })))

      it("a platform administrator never sees test-business approvals, and a real approval is never pushed out", async () => {
        // Platform role alone: nothing in the merchant feed or badge; the admin API lists the real ones.
        expect((await api.get("/sedra/app/approvals", H(ctx.admin))).data).toMatchObject({ approvals: [], count: 0, by_business: [] })
        expect((await api.get("/sedra/app/admin/approvals?status=pending", H(ctx.admin))).data.count).toBe(3)
        await adminJoins(ctx.real, ctx.real2)
        // Two memberships and no business selected: no approvals (fail closed), only the per-business counts.
        const r = (await api.get("/sedra/app/approvals", H(ctx.admin))).data
        expect(r).toMatchObject({ approvals: [], count: 0, business_context_required: true })
        expect(r.by_business.map((b: any) => [b.handle, b.pending]).sort()).toEqual([["foulad-store", 2], ["midad-store", 1]])
        expect(r.by_business.every((b: any) => b.tenant_id !== ctx.test.id)).toBe(true)
        const one = (await api.get(`/sedra/app/approvals?tenant=${ctx.real.id}`, H(ctx.admin))).data
        expect(one.approvals).toHaveLength(2)
        expect(one.approvals.every((a: any) => a.tenant_id === ctx.real.id)).toBe(true)
        expect(one.next_cursor).toBeNull()
        // Merchant View: the same.
        const m = (await api.get(`/sedra/app/approvals?tenant=${ctx.real2.id}`, H(ctx.admin, { "x-sedra-context": "merchant" }))).data
        expect(m.approvals).toHaveLength(1)
      })

      it("the admin approvals route ignores include_test=1: no test-business rows for a platform administrator", async () => {
        const r = (await api.get("/sedra/app/admin/approvals?include_test=1&limit=100", H(ctx.admin))).data
        expect(r.approvals.length).toBe(3)
        expect(r.approvals.every((a: any) => a.tenant_id !== ctx.test.id && a.is_test === false)).toBe(true)
        expect(r.excluded_test_approvals).toBe(105)
      })

      it("tenant filter (id or handle) and paging", async () => {
        await adminJoins(ctx.real, ctx.real2)
        const byHandle = (await api.get("/sedra/app/approvals?tenant=foulad-store", H(ctx.admin))).data
        expect(byHandle.approvals).toHaveLength(2)
        expect(byHandle.count).toBe(2)
        const byId = (await api.get(`/sedra/app/approvals?tenant=${ctx.real2.id}`, H(ctx.admin))).data
        expect(byId.approvals.map((a: any) => a.tenant_id)).toEqual([ctx.real2.id])
        // A named business: nothing about the others (P0 2026-12-05).
        expect(byId.by_business.map((b: any) => b.tenant_id)).toEqual([ctx.real2.id])
        // The test business reads as empty for an administrator, and an unknown one too.
        expect((await api.get("/sedra/app/approvals?tenant=qa-shop", H(ctx.admin))).data).toMatchObject({ approvals: [], count: 0 })
        expect((await api.get("/sedra/app/approvals?tenant=nope-nope", H(ctx.admin))).data).toMatchObject({ approvals: [], count: 0 })

        const p1 = (await api.get("/sedra/app/approvals?tenant=foulad-store&limit=1", H(ctx.admin))).data
        expect(p1.approvals).toHaveLength(1)
        expect(p1.count).toBe(2)
        expect(p1.next_cursor).toBeTruthy()
        const p2 = (await api.get(`/sedra/app/approvals?tenant=foulad-store&limit=1&cursor=${p1.next_cursor}`, H(ctx.admin))).data
        expect(p2.approvals).toHaveLength(1)
        expect(p2.next_cursor).toBeNull()
        expect(new Set([...p1.approvals, ...p2.approvals].map((a: any) => a.id)).size).toBe(2)
      })

      it("a real owner with a seat on the test business never sees its approvals, counts or notifications", async () => {
        // The owner holds two memberships (real and the test business): the account-level call lists counts only, and
        // never the test business.
        const all = (await api.get("/sedra/app/approvals", H(ctx.owner))).data
        expect(all.approvals).toEqual([])
        expect(all.by_business.map((b: any) => b.tenant_id)).toEqual([ctx.real.id])
        const r = (await api.get(`/sedra/app/approvals?tenant=${ctx.real.id}`, H(ctx.owner))).data
        expect(r.approvals).toHaveLength(2)
        expect(r.approvals.every((a: any) => a.tenant_id === ctx.real.id)).toBe(true)
        expect((await api.get(`/sedra/app/approvals?tenant=${ctx.test.id}`, H(ctx.owner))).data.approvals).toEqual([])
        expect((await api.get(`/sedra/app/me?tenant=${ctx.real.id}`, H(ctx.owner))).data.pending_approvals).toBe(2)
        expect((await api.get(`/sedra/app/me?tenant=${ctx.test.id}`, H(ctx.owner))).data.pending_approvals).toBe(0)
        // A platform administrator with no membership: no merchant badge (P0).
        expect((await api.get("/sedra/app/me", H(ctx.admin))).data.pending_approvals).toBe(0)
      })

      it("a QA session still sees the test business approvals, with paging and counts", async () => {
        const r = (await api.get("/sedra/app/approvals?limit=100", H(ctx.qa))).data
        expect(r.approvals).toHaveLength(100)
        expect(r.count).toBe(105)
        expect(r.next_cursor).toBeTruthy()
        expect(r.by_business).toEqual([{ tenant_id: ctx.test.id, handle: "qa-shop", name: "QA Shop", pending: 105 }])
        expect((await api.get("/sedra/app/me", H(ctx.qa))).data.pending_approvals).toBe(105)
        const rest = (await api.get(`/sedra/app/approvals?limit=100&cursor=${r.next_cursor}`, H(ctx.qa))).data
        expect(rest.approvals).toHaveLength(5)
      })

      it("notifications: test-business items reach QA identities only; counts and the inbox hide old ones", async () => {
        const c = getContainer()
        const access: any = c.resolve(APP_ACCESS_MODULE)
        const data = (tenant_id: string) => ({ type: "approval", approval_id: "apr_x", tenant_id })
        await adminJoins(ctx.real)
        await notifyUsers(c, [ctx.adminId, ctx.ownerId, ctx.qaId], { title: "QA approval", body: "b", data: data(ctx.test.id) })
        await notifyUsers(c, [ctx.adminId, ctx.ownerId], { title: "Real approval", body: "b", data: data(ctx.real.id) })
        const titles = async (id: string) => (await access.listAppNotifications({ user_id: id })).map((n: any) => n.title).sort()
        expect(await titles(ctx.adminId)).toEqual(["Real approval"])
        expect(await titles(ctx.ownerId)).toEqual(["Real approval"])
        expect(await titles(ctx.qaId)).toEqual(["QA approval"])

        // Rows written before this rule existed are hidden on read for a non-QA person.
        await access.createAppNotifications({ user_id: ctx.adminId, tenant_id: ctx.test.id, type: "approval", title: "Old QA", body: "b", data: data(ctx.test.id), requires_action: true })
        const inbox = (await api.get("/sedra/app/notifications", H(ctx.admin))).data
        expect(inbox.notifications.map((n: any) => n.title)).toEqual(["Real approval"])
        expect(inbox.unread_count).toBe(1)
        const sum = (await api.get("/sedra/app/notifications/summary?group_by=tenant", H(ctx.admin))).data
        expect(sum.totals.unread).toBe(1)
        expect(sum.groups.every((g: any) => g.tenant_id !== ctx.test.id)).toBe(true)
        expect((await api.get(`/sedra/app/notifications?tenant_id=${ctx.test.id}`, H(ctx.admin))).data.notifications).toEqual([])
      })

      it("MCP and agent surfaces: approvals.list and the daily briefing omit test businesses for non-QA credentials", async () => {
        const real = await agent(ctx.realCred, "approvals.list", "qa-shop", { limit: 50 })
        expect(real.status).toBe(200)
        expect(real.data.data).toEqual([])
        const qa = await agent(ctx.qaCred, "approvals.list", "qa-shop", { limit: 50 })
        expect(qa.status).toBe(200)
        expect(qa.data.data).toHaveLength(50)
        // A real business is unaffected for the same real credential.
        const rl = await agent(ctx.realCred, "approvals.list", "foulad-store", {})
        expect(rl.data.data).toHaveLength(2)
        const brief = await agent(ctx.realCred, "reports.daily_briefing", "qa-shop", {})
        expect(brief.data.data.pending_approvals).toBe(0)
        const qbrief = await agent(ctx.qaCred, "reports.daily_briefing", "qa-shop", {})
        expect(qbrief.data.data.pending_approvals).toBe(105)
      })

      it("the expiry job expires only old pending test-business approvals, with an audit row each", async () => {
        const c = getContainer()
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const pg: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const old = new Date(Date.now() - 3 * 3600_000).toISOString()
        // Age every real approval and 100 of the 105 test approvals past 2 hours.
        await pg.raw(`update foulad_approval_request set created_at = ? where tenant_id = ?`, [old, ctx.real.id])
        await pg.raw(`update foulad_approval_request set created_at = ? where id in (select id from foulad_approval_request where tenant_id = ? limit 100)`, [old, ctx.test.id])
        const out = await expireTestApprovals(c)
        expect(out.expired).toBe(100)
        const count = async (tenant_id: string, status: string) => (await gov.listAndCountApprovalRequests({ tenant_id, status }, { take: 1 }))[1]
        expect(await count(ctx.test.id, "expired")).toBe(100)
        expect(await count(ctx.test.id, "pending")).toBe(5)
        expect(await count(ctx.real.id, "pending")).toBe(2)
        expect(await count(ctx.real.id, "expired")).toBe(0)
        const audit = await gov.listAuditLogs({ capability: "approvals.expire_test" }, { take: 200 })
        expect(audit).toHaveLength(100)
        expect(audit.every((a: any) => a.tenant_id === ctx.test.id)).toBe(true)
        expect((await expireTestApprovals(c)).expired).toBe(0)
      })

      it("a reject reason is recorded in the audit row", async () => {
        const [a] = (await api.get("/sedra/app/approvals?limit=1", H(ctx.qa))).data.approvals
        const d = await api.post(`/sedra/app/approvals/${a.id}/decide`, { decision: "reject", reason: "Suite cleanup" }, H(ctx.qa))
        expect(d.data.status).toBe("rejected")
        const rows = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: ctx.test.id, status: "denied" }, { take: 5 })
        expect(rows.some((r: any) => r.result_summary?.reason === "Suite cleanup")).toBe(true)
      })
    })
  },
})
