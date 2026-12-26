import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { THEMES, draftRevision, getSite, publish, updateDraft } from "../../src/lib/foulad/website"
import { runDueSchedules, schedulePublish } from "../../src/lib/foulad/theme-store"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { BUSINESS_MODULE } from "../../src/modules/business"

const revisionOf = (s: any) => draftRevision(s.draft, s.theme_id)
jest.setTimeout(300 * 1000)

const sha = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex")

/**
 * Website unpublish / republish (D8), over HTTP against Postgres: owner round trip keeps the published version, the
 * draft and the history; the store payload shows the closed state; checkout refuses; dry runs write nothing; AI
 * assistants only get an approval (executed by a manager); roles and cross-business access; scheduled publish voided
 * (at unpublish and in the job); publish while offline; audit rows and notifications.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Website unpublish and republish (D8)", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const S = (pk: string) => ({ headers: { "x-publishable-api-key": pk }, validateStatus: () => true })
      const P = (t: string) => `/sedra/app/businesses/${t}/website`
      const gov = () => getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any
      const site = async () => (await api.get("/store/sedra/site", S(ctx.pk))).data.site
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      /** What unpublish and republish must never change. */
      async function kept(tenantId: string) {
        const s = await getSite(getContainer(), tenantId)
        const versions = await (getContainer().resolve(WEBSITE_MODULE) as any).listWebsiteVersions({ tenant_id: tenantId }, { take: 100 })
        return { draft: sha(s.draft), published: sha(s.published), version: s.published_version, versions: sha(versions.map((v: any) => [v.version, v.config])) }
      }

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const a = await provisionTenant(c, { handle: "offco", name: "Off Co" })
        const b = await provisionTenant(c, { handle: "otherco", name: "Other Co" })
        // Website publishing in the plan (republish has the same plan checks as publishing).
        for (const t of [a.tenant, b.tenant]) await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.id, key: "features.website_publishing", value: true, reason: "test", granted_by: "test" })
        Object.assign(ctx, { t: a.tenant, t2: b.tenant, pk: (a as any).publishable_key, region: (a as any).region_id })
        ctx.owner = await user("owner@offco.test")
        ctx.manager = await user("manager@offco.test")
        ctx.viewer = await user("viewer@offco.test")
        ctx.other = await user("owner@otherco.test")
        await tenants.createTenantMembers([
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.owner, role: "owner" },
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.manager, role: "manager" },
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.viewer, role: "viewer" },
          { tenant_id: b.tenant.id, actor_type: "user", actor_id: ctx.other, role: "owner" },
        ])
        for (const k of ["owner", "manager", "viewer", "other"]) ctx[`tok_${k}`] = (await issueSession(c, ctx[k], "email")).access_token
        await getSite(c, a.tenant.id)
        await publish(c, a.tenant.id, "test", "first", false)
        await updateDraft(c, a.tenant.id, { announcement: { en: "draft only" } })
        await publish(c, a.tenant.id, "test", "second", false)
        await updateDraft(c, a.tenant.id, { announcement: { en: "unpublished draft edit" } })
        ctx.before = await kept(a.tenant.id)
        ctx.liveConfig = sha((await site()).config)
      })

      it("status reports the theme customers see: a theme switch in the draft is not live until published", async () => {
        const c = getContainer()
        const status = async () => (await api.post("/sedra/app/invoke/website.status", { tenant: "offco", input: {} }, H(ctx.tok_viewer))).data.data
        const liveTheme = (await getSite(c, ctx.t.id)).theme_id
        const before = await status()
        expect(before).toMatchObject({ theme_id: liveTheme, draft_theme_id: liveTheme, published_theme_id: liveTheme, theme_change_unpublished: false })
        const other = (THEMES as any[]).map((t) => t.id).find((id) => id !== liveTheme)
        const s0 = await getSite(c, ctx.t.id)
        // ADR 0020: choosing another theme is closed, so this simulates an existing site whose draft theme differs from the live one.
        await (c.resolve(WEBSITE_MODULE) as any).updateWebsites({ id: s0.id, theme_id: other })
        const switched = await status()
        // The draft's theme changed; customers still see the published one, and the switch counts as an unpublished change.
        expect(switched).toMatchObject({ theme_id: other, draft_theme_id: other, published_theme_id: liveTheme, theme_change_unpublished: true, draft_has_unpublished_changes: true })
        await publish(c, ctx.t.id, "test", "theme switch", false)
        expect(await status()).toMatchObject({ theme_id: other, published_theme_id: other, theme_change_unpublished: false })
      })

      it("owner round trip: dry run writes nothing; unpublish closes the store and checkout; republish restores exactly the last version", async () => {
        expect((await api.get(P("offco"), H(ctx.tok_viewer))).data.website).toMatchObject({ published_state: "live", unpublished_at: null, published_version: 2 })

        // Dry run: a preview, nothing written.
        const dry = await api.post(`${P("offco")}/unpublish`, { dry_run: true }, H(ctx.tok_owner))
        expect(dry.status).toBe(200)
        expect(dry.data).toMatchObject({ dry_run: true, preview: { published_state: "live", can_unpublish: true, published_version: 2 } })
        expect((await site()).mode).toBe("published")
        expect(await gov().listAuditLogs({ tenant_id: ctx.t.id, capability: "website.unpublish" })).toHaveLength(0)

        // Persisted.
        const off = await api.post(`${P("offco")}/unpublish`, { note: "Holiday" }, H(ctx.tok_owner))
        expect(off.status).toBe(200)
        expect(off.data).toMatchObject({ published_state: "unpublished", published_version: 2, changed: true, unpublished_by: `user:${ctx.owner}` })
        expect(await kept(ctx.t.id)).toEqual(ctx.before)
        const again = await api.post(`${P("offco")}/unpublish`, {}, H(ctx.tok_owner))
        expect(again.data).toMatchObject({ published_state: "unpublished", changed: false })

        // Store payload: the closed state, no configuration, no draft content.
        const s = await api.get("/store/sedra/site", S(ctx.pk))
        expect(s.status).toBe(200)
        expect(s.data.site).toMatchObject({ mode: "unpublished", published_state: "unpublished", config: null, unavailable: { branding: { store_name: expect.anything() } } })
        expect(JSON.stringify(s.data.site)).not.toContain("unpublished draft edit")
        // docs/contracts/business-profile.md: `site.business` rides along in every mode, the closed state included
        // (core-acceptance "business profile ... store payload" reads it on qa-shop).
        expect(s.data.site.business).toMatchObject({ trading_name: { en: "Off Co" } })
        // A preview link still shows the draft to the team.
        const pv = (await api.post(`${P("offco")}/preview-token`, {}, H(ctx.tok_manager))).data
        const tok = pv.preview_url ? new URL(pv.preview_url).searchParams.get("preview") : null
        if (tok) expect((await api.get(`/store/sedra/site?preview=${tok}`, S(ctx.pk))).data.site.mode).toBe("preview")

        // Reads reflect it.
        expect((await api.get(P("offco"), H(ctx.tok_viewer))).data.website).toMatchObject({ published_state: "unpublished", published_version: 2 })
        const st = await api.post("/sedra/app/invoke/website.status", { tenant: "offco", input: {} }, H(ctx.tok_viewer))
        expect(st.data.data).toMatchObject({ published: false, published_version: 2, published_state: "unpublished" })

        // Checkout refuses (before payment and before the order), whatever the cart holds.
        const cart = await api.post("/store/carts", { region_id: ctx.region }, S(ctx.pk))
        expect(cart.status).toBe(200)
        const done = await api.post(`/store/carts/${cart.data.cart.id}/complete`, {}, S(ctx.pk))
        expect(done.status).toBe(403)
        expect(done.data.error.details).toMatchObject({ reason: "website_unpublished", code: "store_unavailable" })

        // Republish: dry run first, then persisted; exactly the last published version, no new version.
        const rdry = await api.post(`${P("offco")}/republish`, { dry_run: true }, H(ctx.tok_owner))
        expect(rdry.data).toMatchObject({ dry_run: true, preview: { can_republish: true, restores_version: 2 } })
        expect((await site()).published_state).toBe("unpublished")
        const on = await api.post(`${P("offco")}/republish`, {}, H(ctx.tok_owner))
        expect(on.data).toMatchObject({ published_state: "live", published_version: 2, changed: true, unpublished_at: null })
        expect(await kept(ctx.t.id)).toEqual(ctx.before)
        const live = await site()
        expect(live).toMatchObject({ mode: "published", version: 2 })
        expect(live.published_state).toBeUndefined()
        expect(sha(live.config)).toBe(ctx.liveConfig)
        expect((await api.post(`/store/carts/${cart.data.cart.id}/complete`, {}, S(ctx.pk))).data?.error?.details?.reason).not.toBe("website_unpublished")

        // Audit rows and notifications for both actions.
        const audits = await gov().listAuditLogs({ tenant_id: ctx.t.id, capability: ["website.unpublish", "website.republish"] }, { take: 20 })
        expect(audits.map((a: any) => [a.capability, a.actor_id, a.status]).sort()).toEqual([["website.republish", ctx.owner, "success"], ["website.unpublish", ctx.owner, "success"], ["website.unpublish", ctx.owner, "success"]])
        const notes = await (getContainer().resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ tenant_id: ctx.t.id, type: "website_status" }, { take: 20 })
        expect(notes.map((n: any) => n.data.event).sort()).toEqual(["republished", "republished", "unpublished", "unpublished"])
        expect(notes.find((n: any) => n.data.event === "unpublished")).toMatchObject({ severity: "warning" })
      })

      it("roles and isolation: owner only in the app; viewers, managers' direct calls and other businesses are refused", async () => {
        expect((await api.post(`${P("offco")}/unpublish`, {}, H(ctx.tok_viewer))).status).toBe(403)
        expect((await api.post(`${P("offco")}/unpublish`, {}, H(ctx.tok_manager))).status).toBe(403)
        expect([403, 404]).toContain((await api.post(`${P("offco")}/unpublish`, {}, H(ctx.tok_other))).status)
        expect([403, 404]).toContain((await api.post(`${P("offco")}/republish`, {}, H(ctx.tok_other))).status)
        expect([403, 404]).toContain((await api.post("/sedra/app/invoke/website.unpublish", { tenant: "offco", input: {}, idempotency_key: crypto.randomUUID() }, H(ctx.tok_other))).status)
        expect((await site()).mode).toBe("published")
        // Never published: nothing to take offline.
        const never = await api.post(`${P("otherco")}/unpublish`, {}, H(ctx.tok_other))
        expect(never.status).toBe(409)
        expect(never.data.error.details.reason).toBe("never_published")
        // Taking offline one business never touches another.
        await api.post(`${P("offco")}/unpublish`, {}, H(ctx.tok_owner))
        expect((await getSite(getContainer(), ctx.t2.id)).unpublished_at).toBeNull()
      })

      it("an AI assistant only creates approval requests (dry run separate); a manager's approval executes them", async () => {
        const c = getContainer()
        const s = generateSecret("fos_ai")
        const client = await (c.resolve(TENANT_MODULE) as any).createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ["storefront:read", "storefront:write"] } })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: ctx.t.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        const AI = { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
        const inv = (cap: string, input: any, extra: any = {}) => api.post(`/sedra/agent/invoke/${cap}`, { tenant: "offco", input, idempotency_key: crypto.randomUUID(), ...extra }, AI)

        const dry = await inv("website.unpublish", {}, { dry_run: true })
        expect(dry.data).toMatchObject({ status: "dry_run", data: { preview: { can_unpublish: true } } })
        const req = await inv("website.unpublish", { note: "assistant suggestion" })
        expect(req.data.status).toBe("pending_approval")
        expect((await site()).mode).toBe("published")
        const apr = (await gov().listApprovalRequests({ id: req.data.approval_id }, { take: 1 }))[0]
        expect(apr).toMatchObject({ capability: "website.unpublish", status: "pending", requested_by_type: "api_client" })
        const pending = await gov().listAuditLogs({ tenant_id: ctx.t.id, capability: "website.unpublish", status: "pending_approval" })
        expect(pending).toHaveLength(1)
        expect(await gov().listAuditLogs({ tenant_id: ctx.t.id, capability: "website.unpublish", status: "dry_run" })).toHaveLength(1)

        expect((await api.post(`/sedra/app/approvals/${req.data.approval_id}/decide`, { decision: "approve" }, H(ctx.tok_viewer))).status).toBe(403)
        const dec = await api.post(`/sedra/app/approvals/${req.data.approval_id}/decide`, { decision: "approve" }, H(ctx.tok_manager))
        expect(dec.data.status).toBe("executed")
        expect((await site()).published_state).toBe("unpublished")
        expect((await getSite(c, ctx.t.id)).unpublished_by).toBe(`api_client:${client.id}`)

        const back = await inv("website.republish", {})
        expect(back.data.status).toBe("pending_approval")
        expect((await site()).published_state).toBe("unpublished")
        expect((await api.post(`/sedra/app/approvals/${back.data.approval_id}/decide`, { decision: "approve" }, H(ctx.tok_owner))).data.status).toBe("executed")
        expect(await kept(ctx.t.id)).toEqual(ctx.before)
        expect((await site()).mode).toBe("published")
      })

      it("scheduled publish: voided by unpublish, refused while offline, and voided by the job if it races", async () => {
        const c = getContainer()
        const rev = revisionOf(await getSite(c, ctx.t.id) as any)
        const sch = await schedulePublish(c, ctx.t.id, `user:${ctx.owner}`, { run_at: new Date(Date.now() + 3600e3).toISOString(), if_revision: rev })
        const dry = await api.post(`${P("offco")}/unpublish`, { dry_run: true }, H(ctx.tok_owner))
        expect(dry.data.preview.will_void_schedule_id).toBe(sch.schedule!.id)
        const off = await api.post(`${P("offco")}/unpublish`, {}, H(ctx.tok_owner))
        expect(off.data.voided_schedule_id).toBe(sch.schedule!.id)
        const [row] = await (c.resolve(WEBSITE_MODULE) as any).listWebsiteSchedules({ id: sch.schedule!.id }, { take: 1 })
        expect(row).toMatchObject({ state: "void", outcome: { reason: "website_unpublished" } })
        expect(await gov().listAuditLogs({ tenant_id: ctx.t.id, capability: "website.schedule.void" })).toHaveLength(1)

        const refused = await api.post(`${P("offco")}/schedule`, { run_at: new Date(Date.now() + 3600e3).toISOString(), if_revision: rev }, H(ctx.tok_owner))
        expect(refused.status).toBe(409)
        expect(refused.data.error.details.reason).toBe("website_unpublished")

        // A due schedule that raced the unpublish (inserted as if created just before): the job publishes nothing.
        const raced = await (c.resolve(WEBSITE_MODULE) as any).createWebsiteSchedules({ tenant_id: ctx.t.id, run_at: new Date(Date.now() - 1000), state: "scheduled", draft_revision: rev, theme_id: (await getSite(c, ctx.t.id)).theme_id, theme_version: 1, config: {}, scheduled_by: `user:${ctx.owner}` })
        const out = await runDueSchedules(c)
        expect(out).toMatchObject({ published: 0, void: 1 })
        const [r2] = await (c.resolve(WEBSITE_MODULE) as any).listWebsiteSchedules({ id: raced.id }, { take: 1 })
        expect(r2).toMatchObject({ state: "void", outcome: { reason: "website_unpublished" } })
        expect(await kept(ctx.t.id)).toEqual(ctx.before)
        expect((await site()).published_state).toBe("unpublished")
      })

      it("publishing (a person's decision) while offline publishes the draft and brings the website back online", async () => {
        await api.post(`${P("offco")}/unpublish`, {}, H(ctx.tok_owner))
        const pub = await api.post(`${P("offco")}/publish`, {}, H(ctx.tok_owner))
        expect(pub.data.published_version).toBe(3)
        const live = await site()
        expect(live).toMatchObject({ mode: "published", version: 3 })
        expect(live.config.announcement.en).toBe("unpublished draft edit")
        expect((await api.get(P("offco"), H(ctx.tok_viewer))).data.website.published_state).toBe("live")
      })
    })
  },
})
