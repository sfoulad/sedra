import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import jwt from "jsonwebtoken"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { issueSession } from "../../src/lib/foulad/app-auth"
import "../../src/lib/foulad/capabilities"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { BUSINESS_MEMORY_MODULE } from "../../src/modules/business-memory"
import { defineSkill, getSkill, recipientsOf, tick } from "../../src/lib/foulad/workforce"
import { WORKFORCE_DEFAULT_SKILLS, applyWorkforceDefaults, applyWorkforceDefaultsTo } from "../../src/lib/foulad/workforce/defaults"

jest.setTimeout(300 * 1000)

/**
 * The default Living Workforce skill configuration (owner decision 2026-12-03) on real Postgres: defaults resolve for a
 * new business with no owner action, a manager's explicit choice is never overwritten, sensitive or unclassified skills
 * are never switched on, the platform-admin action is idempotent and can target exact handles, and config and runs stay
 * per business (vendor seats get nothing extra).
 */
delete process.env.SEDRA_DISABLE_LIVING_WORKFORCE // on by default (owner directive 2026-12-05)
const SAFE_KEYS = WORKFORCE_DEFAULT_SKILLS.filter((d) => d.default === "on").map((d) => d.skill_key).sort()

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Living Workforce default skills", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      let n = 0
      const stamp = Date.now()
      const call = (actor: any, capability: string, input: any, tenantId: string) =>
        invoke(getContainer(), actor, { capability, tenant: tenantId, input, idempotency_key: `it-wfd-${++n}-${Date.now()}` }, { channel: "app" }) as Promise<any>
      const member = (id: string, tenantId: string, role: string) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: role as any } })
      const pg = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const q = async (sql: string, b: any[] = []) => (await pg().raw(sql, b)).rows as any[]
      const rowsOf = (tenantId: string) => q(`select * from foulad_workforce_skill where tenant_id = ? and deleted_at is null order by skill_key`, [tenantId])
      // withFlag("", fn) runs fn with the Living Workforce kill switch set (feature off); any other value runs it with the kill switch cleared (on by default).
      const withFlag = async <T>(v: string, fn: () => Promise<T>) => { const was = process.env.SEDRA_DISABLE_LIVING_WORKFORCE; if (v === "") process.env.SEDRA_DISABLE_LIVING_WORKFORCE = "1"; else delete process.env.SEDRA_DISABLE_LIVING_WORKFORCE; try { return await fn() } finally { if (was === undefined) delete process.env.SEDRA_DISABLE_LIVING_WORKFORCE; else process.env.SEDRA_DISABLE_LIVING_WORKFORCE = was } }
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      const activities = (tenantId: string) => (getContainer().resolve(BUSINESS_MEMORY_MODULE) as any).listBusinessActivities({ tenant_id: tenantId, action: "workforce_skill_configured" }, { take: 100 }) as Promise<any[]>

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        // Created with the flag off, so they start with nothing stored (the situation of every existing business).
        const mk = (handle: string, name: string, extra: any = {}) => withFlag("", () => provisionTenant(c, { handle: `${handle}${stamp}${++n}`, name, ...extra })).then((r: any) => r.tenant)
        ctx.shop = await mk("wfdshop", "WFD Shop", { settings: { test_business: true } })
        ctx.other = await mk("wfdother", "WFD Other", { settings: { test_business: true } })
        ctx.ownerId = await user(`owner${stamp}${n}@wfd.bh`)
        ctx.managerId = await user(`manager${stamp}${n}@wfd.bh`)
        ctx.vendorId = await user(`vendor${stamp}${n}@wfd.bh`)
        ctx.otherOwner = await user(`otherowner${stamp}${n}@wfd.bh`)
        await tenants.createTenantMembers([
          { tenant_id: ctx.shop.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
          { tenant_id: ctx.shop.id, actor_type: "user", actor_id: ctx.managerId, role: "manager" },
          { tenant_id: ctx.shop.id, actor_type: "user", actor_id: ctx.vendorId, role: "manager", vendor_id: "ven_default_skills" },
          { tenant_id: ctx.other.id, actor_type: "user", actor_id: ctx.otherOwner, role: "owner" },
        ])
        const adminId = await user(`admin${stamp}${n}@wfd.bh`)
        ctx.adminId = adminId
        await tenants.createPlatformAdmins({ user_id: adminId })
        ctx.admin = (await issueSession(c, adminId, "email")).access_token
        ctx.nonAdmin = (await issueSession(c, ctx.ownerId, "email")).access_token
      })

      it("a new business gets the safe skills on, source 'default v1', with no owner action; the engine runs them", async () => {
        const c = getContainer()
        expect(await rowsOf(ctx.shop.id)).toHaveLength(0)
        const fresh: any = await provisionTenant(c, { handle: `wfdnew${stamp}${++n}`, name: "WFD New", settings: { test_business: true } })
        const rows = await rowsOf(fresh.tenant.id)
        expect(rows.map((r) => r.skill_key).sort()).toEqual(SAFE_KEYS)
        for (const r of rows) {
          expect(r).toMatchObject({ enabled: true, version: 1, updated_by: "default v1" })
          expect(r.next_run_at).toBeTruthy()
        }
        // Audited: one continuity-log row per skill, naming the source and what changed.
        const acts = await activities(fresh.tenant.id)
        expect(acts).toHaveLength(SAFE_KEYS.length)
        expect(acts[0]).toMatchObject({ actor_type: "system", actor_id: "system:provision" })
        expect(acts[0].details).toMatchObject({ source: "default v1", defaults_version: 1, classification: "safe", before: null, after: { enabled: true } })
        // Effective configuration read through the app contract: enabled, and the skill's own parameter defaults.
        const owner = await user(`fresh-owner${stamp}${n}@wfd.bh`)
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: fresh.tenant.id, actor_type: "user", actor_id: owner, role: "owner" })
        const list = await call(member(owner, fresh.tenant.id, "owner"), "workforce.skills.list", {}, fresh.tenant.id)
        expect(list.ok).toBe(true)
        expect(list.data.skills.filter((s: any) => s.enabled).map((s: any) => s.skill_key).sort()).toEqual(SAFE_KEYS)
        expect(list.data.skills.find((s: any) => s.skill_key === "manager.daily_briefing").params.ai_assist).toBe(false)
        // The engine runs them without anyone enabling anything.
        const t: any = await tick(c)
        expect(t.started).toBeGreaterThan(0)
        const stock = await q(`select status, trigger_type from foulad_workforce_run where tenant_id = ? and skill_key = 'inventory.stock_watch'`, [fresh.tenant.id])
        expect(stock).toEqual([{ status: "succeeded", trigger_type: "schedule" }])
        // A running skill that is not a default (a business created while the release flag is off) writes nothing.
        const off: any = await withFlag("", () => provisionTenant(c, { handle: `wfdoff${stamp}${++n}`, name: "WFD Off", settings: { test_business: true } }))
        expect(await rowsOf(off.tenant.id)).toHaveLength(0)
      })

      it("existing manager choices are preserved; only missing settings are created; a second apply changes nothing", async () => {
        const mgr = member(ctx.managerId, ctx.shop.id, "manager")
        // The manager turned stock watch OFF and tuned unpaid follow-up (explicit choices, before any default exists).
        expect((await call(mgr, "workforce.skills.configure", { skill_key: "inventory.stock_watch", enabled: false }, ctx.shop.id)).ok).toBe(true)
        expect((await call(mgr, "workforce.skills.configure", { skill_key: "finance.unpaid_followup", enabled: true, params: { remind_after_hours: 12, escalate_after_hours: 24 } }, ctx.shop.id)).ok).toBe(true)
        const before = Object.fromEntries((await rowsOf(ctx.shop.id)).map((r) => [r.skill_key, r]))

        const first = await applyWorkforceDefaults(getContainer(), ctx.shop.id, { actorId: "platform_admin_1" })
        expect(first.created).toBe(SAFE_KEYS.length - 2)
        expect(first.kept).toBe(2)
        expect(first.skills.filter((s) => s.outcome === "kept").map((s) => s.skill_key).sort()).toEqual(["finance.unpaid_followup", "inventory.stock_watch"])

        const after = Object.fromEntries((await rowsOf(ctx.shop.id)).map((r) => [r.skill_key, r]))
        for (const k of ["inventory.stock_watch", "finance.unpaid_followup"]) {
          expect(after[k]).toEqual(before[k]) // untouched: enabled, params, version, source, schedule, timestamps
          expect(after[k].updated_by).toBe(ctx.managerId)
        }
        expect(after["inventory.stock_watch"].enabled).toBe(false)
        expect(after["finance.unpaid_followup"].params).toMatchObject({ remind_after_hours: 12, escalate_after_hours: 24 })
        for (const k of SAFE_KEYS.filter((k) => !before[k])) expect(after[k]).toMatchObject({ enabled: true, version: 1, updated_by: "default v1" })

        // Idempotent: nothing created, nothing changed, no further audit rows.
        const audited = (await activities(ctx.shop.id)).length
        const again = await applyWorkforceDefaults(getContainer(), ctx.shop.id, { actorId: "platform_admin_1" })
        expect(again).toMatchObject({ created: 0, kept: SAFE_KEYS.length })
        expect(await rowsOf(ctx.shop.id)).toEqual(Object.values(after).sort((a: any, b: any) => (a.skill_key < b.skill_key ? -1 : 1)))
        expect((await activities(ctx.shop.id)).length).toBe(audited)

        // A manager can still change a default row afterwards (their choice is then theirs, source = their id).
        const list = await call(mgr, "workforce.skills.list", { specialist: "marketing" }, ctx.shop.id)
        const cur = list.data.skills[0]
        expect((await call(mgr, "workforce.skills.configure", { skill_key: cur.skill_key, enabled: false, if_version: cur.settings_version }, ctx.shop.id)).ok).toBe(true)
        await applyWorkforceDefaults(getContainer(), ctx.shop.id, { actorId: "platform_admin_1" })
        const [mine] = (await rowsOf(ctx.shop.id)).filter((r) => r.skill_key === cur.skill_key)
        expect(mine).toMatchObject({ enabled: false, version: 2, updated_by: ctx.managerId })
      })

      it("sensitive and unclassified skills are never switched on by the defaults", async () => {
        const reg = (key: string) => defineSkill({ key, version: "1.0.0", specialist: "finance", kind: "scheduled", title: { en: "t", ar: "ت" }, description: { en: "t", ar: "ت" }, triggers_text: { en: "t", ar: "ت" }, covers: [], params: {}, capabilities: ["reports.inventory"], events: [], schedule: { every_minutes: 60 }, async run() { return { decision: {} } } })
        if (!getSkill("test.sensitive_demo")) reg("test.sensitive_demo")
        if (!getSkill("test.unclassified")) reg("test.unclassified")
        const entries = WORKFORCE_DEFAULT_SKILLS as any[]
        entries.push({ skill_key: "test.sensitive_demo", classification: "sensitive", default: "off", reason: "Would contact customers." })
        try {
          await applyWorkforceDefaults(getContainer(), ctx.shop.id, { actorId: "platform_admin_1" })
          const keys = (await rowsOf(ctx.shop.id)).map((r) => r.skill_key).sort()
          expect(keys).toEqual(SAFE_KEYS)
          expect(keys).not.toContain("test.sensitive_demo")
          expect(keys).not.toContain("test.unclassified")
          // A sensitive entry set to "on" is refused outright; nothing is written for any business.
          entries[entries.length - 1] = { ...entries[entries.length - 1], default: "on" }
          await expect(applyWorkforceDefaults(getContainer(), ctx.other.id, { actorId: "platform_admin_1" })).rejects.toThrow(/sensitive skill must be off or propose_only/)
          expect(await rowsOf(ctx.other.id)).toHaveLength(0)
        } finally { entries.pop() }
      })

      it("isolation: handles target exact businesses; config, runs and recipients stay per business; vendor seats get nothing extra", async () => {
        const r: any = await applyWorkforceDefaultsTo(getContainer(), { handles: [ctx.shop.handle, "no-such-handle"] }, { mode: "apply", actorId: "platform_admin_1" })
        expect(r.businesses.map((b: any) => b.handle)).toEqual([ctx.shop.handle])
        expect(r.not_found).toEqual(["no-such-handle"])
        expect(await rowsOf(ctx.shop.id)).toHaveLength(SAFE_KEYS.length)
        expect(await rowsOf(ctx.other.id)).toHaveLength(0) // not targeted: untouched

        await applyWorkforceDefaults(getContainer(), ctx.other.id, { actorId: "platform_admin_1" })
        expect((await rowsOf(ctx.shop.id)).every((x) => x.tenant_id === ctx.shop.id)).toBe(true)
        // One business's owner reads only their own business, and not the other's.
        const mine = await call(member(ctx.otherOwner, ctx.other.id, "owner"), "workforce.skills.list", {}, ctx.other.id)
        expect(mine.ok).toBe(true)
        expect((await call(member(ctx.otherOwner, ctx.other.id, "owner"), "workforce.skills.list", {}, ctx.shop.id)).error.code).toBe("tenant_forbidden")
        // Runs are per business: running one business's tick adds no run to a business with the skills switched off.
        await q(`update foulad_workforce_skill set enabled = false where tenant_id = ?`, [ctx.other.id])
        await tick(getContainer())
        expect(await q(`select 1 from foulad_workforce_run where tenant_id = ?`, [ctx.other.id])).toHaveLength(0)
        expect((await q(`select 1 from foulad_workforce_run where tenant_id = ?`, [ctx.shop.id])).length).toBeGreaterThan(0)
        // Vendor seats: not recipients of workforce notifications, and cannot read or change the skills (not vendor-aware).
        expect(await recipientsOf(getContainer(), ctx.shop.id, "managers_and_owners")).toEqual(expect.arrayContaining([ctx.ownerId, ctx.managerId]))
        expect(await recipientsOf(getContainer(), ctx.shop.id, "managers_and_owners")).not.toContain(ctx.vendorId)
        const seat = { ...member(ctx.vendorId, ctx.shop.id, "manager"), vendorScopes: { [ctx.shop.id]: "ven_default_skills" } }
        const denied = await call(seat as any, "workforce.skills.list", {}, ctx.shop.id)
        expect(denied.ok).toBe(false)
        expect(denied.error).toMatchObject({ code: "forbidden" })
      })

      it("the platform-admin action: preview writes nothing, apply by handle, idempotent, audited, platform admins only", async () => {
        const url = "/sedra/app/admin/workforce/defaults"
        // Access: not a platform admin, no body, both targets, unknown field.
        expect((await api.post(url, { mode: "apply", handles: [ctx.shop.handle] }, H(ctx.nonAdmin))).status).toBe(403)
        expect((await api.post(url, { mode: "apply" }, H(ctx.admin))).status).toBe(400)
        expect((await api.post(url, { mode: "apply", handles: [ctx.shop.handle], all: true }, H(ctx.admin))).status).toBe(400)
        expect((await api.post(url, { handles: [ctx.shop.handle] }, H(ctx.admin))).status).toBe(400) // mode has no default
        expect((await api.post(url, { mode: "apply", handles: ["Not A Handle"] }, H(ctx.admin))).status).toBe(400)
        expect((await api.get(url, H(ctx.nonAdmin))).status).toBe(403)
        const cfg = await api.get(url, H(ctx.admin))
        expect(cfg.data).toMatchObject({ version: 1, source: "default v1" })
        expect(cfg.data.skills.map((s: any) => s.skill_key).sort()).toEqual(SAFE_KEYS)

        const preview = await api.post(url, { mode: "preview", handles: [ctx.shop.handle] }, H(ctx.admin))
        expect(preview.status).toBe(200)
        expect(preview.data.totals).toMatchObject({ businesses: 1, created: SAFE_KEYS.length, kept: 0 })
        expect(await rowsOf(ctx.shop.id)).toHaveLength(0)

        const applied = await api.post(url, { mode: "apply", handles: [ctx.shop.handle] }, H(ctx.admin))
        expect(applied.data.totals).toMatchObject({ businesses: 1, created: SAFE_KEYS.length, kept: 0 })
        expect(await rowsOf(ctx.shop.id)).toHaveLength(SAFE_KEYS.length)
        expect(await rowsOf(ctx.other.id)).toHaveLength(0)
        const rows1 = await rowsOf(ctx.shop.id)
        const again = await api.post(url, { mode: "apply", handles: [ctx.shop.handle] }, H(ctx.admin))
        expect(again.data.totals).toMatchObject({ businesses: 1, created: 0, kept: SAFE_KEYS.length })
        expect(await rowsOf(ctx.shop.id)).toEqual(rows1)

        // Audited as a platform action, with the input and totals; the continuity log names the source.
        const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        const audits = await gov.listAuditLogs({ capability: "workforce.defaults.apply" }, { take: 20 })
        expect(audits.length).toBeGreaterThanOrEqual(3)
        expect(audits.some((a: any) => a.action_class === "write" && a.result_summary?.totals?.created === SAFE_KEYS.length)).toBe(true)
        expect((await activities(ctx.shop.id)).every((a: any) => a.details.source === "default v1")).toBe(true)

        // all: true reaches the remaining business too (and keeps what exists).
        const all = await api.post(url, { mode: "apply", all: true }, H(ctx.admin))
        expect(all.status).toBe(200)
        expect(await rowsOf(ctx.other.id)).toHaveLength(SAFE_KEYS.length)
        expect(await rowsOf(ctx.shop.id)).toEqual(rows1)

        // Release flag off: nothing is written and the result says so.
        const flagOff: any = await withFlag("", () => applyWorkforceDefaultsTo(getContainer(), { all: true }, { mode: "apply", actorId: "x" }))
        expect(flagOff.skipped).toBe("living_workforce_disabled")
      })
      it("the admin dashboard (Sedra page, Workforce tab): Medusa admin session, platform admins only, named businesses only, same result and audit", async () => {
        const url = "/admin/foulad/workforce/defaults"
        const c = getContainer()
        const secret = (c.resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret
        const adminToken = (userId: string) => jwt.sign({ actor_id: userId, actor_type: "user", auth_identity_id: `authid_${userId}`, app_metadata: { user_id: userId } }, secret, { expiresIn: "1h" })
        const A = (userId: string) => H(adminToken(userId))
        // No admin session at all, a non-platform-admin admin user, and the shopper/app bearer are all refused.
        expect((await api.get(url, { validateStatus: () => true })).status).toBe(401)
        expect((await api.post(url, { mode: "preview", handles: [ctx.shop.handle] }, A(ctx.ownerId))).status).toBe(403)
        expect((await api.get(url, A(ctx.ownerId))).status).toBe(403)
        expect((await api.post(url, { mode: "preview", handles: [ctx.shop.handle] }, H(ctx.admin))).status).toBe(401)
        // Validation: mode has no default, "all" is not offered here, handles are exact.
        expect((await api.post(url, { handles: [ctx.shop.handle] }, A(ctx.adminId))).status).toBe(400)
        expect((await api.post(url, { mode: "apply", all: true }, A(ctx.adminId))).status).toBe(400)
        expect((await api.post(url, { mode: "apply", handles: ["Not A Handle"] }, A(ctx.adminId))).status).toBe(400)
        expect((await api.get(url, A(ctx.adminId))).data).toMatchObject({ version: 1, source: "default v1" })

        const preview = await api.post(url, { mode: "preview", handles: [ctx.shop.handle] }, A(ctx.adminId))
        expect(preview.status).toBe(200)
        expect(preview.data.totals).toMatchObject({ businesses: 1, created: SAFE_KEYS.length, kept: 0 })
        expect(await rowsOf(ctx.shop.id)).toHaveLength(0)
        const applied = await api.post(url, { mode: "apply", handles: [ctx.shop.handle] }, A(ctx.adminId))
        expect(applied.data.totals).toMatchObject({ businesses: 1, created: SAFE_KEYS.length, kept: 0 })
        expect(await rowsOf(ctx.shop.id)).toHaveLength(SAFE_KEYS.length)
        expect(await rowsOf(ctx.other.id)).toHaveLength(0)
        const again = await api.post(url, { mode: "apply", handles: [ctx.shop.handle] }, A(ctx.adminId))
        expect(again.data.totals).toMatchObject({ businesses: 1, created: 0, kept: SAFE_KEYS.length })
        const audits = await (c.resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: "workforce.defaults.apply", actor_id: ctx.adminId }, { take: 20 })
        expect(audits.some((a: any) => a.action_class === "write" && a.result_summary?.totals?.created === SAFE_KEYS.length)).toBe(true)
      })

    })
  },
})
