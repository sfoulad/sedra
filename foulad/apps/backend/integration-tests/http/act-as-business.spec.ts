import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { startActAs } from "../../src/lib/foulad/act-as"
import { withRequestContext } from "../../src/lib/foulad/authz"
import { appActor, issueSession, refreshSession, detectReuse } from "../../src/lib/foulad/app-auth"
import { endActAsGrantsForSessions } from "../../src/lib/foulad/act-as-end"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"

jest.setTimeout(240 * 1000)

/**
 * Act as Business (Beta, docs/contracts/act-as-business.md): a platform administrator works inside one business at
 * manager level through an explicit, audited, 30 minute grant, without becoming a member.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Act as Business", () => {
      const ctx: Record<string, any> = {}
      const ENV_PREV = process.env.SEDRA_ACT_AS_ENABLED
      beforeAll(() => { process.env.SEDRA_ACT_AS_ENABLED = "1" }) // off by default: every test below runs with it explicitly on
      afterAll(() => { if (ENV_PREV === undefined) delete process.env.SEDRA_ACT_AS_ENABLED; else process.env.SEDRA_ACT_AS_ENABLED = ENV_PREV })
      const H = (token: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
      const ACT = "x-sedra-act-as"
      let n = 0
      const category = (token: string, tenant: string, extra: Record<string, string> = {}) =>
        api.post("/sedra/app/invoke/catalog.categories.create", { tenant, input: { name: `Cat ${++n}` }, idempotency_key: `act-as-key-${Date.now()}-${n}` }, H(token, extra))

      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      const start = (token: string, tenant_id: string, reason = "Edit the website for the owner", extra: Record<string, string> = {}) =>
        api.post("/sedra/app/admin/act-as", { tenant_id, reason }, H(token, extra))

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        ctx.a = (await provisionTenant(c, { handle: "act-shop-a", name: "Act Shop A" })).tenant
        ctx.b = (await provisionTenant(c, { handle: "act-shop-b", name: "Act Shop B" })).tenant
        ctx.ownerId = await user("act-owner@merchant.test")
        ctx.managerId = await user("act-manager@merchant.test")
        ctx.strangerId = await user("act-stranger@merchant.test")
        ctx.adminId = await user("act-admin@sedra.test")
        ctx.admin2Id = await user("act-admin2@sedra.test")
        await tenants.createTenantMembers([
          { tenant_id: ctx.a.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
          { tenant_id: ctx.a.id, actor_type: "user", actor_id: ctx.managerId, role: "manager" },
        ])
        await tenants.createPlatformAdmins([{ user_id: ctx.adminId }, { user_id: ctx.admin2Id }])
        for (const k of ["owner", "manager", "stranger", "admin", "admin2"]) ctx[`tok_${k}`] = (await issueSession(c, ctx[`${k}Id`], "email")).access_token
      })

      it("a non-administrator cannot start a grant", async () => {
        expect((await start(ctx.tok_owner, ctx.a.id)).status).toBe(403)
        expect((await start(ctx.tok_stranger, ctx.a.id)).status).toBe(403)
        // Merchant View is not the platform context.
        expect((await start(ctx.tok_admin, ctx.a.id, "Edit the website for the owner", { "x-sedra-context": "merchant" })).status).toBe(403)
        expect((await start(ctx.tok_admin, ctx.a.id, "no")).status).toBe(400)
        expect((await start(ctx.tok_admin, "ten_does_not_exist")).status).toBe(404)
      })

      it("an administrator starts a grant: not a member, refused without the header, manager access with it", async () => {
        const c = getContainer()
        const r = await start(ctx.tok_admin, ctx.a.id, "  Edit the website for the owner  ")
        expect(r.status).toBe(200)
        expect(r.data.already).toBe(false)
        const g = r.data.grant
        expect(g).toMatchObject({ tenant_id: ctx.a.id, business_name: "Act Shop A", role: "manager", reason: "Edit the website for the owner" })
        expect(g.id).toMatch(/^aag_/)
        const ttl = new Date(g.expires_at).getTime() - new Date(g.started_at).getTime()
        expect(ttl).toBeGreaterThan(29 * 60_000)
        expect(ttl).toBeLessThanOrEqual(30 * 60_000 + 5_000)
        // Never added as a member.
        const members = await (c.resolve(TENANT_MODULE) as any).listTenantMembers({ tenant_id: ctx.a.id, actor_id: ctx.adminId })
        expect(members).toHaveLength(0)

        // Without the header the administrator still cannot open the business.
        expect((await category(ctx.tok_admin, ctx.a.id)).status).toBe(403)
        expect((await api.get(`/sedra/app/businesses/act-shop-a/website`, H(ctx.tok_admin))).status).toBe(403)

        // With the header: a manager-level write and read.
        const w = await category(ctx.tok_admin, ctx.a.id, { [ACT]: g.id })
        expect(w.status).toBe(200)
        expect(w.data.ok).toBe(true)
        const list = await api.post("/sedra/app/invoke/catalog.categories.list", { tenant: ctx.a.id, input: {} }, H(ctx.tok_admin, { [ACT]: g.id }))
        expect(list.status).toBe(200)
        expect(JSON.stringify(list.data)).toContain("Cat ")
        expect((await api.get(`/sedra/app/businesses/act-shop-a/website`, H(ctx.tok_admin, { [ACT]: g.id }))).status).toBe(200)

        // Audit: the administrator is the actor; the grant is on the row; channel act_as.
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const rows = await gov.listAuditLogs({ capability: "catalog.categories.create", actor_id: ctx.adminId, status: "success" })
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ actor_type: "user", tenant_id: ctx.a.id, channel: "act_as" })
        expect(rows[0].result_summary.act_as_grant).toBe(g.id)
        const denied = await gov.listAuditLogs({ capability: "catalog.categories.create", actor_id: ctx.adminId, status: "denied" })
        expect(denied).toHaveLength(1)
        expect(denied[0].channel).not.toBe("act_as")
        const startRows = await gov.listAuditLogs({ capability: "platform.act_as.start", actor_id: ctx.adminId })
        expect(startRows).toHaveLength(1)
        expect(startRows[0]).toMatchObject({ tenant_id: ctx.a.id, action_class: "sensitive", status: "success", channel: "admin" })
        expect(startRows[0].result_summary).toEqual({ grant_id: g.id })

        // My active grants.
        const mine = await api.get("/sedra/app/admin/act-as", H(ctx.tok_admin))
        expect(mine.status).toBe(200)
        expect(mine.data.grants.map((x: any) => x.id)).toEqual([g.id])
        // The legacy path behaves the same.
        expect((await api.get("/foulad/app/admin/act-as", H(ctx.tok_admin))).data.grants).toHaveLength(1)
      })

      it("financial writes are refused while acting and the refusal is audited with the administrator and the session", async () => {
        const c = getContainer()
        const g = (await start(ctx.tok_admin, ctx.a.id)).data.grant
        const act = { [ACT]: g.id }
        const invoke = (capability: string, input: any) => api.post(`/sedra/app/invoke/${capability}`, { tenant: ctx.a.id, input, idempotency_key: `it-act-fin-${capability}-1234` }, H(ctx.tok_admin, act))
        for (const [capability, input] of [["payments.record", { order_id: "order_x", amount: "1.000", method: "cash" }], ["orders.refund", { order_id: "order_x", reason: "test" }], ["finance.expenses.create", { amount: "1.000", category: "other", description: "x", date: "2026-12-01" }]] as const) {
          const r = await invoke(capability, input)
          expect(r.status).toBe(403)
          expect(r.data.error?.details?.reason ?? r.data.details?.reason).toBe("act_as_financial_write")
        }
        // A read of the same domain still works.
        expect((await invoke("payments.records.list", {})).status).toBe(200)
        // Every refusal is an audit row: the administrator is the actor, the session is on the row, channel act_as.
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const rows = await gov.listAuditLogs({ capability: "payments.record", actor_id: ctx.adminId, status: "denied" })
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ actor_type: "user", actor_id: ctx.adminId, tenant_id: ctx.a.id, channel: "act_as" })
        expect(rows[0].result_summary.act_as_grant).toBe(g.id)
        // The owner of the same business can still record payments (the restriction is the administrator's).
      })

      it("off by default and kill switch: unset makes start, end and list answer 404 and the header stops granting access", async () => {
        const g = (await start(ctx.tok_admin, ctx.a.id)).data.grant
        const prev = process.env.SEDRA_ACT_AS_ENABLED
        for (const off of [undefined]) { // "0" and other values are covered in the unit spec (the start route is rate limited)
        if (off === undefined) delete process.env.SEDRA_ACT_AS_ENABLED
        else process.env.SEDRA_ACT_AS_ENABLED = off
        try {
          expect((await api.post("/sedra/app/admin/act-as", { tenant_id: ctx.a.id, reason: "kill switch check" }, H(ctx.tok_admin))).status).toBe(404)
          expect((await api.get("/sedra/app/admin/act-as", H(ctx.tok_admin))).status).toBe(404)
          expect((await api.post(`/sedra/app/admin/act-as/${g.id}/end`, {}, H(ctx.tok_admin))).status).toBe(404)
          // The header is ignored: the administrator is a stranger to the business again, not acting.
          const r = await api.get(`/sedra/app/businesses/${ctx.a.id}/act-as-sessions`, H(ctx.tok_admin, { [ACT]: g.id }))
          expect([403, 404]).toContain(r.status)
          expect(r.data?.error?.details?.reason).not.toBe("act_as_invalid")
        } finally {
          if (prev === undefined) delete process.env.SEDRA_ACT_AS_ENABLED
          else process.env.SEDRA_ACT_AS_ENABLED = prev
        }
        }
        // On again: the same grant works.
        expect((await api.post(`/sedra/app/admin/act-as/${g.id}/end`, {}, H(ctx.tok_admin))).status).toBe(200)
      })

      it("owner-only actions, other businesses and approval decisions stay refused while acting", async () => {
        const g = (await start(ctx.tok_admin, ctx.a.id)).data.grant
        const act = { [ACT]: g.id }
        // Owner-only (credentials).
        expect((await api.get("/sedra/app/businesses/act-shop-a/ai/connections", H(ctx.tok_admin, act))).status).toBe(403)
        expect((await api.get("/sedra/app/businesses/act-shop-a/act-as-sessions", H(ctx.tok_admin, act))).status).toBe(403)
        // Another business.
        expect((await category(ctx.tok_admin, ctx.b.id, act)).status).toBe(403)
        expect((await api.get("/sedra/app/businesses/act-shop-b/website", H(ctx.tok_admin, act))).status).toBe(403)
        // Platform routes ignore the header; approvals are never decided while acting.
        const dec = await api.post("/sedra/app/approvals/apr_unknown/decide", { decision: "approve" }, H(ctx.tok_admin, act))
        expect(dec.status).toBe(403)
        expect(dec.data.error?.details?.reason ?? dec.data.details?.reason).toBe("act_as_cannot_decide")
      })

      it("an expired grant gives act_as_expired, an ended one act_as_ended, someone else's act_as_invalid", async () => {
        const c = getContainer()
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const reason = (r: any) => r.data?.error?.details?.reason ?? r.data?.details?.reason

        const g1 = (await start(ctx.tok_admin, ctx.a.id)).data.grant
        // Someone else's grant (another administrator), an unknown id, a non-administrator.
        const other = await category(ctx.tok_admin2, ctx.a.id, { [ACT]: g1.id })
        expect(other.status).toBe(403)
        expect(reason(other)).toBe("act_as_invalid")
        expect(reason(await category(ctx.tok_admin, ctx.a.id, { [ACT]: "aag_unknown" }))).toBe("act_as_invalid")
        expect(reason(await category(ctx.tok_manager, ctx.a.id, { [ACT]: g1.id }))).toBe("act_as_not_platform_admin")
        // Someone else cannot end it either.
        expect((await api.post(`/sedra/app/admin/act-as/${g1.id}/end`, {}, H(ctx.tok_admin2))).status).toBe(404)

        // Expired.
        await gov.updateActAsGrants({ id: g1.id, expires_at: new Date(Date.now() - 1000) })
        const exp = await category(ctx.tok_admin, ctx.a.id, { [ACT]: g1.id })
        expect(exp.status).toBe(403)
        expect(reason(exp)).toBe("act_as_expired")
        expect((await api.get("/sedra/app/admin/act-as", H(ctx.tok_admin))).data.grants).toEqual([])

        // Ended (a new grant, since the first one expired): idempotent.
        const g2 = (await start(ctx.tok_admin, ctx.a.id)).data.grant
        expect(g2.id).not.toBe(g1.id)
        expect((await category(ctx.tok_admin, ctx.a.id, { [ACT]: g2.id })).status).toBe(200)
        const e1 = await api.post(`/sedra/app/admin/act-as/${g2.id}/end`, {}, H(ctx.tok_admin))
        expect(e1.status).toBe(200)
        expect(e1.data.grant).toMatchObject({ id: g2.id, state: "ended" })
        const e2 = await api.post(`/sedra/app/admin/act-as/${g2.id}/end`, {}, H(ctx.tok_admin))
        expect(e2.status).toBe(200)
        expect(e2.data.grant.state).toBe("ended")
        const row = (await gov.listActAsGrants({ id: g2.id }))[0]
        expect(row).toMatchObject({ ended_by: ctx.adminId, end_reason: "ended" })
        const ended = await category(ctx.tok_admin, ctx.a.id, { [ACT]: g2.id })
        expect(ended.status).toBe(403)
        expect(reason(ended)).toBe("act_as_ended")
      })

      it("owners list the sessions and are notified; managers and strangers cannot", async () => {
        const c = getContainer()
        const g = (await start(ctx.tok_admin, ctx.a.id, "Fix the home page banner")).data.grant
        const list = await api.get("/sedra/app/businesses/act-shop-a/act-as-sessions?limit=10", H(ctx.tok_owner))
        expect(list.status).toBe(200)
        expect(list.data.sessions).toHaveLength(1)
        expect(list.data.sessions[0]).toMatchObject({ id: g.id, admin: { id: ctx.adminId }, reason: "Fix the home page banner", state: "active", ended_at: null })
        expect(typeof list.data.sessions[0].admin.name).toBe("string")
        expect(list.data.sessions[0].started_at).toBeTruthy()
        expect(list.data.sessions[0].expires_at).toBeTruthy()
        await api.post(`/sedra/app/admin/act-as/${g.id}/end`, {}, H(ctx.tok_admin))
        expect((await api.get("/sedra/app/businesses/act-shop-a/act-as-sessions", H(ctx.tok_owner))).data.sessions[0]).toMatchObject({ state: "ended" })
        expect((await api.get("/sedra/app/businesses/act-shop-a/act-as-sessions", H(ctx.tok_manager))).status).toBe(403)
        expect((await api.get("/sedra/app/businesses/act-shop-a/act-as-sessions", H(ctx.tok_stranger))).status).toBe(403)
        // Another business's owners see nothing of it.
        expect((await api.get("/sedra/app/businesses/act-shop-b/act-as-sessions", H(ctx.tok_owner))).status).toBe(403)

        // The owner was notified; the push title carries no reason.
        const inbox = await (c.resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ user_id: ctx.ownerId, type: "act_as" })
        expect(inbox).toHaveLength(1)
        expect(inbox[0].tenant_id).toBe(ctx.a.id)
        expect(inbox[0].title).not.toContain("banner")
        expect(JSON.stringify(inbox[0].data)).toContain("act_as.started")
        // The manager is not an owner: not notified.
        expect(await (c.resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ user_id: ctx.managerId, type: "act_as" })).toHaveLength(0)
      })

      describe("sign-out, recent sign-in, downloads", () => {
        const reasonOf = (r: any) => r.data?.error?.details?.reason ?? r.data?.details?.reason
        // Grants are created directly: POST /admin/act-as is rate limited per IP (20 a minute) and this spec has to stay under it.
        const sidOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sid as string
        // A grant is bound to the session it started from: default is the administrator's own test session.
        const mk = async (userId: string, tenantId: string, sessionId: string | null = userId === ctx.adminId ? sidOf(ctx.tok_admin) : userId === ctx.admin2Id ? sidOf(ctx.tok_admin2) : null) => (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).createActAsGrants({ user_id: userId, tenant_id: tenantId, session_id: sessionId, reason: "Edit the website for the owner", role: "manager", expires_at: new Date(Date.now() + 30 * 60_000) }))
        const grantRow = async (id: string) => (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listActAsGrants({ id }))[0]

        it("signing out ends the administrator's grants: a new sign-in cannot pick the grant up again", async () => {
          const g = await mk(ctx.adminId, ctx.a.id)
          expect((await category(ctx.tok_admin, ctx.a.id, { [ACT]: g.id })).status).toBe(200)
          expect((await api.post("/sedra/app/auth/logout", {}, H(ctx.tok_admin))).status).toBe(200)
          expect(await grantRow(g.id)).toMatchObject({ ended_by: ctx.adminId, end_reason: "signed_out" })
          const later = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          const r = await category(later, ctx.a.id, { [ACT]: g.id })
          expect(r.status).toBe(403)
          expect(reasonOf(r)).toBe("act_as_ended")
          const rows = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "platform.act_as.end", actor_id: ctx.adminId })
          expect(rows.some((x: any) => x.result_summary?.end_reason === "signed_out" && x.result_summary?.grant_id === g.id)).toBe(true)
        })

        it("sign out everywhere ends grants unless the calling session is kept; an administrator's session revoke ends them too", async () => {
          const g1 = await mk(ctx.adminId, ctx.a.id)
          expect((await api.post("/sedra/app/me/sessions/revoke-all", {}, H(ctx.tok_admin))).status).toBe(200)
          expect((await grantRow(g1.id)).ended_at).toBeNull()
          expect((await api.post("/sedra/app/me/sessions/revoke-all", { keep_current: false }, H(ctx.tok_admin))).status).toBe(200)
          expect(await grantRow(g1.id)).toMatchObject({ end_reason: "signed_out" })

          const t2 = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          const g2 = await mk(ctx.adminId, ctx.a.id)
          expect((await api.post(`/sedra/app/admin/users/${ctx.adminId}/sessions/revoke`, {}, H(ctx.tok_admin2))).status).toBe(200)
          expect(await grantRow(g2.id)).toMatchObject({ ended_by: ctx.admin2Id, end_reason: "sessions_revoked" })
        })

        it("a person who stops being a platform administrator loses the grant at once", async () => {
          const g = await mk(ctx.adminId, ctx.a.id)
          const tenants: any = getContainer().resolve(TENANT_MODULE)
          const pa = await tenants.listPlatformAdmins({ user_id: ctx.adminId })
          await tenants.deletePlatformAdmins(pa.map((x: any) => x.id))
          const r = await category(ctx.tok_admin, ctx.a.id, { [ACT]: g.id })
          expect(r.status).toBe(403)
          expect(reasonOf(r)).toBe("act_as_not_platform_admin")
        })

        it("starting a grant needs a recent sign-in: an old session is refused until it proves itself", async () => {
          const old = await issueSession(getContainer(), ctx.adminId, "email")
          const sid = JSON.parse(Buffer.from(old.access_token.split(".")[1], "base64url").toString()).sid
          const pg: any = getContainer().resolve("__pg_connection__")
          await pg.raw("update foulad_app_session set created_at = now() - interval '3 hours' where id = ?", [sid])
          const r = await start(old.access_token, ctx.a.id)
          expect(r.status).toBe(403)
          expect(reasonOf(r)).toBe("recent_auth_required")
          expect(await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listActAsGrants({ user_id: ctx.adminId })).toHaveLength(0)
        })

        const endRows = async (gid: string) => (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "platform.act_as.end" })).filter((x: any) => x.result_summary?.grant_id === gid)

        it("a grant is bound to its session: another live session of the same administrator, or a grant with no session on record, is act_as_invalid", async () => {
          const g = await mk(ctx.adminId, ctx.a.id)
          const t2 = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          const other = await category(t2, ctx.a.id, { [ACT]: g.id })
          expect(other.status).toBe(403)
          expect(reasonOf(other)).toBe("act_as_invalid")
          expect((await category(ctx.tok_admin, ctx.a.id, { [ACT]: g.id })).status).toBe(200)
          const legacy = await mk(ctx.adminId, ctx.a.id, null)
          expect(reasonOf(await category(ctx.tok_admin, ctx.a.id, { [ACT]: legacy.id }))).toBe("act_as_invalid")
        })

        it("refresh-token reuse ends the grants of that session; the same grant is refused from a second live session", async () => {
          const s1 = await issueSession(getContainer(), ctx.adminId, "email")
          const s2 = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          const g = await mk(ctx.adminId, ctx.a.id, sidOf(s1.access_token))
          expect((await category(s1.access_token, ctx.a.id, { [ACT]: g.id })).status).toBe(200)
          await refreshSession(getContainer(), s1.refresh_token)
          expect(await detectReuse(getContainer(), s1.refresh_token)).toBe(true)
          expect(await grantRow(g.id)).toMatchObject({ end_reason: "session_revoked", ended_by: ctx.adminId })
          expect(reasonOf(await category(s2, ctx.a.id, { [ACT]: g.id }))).toBe("act_as_ended")
          expect(await endRows(g.id)).toHaveLength(1)
        })

        it("revoking a non-current own session, and sign-out everywhere keeping the current one, end the grants of the revoked sessions", async () => {
          const s1 = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          const s2 = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          const g1 = await mk(ctx.adminId, ctx.a.id, sidOf(s1))
          expect((await api.delete(`/sedra/app/me/sessions/${sidOf(s1)}`, H(s2))).status).toBe(200)
          expect(await grantRow(g1.id)).toMatchObject({ end_reason: "session_revoked" })
          expect(reasonOf(await category(s2, ctx.a.id, { [ACT]: g1.id }))).toBe("act_as_ended")

          const s3 = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          const g3 = await mk(ctx.adminId, ctx.a.id, sidOf(s3))
          expect((await api.post("/sedra/app/me/sessions/revoke-all", {}, H(s2))).status).toBe(200) // keeps s2
          expect(await grantRow(g3.id)).toMatchObject({ end_reason: "session_revoked" })
          expect(reasonOf(await category(s2, ctx.a.id, { [ACT]: g3.id }))).toBe("act_as_ended")
        })

        it("ending is idempotent and audited once, also when two paths race", async () => {
          const g = await mk(ctx.adminId, ctx.a.id)
          const sid = sidOf(ctx.tok_admin)
          const results = await Promise.all([endActAsGrantsForSessions(getContainer(), [sid], ctx.adminId), endActAsGrantsForSessions(getContainer(), [sid], ctx.adminId)])
          expect(results.reduce((a, b) => a + b, 0)).toBe(1)
          expect(await endActAsGrantsForSessions(getContainer(), [sid], ctx.adminId)).toBe(0)
          expect(await endRows(g.id)).toHaveLength(1)
          // The administrator's own end of an already ended grant changes and audits nothing.
          const again = await api.post(`/sedra/app/admin/act-as/${g.id}/end`, {}, H(ctx.tok_admin))
          expect(again.status).toBe(200)
          expect(again.data.ended).toBe(false)
          expect(await endRows(g.id)).toHaveLength(1)
        })

        it("starting from another session ends the grant bound to the old one and starts a fresh grant here", async () => {
          const s1 = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          const s2 = (await issueSession(getContainer(), ctx.adminId, "email")).access_token
          // Called directly: POST /admin/act-as is rate limited per IP and this spec stays under it.
          const begin = async (tok: string) => startActAs(getContainer(), withRequestContext((await appActor(getContainer(), `Bearer ${tok}`)).actor, {}, {}, { platform: true }), { tenant_id: ctx.a.id, reason: "Edit the website for the owner", session_id: sidOf(tok) })
          const g1 = await begin(s1)
          expect((await begin(s1)).already).toBe(true)
          const g2 = await begin(s2)
          expect(g2.already).toBe(false)
          expect(g2.grant.id).not.toBe(g1.grant.id)
          expect(await grantRow(g1.grant.id)).toMatchObject({ end_reason: "ended" })
          expect((await category(s2, ctx.a.id, { [ACT]: g2.grant.id })).status).toBe(200)
          expect(reasonOf(await category(s1, ctx.a.id, { [ACT]: g2.grant.id }))).toBe("act_as_invalid")
        })

        it("the administrator's session revoke surfaces a failure to end grants (503, audited, grant left open) and a retry finishes it", async () => {
          const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
          const g = await mk(ctx.adminId, ctx.a.id)
          const real = gov.createAuditLogs.bind(gov)
          let failed = false
          const spy = jest.spyOn(gov, "createAuditLogs").mockImplementation(async (row: any) => {
            if (!failed && row?.capability === "platform.act_as.end") { failed = true; throw Object.assign(new Error("audit store down"), { code: "XX000" }) }
            return real(row)
          })
          const r = await api.post(`/sedra/app/admin/users/${ctx.adminId}/sessions/revoke`, {}, H(ctx.tok_admin2))
          spy.mockRestore()
          expect(r.status).toBe(503)
          expect(reasonOf(r)).toBe("session_cleanup_incomplete")
          expect(JSON.stringify(r.data)).not.toContain("audit store down")
          expect((await grantRow(g.id)).ended_at).toBeNull() // reopened: not ended without its audit row
          const retry = await api.post(`/sedra/app/admin/users/${ctx.adminId}/sessions/revoke`, {}, H(ctx.tok_admin2))
          expect(retry.status).toBe(200)
          expect(retry.data.act_as_grants_ended).toBe(1)
          expect(await grantRow(g.id)).toMatchObject({ end_reason: "sessions_revoked", ended_by: ctx.admin2Id })
          expect(await endRows(g.id)).toHaveLength(1)
        })

        describe("financial downloads and exports are refused while acting (owner decision 2026-12-22)", () => {
          const denied = async (r: any, kind?: string) => {
            expect(r.status).toBe(403)
            expect(reasonOf(r)).toBe("act_as_financial_download")
            if (kind) {
              const rows = (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "act_as.download_denied", actor_id: ctx.adminId })).filter((x: any) => x.input_redacted?.kind === kind)
              expect(rows.length).toBeGreaterThanOrEqual(1)
              expect(rows[0]).toMatchObject({ tenant_id: ctx.a.id, channel: "act_as", action_class: "sensitive" })
            }
          }
          const base = "/sedra/app/businesses/act-shop-a"

          it("quotation PDF, invoice PDF, expense receipt and payment receipt: refused before anything is read or issued, audited, and the same grant still works for a non-financial read", async () => {
            {
              const g = await mk(ctx.adminId, ctx.a.id)
              const h = H(ctx.tok_admin, { [ACT]: g.id })
              await denied(await api.get(`${base}/finance/quotations/q_1/pdf?language=en`, h), "quotation_pdf")
              await denied(await api.get(`${base}/finance/invoices/inv_1/document?language=ar`, h), "invoice_pdf")
              await denied(await api.get(`${base}/finance/expenses/exp_1/attachment`, h), "expense_receipt")
              await denied(await api.get(`${base}/payments/records/pay_1/attachment`, h), "payment_receipt")
              // The ids do not exist: a route that had reached the ledger or the stores would answer 404/409, never this 403, so nothing was read or issued (the registry guard test also pins the check before the producer call).
              // Positive control: the refusal is about the document, not the grant.
              expect((await api.get(`${base}/website`, h)).status).toBe(200)
            }
          })

          it("party-level and ledger reports are refused on the route and the capability; aggregate reports are not; machine-readable exports through invoke too", async () => {
            const g = await mk(ctx.adminId, ctx.a.id)
            const h = H(ctx.tok_admin, { [ACT]: g.id })
            for (const rep of ["general_ledger", "customer_statement", "supplier_statement", "receivables", "payables", "bank_reconciliation"]) await denied(await api.get(`${base}/finance/reports/${rep}?period=this_month`, h))
            const agg = await api.get(`${base}/finance/reports/profit_and_loss?period=this_month`, h)
            expect(reasonOf(agg)).not.toBe("act_as_financial_download")
            for (const [cap, input] of [["finance.quotations.pdf", { id: "q_1" }], ["finance.invoices.document_link", { id: "inv_1" }], ["finance.erp_report", { report: "general_ledger" }], ["finance.bank.reconciliation_movements", {}], ["finance.installments.outstanding", {}]] as const) {
              const r = await api.post("/sedra/app/invoke/" + cap, { tenant: ctx.a.id, input }, h)
              expect([cap, r.status, reasonOf(r)]).toEqual([cap, 403, "act_as_financial_download"])
            }
            // The denied capability attempts are audited by the pipeline with the grant.
            const rows = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "finance.quotations.pdf", actor_id: ctx.adminId, status: "denied" })
            expect(rows).toHaveLength(1)
            expect(rows[0].result_summary?.act_as_grant ?? rows[0].channel).toBeTruthy()
          })

          it("the business's own owner and manager keep their access (the download key is manager by default)", async () => {
            for (const tok of [ctx.tok_owner, ctx.tok_manager]) {
              const r = await api.get(`${base}/finance/expenses/exp_1/attachment`, H(tok))
              expect(reasonOf(r)).not.toBe("act_as_financial_download")
              expect(reasonOf(r)).not.toBe("missing_permission")
            }
          })
        })

        it("a payment receipt cannot be downloaded while acting (payment keys are restricted)", async () => {
          const g = await mk(ctx.adminId, ctx.a.id)
          const r = await api.get("/sedra/app/businesses/act-shop-a/payments/records/pay_x/attachment", H(ctx.tok_admin, { [ACT]: g.id }))
          expect(r.status).toBe(403)
          expect(reasonOf(r) ?? r.data?.error?.code ?? r.data?.code).toBeTruthy()
          // The business's own manager is not the administrator: the restriction is the acting administrator's.
          const m = await api.get("/sedra/app/businesses/act-shop-a/payments/records/pay_x/attachment", H(ctx.tok_manager))
          expect(m.status).not.toBe(200)
        })
      })

      it("starting again returns the active grant", async () => {
        const first = await start(ctx.tok_admin, ctx.a.id)
        const again = await start(ctx.tok_admin, ctx.a.id, "A different reason")
        expect(again.status).toBe(200)
        expect(again.data.already).toBe(true)
        expect(again.data.grant.id).toBe(first.data.grant.id)
        const rows = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listActAsGrants({ user_id: ctx.adminId })
        expect(rows).toHaveLength(1)
        // A second administrator gets their own grant.
        const other = await start(ctx.tok_admin2, ctx.a.id)
        expect(other.data.grant.id).not.toBe(first.data.grant.id)
      })
    })
  },
})
