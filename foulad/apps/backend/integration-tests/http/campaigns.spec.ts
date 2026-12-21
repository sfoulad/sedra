import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { getSite, publish } from "../../src/lib/foulad/website"
import { syncCalendar } from "../../src/lib/foulad/calendar"
import { campaignPreviewToken, markPendingApproval, runCampaignTick } from "../../src/lib/foulad/campaigns"
import { runCampaigns } from "../../src/jobs/campaigns"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { COMMERCE_CALENDAR_MODULE } from "../../src/modules/commerce-calendar"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(300 * 1000)
delete process.env.SEDRA_DISABLE_CAMPAIGNS // on by default (owner directive 2026-12-05)

const sha = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex")
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * D5 Commerce Calendar and campaigns, end to end over HTTP: calendar, pack → draft → preview → schedule (owner) →
 * shown inside its window with the job stopped → expired; edits void approvals; overlaps, stale snapshots, cancel,
 * failed activation with retries, the assistant approval path, cross-business denial, the release flag, and the
 * merchant's draft, published website and versions untouched throughout (hashes).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Commerce Calendar and campaigns (D5)", () => {
      // These dates are fixed in 2026 (the calendar window of Bahrain National Day), and the API reads the wall clock. Without this the suite
      // stops passing the moment real time is past 17 Dec 2026 ("window_passed"). Only Date is faked, and it keeps running at real speed, so
      // timers, jobs and the short real windows below behave as before.
      beforeAll(() => {
        jest.useFakeTimers({
          now: new Date("2026-12-01T08:00:00Z"),
          advanceTimers: true,
          doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
        })
      })
      afterAll(() => {
        jest.useRealTimers()
      })
      // The clock above is faked in JS only: an approval created here carries a faked expires_at, while the decide SQL guard compares it with
      // the database clock. Once real time passes the faked creation time plus the approval lifetime, the approval would read as expired
      // ("Approval request expired"). Push its expiry past the database clock before deciding; nothing else about the approval changes.
      const keepApprovalLive = async (approvalId: string) => {
        await (getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any).raw("update foulad_approval_request set expires_at = now() + interval '1 hour' where id = ?", [approvalId])
      }
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const S = (pk: string) => ({ headers: { "x-publishable-api-key": pk }, validateStatus: () => true })
      const P = (t: string) => `/sedra/app/businesses/${t}`
      const site = async () => (await api.get("/store/sedra/site", S(ctx.pk))).data.site
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      /** Draft, published configuration and versions: what a campaign must never change. */
      async function websiteHash(tenantId: string) {
        const s = await getSite(getContainer(), tenantId)
        const versions = await (getContainer().resolve(WEBSITE_MODULE) as any).listWebsiteVersions({ tenant_id: tenantId }, { take: 100 })
        return { draft: sha(s.draft), published: sha(s.published), version: s.published_version, versions: sha(versions.map((v: any) => [v.version, v.config])) }
      }
      const iso = (ms: number) => new Date(Date.now() + ms).toISOString()
      async function draft(token: string, body: Record<string, any>) {
        return api.post(`${P("campco")}/campaigns`, { idempotency_key: crypto.randomUUID(), ...body }, H(token))
      }

      beforeEach(async () => {
        delete process.env.SEDRA_DISABLE_CAMPAIGNS
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const a = await provisionTenant(c, { handle: "campco", name: "Camp Co" })
        const b = await provisionTenant(c, { handle: "otherco", name: "Other Co" })
        Object.assign(ctx, { t: a.tenant, t2: b.tenant, pk: (a as any).publishable_key })
        ctx.owner = await user("owner@campco.test")
        ctx.manager = await user("manager@campco.test")
        ctx.viewer = await user("viewer@campco.test")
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
        // Two syncs at once (the job on two workers, or the job and the seed script) must both succeed.
        await Promise.all([syncCalendar(c, new Date("2026-12-01T08:00:00Z")), syncCalendar(c, new Date("2026-12-01T08:00:00Z"))])
        ctx.before = await websiteHash(a.tenant.id)
      })

      it("calendar: GCC seed with the National Day window, tentative Hijri dates, preferences and the business's own events", async () => {
        const up = await api.get(`${P("campco")}/calendar/upcoming?from=2026-12-01&to=2027-03-31`, H(ctx.tok_viewer))
        expect(up.status).toBe(200)
        const nd = up.data.items.find((i: any) => i.event_key === "bh_national_day")
        expect(nd).toMatchObject({ country: "BH", starts_on: "2026-12-16", ends_on: "2026-12-17", timezone: "Asia/Bahrain", status: "confirmed", starts_at: "2026-12-15T21:00:00.000Z", ends_at: "2026-12-17T21:00:00.000Z", suggested_packs: ["bh-national-day@1"] })
        const ram = up.data.items.find((i: any) => i.event_key === "ramadan" && i.country === "BH")
        expect(ram).toMatchObject({ starts_on: "2027-02-08", status: "tentative", confidence: "computed" })
        expect(up.data.countries[0]).toBe("BH")

        const qa = await api.get(`${P("campco")}/calendar/upcoming?from=2026-12-01&to=2026-12-31&country=QA`, H(ctx.tok_viewer))
        expect(qa.data.items.map((i: any) => i.event_key)).toContain("qa_national_day")
        expect(qa.data.items.map((i: any) => i.event_key)).not.toContain("bh_national_day")

        expect((await api.put(`${P("campco")}/calendar/preferences`, { hidden_event_keys: ["new_year"] }, H(ctx.tok_viewer))).status).toBe(403)
        const pref = await api.put(`${P("campco")}/calendar/preferences`, { hidden_event_keys: ["new_year"], idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))
        expect(pref.status).toBe(200)
        const hidden = await api.get(`${P("campco")}/calendar/upcoming?from=2026-12-01&to=2027-01-31`, H(ctx.tok_viewer))
        expect(hidden.data.items.map((i: any) => i.event_key)).not.toContain("new_year")

        const ev = await api.post(`${P("campco")}/calendar/events`, { name: { en: "Store birthday sale week", ar: "أسبوع عيد ميلاد المتجر" }, recurrence: { type: "once", starts_on: "2027-01-10", ends_on: "2027-01-12" }, idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))
        expect(ev.status).toBe(200)
        const mine = await api.get(`${P("campco")}/calendar/upcoming?from=2027-01-01&to=2027-01-31`, H(ctx.tok_viewer))
        expect(mine.data.items.find((i: any) => i.source === "merchant")).toMatchObject({ starts_on: "2027-01-10", ends_on: "2027-01-12", status: "confirmed" })
        const theirs = await api.get(`${P("otherco")}/calendar/upcoming?from=2027-01-01&to=2027-01-31`, H(ctx.tok_other))
        expect(theirs.data.items.some((i: any) => i.source === "merchant")).toBe(false)
        expect((await api.delete(`${P("otherco")}/calendar/events/${ev.data.id}`, H(ctx.tok_other))).status).toBe(404)
        expect((await api.delete(`${P("campco")}/calendar/events/${ev.data.id}`, H(ctx.tok_manager))).status).toBe(200)
      })

      it("pack → draft → preview → owner schedules → shown only inside its window with the job stopped → expires; website untouched", async () => {
        const occ = (await api.get(`${P("campco")}/calendar/upcoming?from=2026-12-01&to=2026-12-31`, H(ctx.tok_viewer))).data.items.find((i: any) => i.event_key === "bh_national_day")
        const fromPack = await draft(ctx.tok_manager, { pack_id: "bh-national-day", occurrence_id: occ.occurrence_id })
        expect(fromPack.status).toBe(200)
        expect(fromPack.data).toMatchObject({ state: "draft", revision: 1, pack: { id: "bh-national-day", version: 1 }, starts_at: "2026-12-15T21:00:00.000Z", ends_at: "2026-12-17T21:00:00.000Z", timezone: "Asia/Bahrain", on_accent: "#FFFFFF" })
        expect(fromPack.data.overlay.announcement.ar).toBeTruthy()
        expect(fromPack.data.occurrence_status).toBe("confirmed")
        const ramadan = (await api.get(`${P("campco")}/calendar/upcoming?from=2027-02-01&to=2027-02-28`, H(ctx.tok_viewer))).data.items.find((i: any) => i.event_key === "ramadan" && i.country === "BH")
        // Hijri windows are still in the future here; the view says the dates are tentative (N8).
        const ram = await draft(ctx.tok_manager, { title: "Ramadan", occurrence_id: ramadan.occurrence_id, overlay: { announcement: { en: "Ramadan Kareem", ar: "رمضان كريم" } } })
        expect(ram.data.occurrence_status).toBe("tentative")
        const prevSch = await api.post(`${P("campco")}/campaigns/${ram.data.id}/schedule`, { if_revision: 1, dry_run: true }, H(ctx.tok_owner))
        expect(prevSch.data.preview.occurrence_status).toBe("tentative")
        // A cancelled occurrence cannot start a campaign (N8).
        await (getContainer().resolve(COMMERCE_CALENDAR_MODULE) as any).updateCalendarOccurrences({ id: occ.occurrence_id, status: "cancelled" })
        const refused = await draft(ctx.tok_manager, { pack_id: "bh-national-day", occurrence_id: occ.occurrence_id })
        expect(refused.status).toBe(409)
        expect(refused.data.error.details.reason).toBe("occurrence_cancelled")

        // A short real window, so the storefront's read-time check is observed without the job. The real sedra-campaigns job runs every 5
        // minutes on the clock (*/5) in the test server too; a window that spans one of those marks lets it record "active". Start the
        // window clear of the next mark so the test observes the read-time check alone, as it intends.
        const toMark = 300_000 - (Date.now() % 300_000)
        if (toMark < 20_000) await sleep(toMark + 1000)
        const cp = (await draft(ctx.tok_manager, { pack_id: "new-year", starts_at: iso(4000), ends_at: iso(9000), timezone: "Asia/Bahrain" })).data
        const prev = await api.post(`${P("campco")}/campaigns/${cp.id}/preview-token`, {}, H(ctx.tok_manager))
        expect(prev.status).toBe(200)
        const token = prev.data.preview_url ? new URL(prev.data.preview_url).searchParams.get("campaign_preview") : (await campaignPreviewToken(getContainer(), ctx.t.id, cp.id)).preview_token
        const pv = await api.get(`/store/sedra/site?campaign_preview=${token}`, S(ctx.pk))
        expect(pv.headers["cache-control"]).toBe("no-store")
        expect(pv.data.site.campaign).toMatchObject({ id: cp.id, overlay: { accent: "#1B2A4A" }, on_accent: "#FFFFFF", limits: { banner_max_height_mobile_px: 140 } })
        // A bad or stale preview link never breaks the store (N2): the site is served, with no campaign.
        const bad = await api.get(`/store/sedra/site?campaign_preview=cp_wrong_token_value`, S(ctx.pk))
        expect(bad.status).toBe(200)
        expect(bad.data.site.campaign).toBeNull()
        expect(bad.data.site.config).toBeTruthy()
        expect((await site()).campaign).toBeNull()

        expect((await api.post(`${P("campco")}/campaigns/${cp.id}/schedule`, { if_revision: 1 }, H(ctx.tok_manager))).status).toBe(403)
        const stale = await api.post(`${P("campco")}/campaigns/${cp.id}/schedule`, { if_revision: 7 }, H(ctx.tok_owner))
        expect(stale.status).toBe(409)
        expect(stale.data.error.details.reason).toBe("snapshot_changed")
        const sch = await api.post(`${P("campco")}/campaigns/${cp.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))
        expect(sch.status).toBe(200)
        expect(sch.data).toMatchObject({ state: "scheduled", approved: { by: `user:${ctx.owner}` } })
        expect((await api.post(`${P("campco")}/campaigns/${cp.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))).data.replayed).toBe(true)

        expect((await site()).campaign).toBeNull()
        await sleep(4500)
        const live = (await site()).campaign
        expect(live).toMatchObject({ id: cp.id, overlay: { announcement: { en: "Happy New Year from all of us" } } })
        await sleep(5000)
        expect((await site()).campaign).toBeNull()
        expect(await websiteHash(ctx.t.id)).toEqual(ctx.before)

        // The job, when it runs late, records the end without ever having shown anything extra.
        const tick = await runCampaignTick(getContainer())
        expect(tick.expired).toBeGreaterThanOrEqual(1)
        const h = await api.get(`${P("campco")}/campaigns/${cp.id}/history`, H(ctx.tok_viewer))
        expect(h.data.events.map((e: any) => e.to)).toEqual(["draft", "scheduled", "expired"])
        expect(new Set(h.data.events.map((e: any) => e.revision)).size).toBe(1)
        expect(h.data.events[1]).toMatchObject({ reason: "approved", actor_type: "user", actor_id: ctx.owner, channel: "app" })
        expect(await websiteHash(ctx.t.id)).toEqual(ctx.before)
      })

      it("an edit after approval returns the campaign to draft; overlaps get 409; cancel hides the overlay immediately", async () => {
        const a = (await draft(ctx.tok_manager, { pack_id: "new-year", starts_at: iso(-60_000), ends_at: iso(3600_000) })).data
        expect((await api.post(`${P("campco")}/campaigns/${a.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))).status).toBe(200)
        expect((await site()).campaign?.id).toBe(a.id)

        const ed = await api.patch(`${P("campco")}/campaigns/${a.id}`, { if_revision: 1, overlay: { announcement: { en: "Changed", ar: "تغيّر" } }, idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))
        expect(ed.status).toBe(200)
        expect(ed.data).toMatchObject({ state: "draft", revision: 2, approved: null })
        expect((await site()).campaign).toBeNull()
        const old = await api.post(`${P("campco")}/campaigns/${a.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))
        expect(old.data.error.details.reason).toBe("snapshot_changed")
        expect((await api.patch(`${P("campco")}/campaigns/${a.id}`, { if_revision: 1, title: "x", idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))).data.error.details.reason).toBe("revision_conflict")
        expect((await api.post(`${P("campco")}/campaigns/${a.id}/schedule`, { if_revision: 2 }, H(ctx.tok_owner))).status).toBe(200)

        const b = (await draft(ctx.tok_manager, { pack_id: "bh-national-day", starts_at: iso(1800_000), ends_at: iso(7200_000) })).data
        const ov = await api.post(`${P("campco")}/campaigns/${b.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))
        expect(ov.status).toBe(409)
        expect(ov.data.error.details).toMatchObject({ reason: "campaign_overlap", campaign_id: a.id })

        await runCampaignTick(getContainer())
        expect((await api.get(`${P("campco")}/campaigns/${a.id}`, H(ctx.tok_viewer))).data.state).toBe("active")
        expect((await api.patch(`${P("campco")}/campaigns/${a.id}`, { if_revision: 2, title: "x", idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))).data.error.details.reason).toBe("invalid_state")
        const cancel = await api.post(`${P("campco")}/campaigns/${a.id}/cancel`, { reason: "Wrong products", idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))
        expect(cancel.status).toBe(200)
        expect(cancel.data.state).toBe("cancelled")
        expect((await site()).campaign).toBeNull()
        // With the first one cancelled, the second no longer overlaps.
        expect((await api.post(`${P("campco")}/campaigns/${b.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))).status).toBe(200)
        expect(await websiteHash(ctx.t.id)).toEqual(ctx.before)
      })

      it("failed activation: 3 attempts 5 minutes apart, then failed (hidden) with a critical notification; a person retries", async () => {
        const c = getContainer()
        const cp = (await draft(ctx.tok_manager, { pack_id: "new-year", starts_at: iso(-60_000), ends_at: iso(3600_000) })).data
        expect((await api.post(`${P("campco")}/campaigns/${cp.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))).status).toBe(200)
        const web: any = c.resolve(WEBSITE_MODULE)
        const s = await getSite(c, ctx.t.id)
        await web.updateWebsites({ id: s.id, published_version: 0 })
        const t0 = Date.now()
        expect((await site()).campaign?.id).toBe(cp.id)
        expect((await runCampaignTick(c, new Date(t0))).retrying).toBe(1)
        // Hidden while its activation checks fail (N3).
        expect((await site()).campaign).toBeNull()
        expect((await runCampaignTick(c, new Date(t0 + 60_000))).retrying).toBe(0)
        expect((await runCampaignTick(c, new Date(t0 + 5 * 60_000 + 1000))).retrying).toBe(1)
        expect((await runCampaignTick(c, new Date(t0 + 10 * 60_000 + 2000))).failed).toBe(1)
        const got = (await api.get(`${P("campco")}/campaigns/${cp.id}`, H(ctx.tok_viewer))).data
        expect(got).toMatchObject({ state: "failed", failure: { reason: "website_unpublished", attempts: 3 }, live: false })
        const notes = await (c.resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ user_id: ctx.owner, type: "campaign" }, { take: 10 })
        expect(notes[0]).toMatchObject({ severity: "critical", requires_action: true, tenant_id: ctx.t.id })
        expect(notes[0].data).toMatchObject({ campaign_id: cp.id, status: "failed", specialist: "marketing" })

        expect((await api.post(`${P("campco")}/campaigns/${cp.id}/retry`, { idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))).data.error.details.reason).toBe("website_unpublished")
        await web.updateWebsites({ id: s.id, published_version: ctx.before.version })
        const r = await api.post(`${P("campco")}/campaigns/${cp.id}/retry`, { idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))
        expect(r.status).toBe(200)
        expect(r.data).toMatchObject({ state: "scheduled", failure: null })
        const resolved = await (c.resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ user_id: ctx.owner, type: "campaign" }, { take: 10 })
        expect(resolved[0].requires_action).toBe(false)

        // A snapshot changed behind Core's back never runs.
        await (c.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any).raw(`update foulad_campaign set overlay = '{"announcement":{"en":"Tampered"}}'::jsonb where id = ?`, [cp.id])
        expect((await site()).campaign).toBeNull()
        expect((await runCampaignTick(c)).failed).toBe(1)
        expect((await api.get(`${P("campco")}/campaigns/${cp.id}`, H(ctx.tok_viewer))).data.failure.reason).toBe("snapshot_changed")
      })

      it("an assistant can draft but only requests the schedule; a manager's approval schedules exactly that revision", async () => {
        const c = getContainer()
        const s = generateSecret("fos_ai")
        const client = await (c.resolve(TENANT_MODULE) as any).createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ["storefront:read", "storefront:write"] } })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: ctx.t.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        const AI = { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
        const inv = (cap: string, input: any, extra: any = {}) => api.post(`/sedra/agent/invoke/${cap}`, { tenant: "campco", input, idempotency_key: crypto.randomUUID(), ...extra }, AI)

        const d = await inv("campaigns.create", { pack_id: "new-year", starts_at: iso(3600_000), ends_at: iso(7200_000) })
        expect(d.data).toMatchObject({ ok: true, status: "success", data: { state: "draft" } })
        const id = d.data.data.id
        const req = await inv("campaigns.schedule", { id, if_revision: 1 })
        expect(req.data.status).toBe("pending_approval")
        // The subscriber marks it asynchronously; a concurrent second mark is harmless (idempotent).
        await Promise.all([markPendingApproval(c, req.data.approval_id), markPendingApproval(c, req.data.approval_id)])
        expect((await api.get(`${P("campco")}/campaigns/${id}`, H(ctx.tok_viewer))).data.state).toBe("pending_approval")
        const hist = (await api.get(`${P("campco")}/campaigns/${id}/history`, H(ctx.tok_viewer))).data.events
        expect(hist.filter((e: any) => e.to === "pending_approval")).toHaveLength(1)
        const apr = (await (c.resolve(AGENT_GOVERNANCE_MODULE) as any).listApprovalRequests({ id: req.data.approval_id }, { take: 1 }))[0]
        expect(apr).toMatchObject({ capability: "campaigns.schedule", status: "pending" })

        const cancelReq = await inv("campaigns.cancel", { id, reason: "test" })
        expect(cancelReq.data.status).toBe("pending_approval")

        await keepApprovalLive(req.data.approval_id)
        const dec = await api.post(`/sedra/app/approvals/${req.data.approval_id}/decide`, { decision: "approve" }, H(ctx.tok_manager))
        expect(dec.data.status).toBe("executed")
        const got = (await api.get(`${P("campco")}/campaigns/${id}`, H(ctx.tok_viewer))).data
        expect(got).toMatchObject({ state: "scheduled", approved: { approval_id: req.data.approval_id, by: `user:${ctx.manager}` } })

        // A request that went stale before the decision is refused and schedules nothing.
        const d2 = (await inv("campaigns.create", { pack_id: "bh-national-day", starts_at: iso(9000_000), ends_at: iso(12000_000) })).data.data
        const req2 = await inv("campaigns.schedule", { id: d2.id, if_revision: 1 })
        // Let the asynchronous pending_approval mark land first (idempotent), so the edit below cannot race it on the
        // campaign's compare-and-swap; then the edit must apply, moving the campaign past the approved revision.
        await markPendingApproval(c, req2.data.approval_id)
        const ed2 = await inv("campaigns.update", { id: d2.id, if_revision: 1, title: "Edited by the assistant" })
        expect(ed2.data.data).toMatchObject({ revision: 2, state: "draft" })
        await keepApprovalLive(req2.data.approval_id)
        const dec2 = await api.post(`/sedra/app/approvals/${req2.data.approval_id}/decide`, { decision: "approve" }, H(ctx.tok_owner))
        expect(dec2.data.status).toBe("failed")
        expect(dec2.data.result.error.details.reason).toBe("snapshot_changed")
        expect((await api.get(`${P("campco")}/campaigns/${d2.id}`, H(ctx.tok_viewer))).data.state).toBe("draft")
      })

      it("another business's campaigns are invisible; unknown businesses look the same as forbidden ones", async () => {
        const cp = (await draft(ctx.tok_manager, { pack_id: "new-year", starts_at: iso(3600_000), ends_at: iso(7200_000) })).data
        const other = await api.get(`${P("otherco")}/campaigns/${cp.id}`, H(ctx.tok_other))
        expect(other.status).toBe(404)
        expect((await api.post(`${P("otherco")}/campaigns/${cp.id}/cancel`, { reason: "x" }, H(ctx.tok_other))).status).toBe(404)
        expect((await api.post(`${P("otherco")}/campaigns/${cp.id}/schedule`, { if_revision: 1 }, H(ctx.tok_other))).status).toBe(404)
        const forbidden = await api.get(`${P("campco")}/campaigns`, H(ctx.tok_other))
        const unknown = await api.get(`${P("nope-co")}/campaigns`, H(ctx.tok_other))
        expect(forbidden.status).toBe(403)
        expect(unknown.status).toBe(403)
        expect(forbidden.data.error.code).toBe(unknown.data.error.code)
        expect((await api.get(`${P("otherco")}/campaigns`, H(ctx.tok_other))).data.campaigns).toEqual([])
      })

      it("with SEDRA_DISABLE_CAMPAIGNS set nothing is offered and the storefront response has no campaign field", async () => {
        const cp = (await draft(ctx.tok_manager, { pack_id: "new-year", starts_at: iso(-60_000), ends_at: iso(3600_000) })).data
        await api.post(`${P("campco")}/campaigns/${cp.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))
        process.env.SEDRA_DISABLE_CAMPAIGNS = "1"
        try {
          const r = await api.get(`${P("campco")}/campaigns`, H(ctx.tok_viewer))
          expect(r.status).toBe(403)
          expect(r.data.error.details.reason).toBe("feature_disabled")
          expect((await api.post(`${P("campco")}/campaigns/${cp.id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))).data.error.details.reason).toBe("feature_disabled")
          expect(await site()).not.toHaveProperty("campaign")
          expect(await runCampaigns(getContainer(), process.env)).toEqual({ skipped: "campaigns_disabled" })
          expect((await (getContainer().resolve(COMMERCE_CALENDAR_MODULE) as any).listCalendarEvents({ tenant_id: null }, { take: 1 })).length).toBe(1)
        } finally {
          delete process.env.SEDRA_DISABLE_CAMPAIGNS
        }
      })
    })
  },
})
