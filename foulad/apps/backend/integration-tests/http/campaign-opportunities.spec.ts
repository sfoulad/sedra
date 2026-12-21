import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { generateSecret } from "../../src/lib/foulad/keys"
import { invoke } from "../../src/lib/foulad/pipeline"
import { getSite, publish } from "../../src/lib/foulad/website"
import { syncCalendar } from "../../src/lib/foulad/calendar"
import { runOpportunityTick, sendDayBeforeReminders } from "../../src/lib/foulad/campaign-opportunities"
import { runCampaignOpportunities } from "../../src/jobs/campaign-opportunities"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { CAMPAIGN_MODULE } from "../../src/modules/campaign"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"

jest.setTimeout(300 * 1000)
delete process.env.SEDRA_DISABLE_CAMPAIGNS // on by default (owner directive 2026-12-05)

/** 1 Dec 2026, 11:00 in Bahrain: Bahrain National Day (16-17 Dec) is 15 days away, inside its 21 lead days. */
const NOW = new Date("2026-12-01T08:00:00Z")

/**
 * D6 campaign opportunities on real Postgres, with the Living Office and Business Workspace kill switches set (SEDRA_DISABLE_LIVING_OFFICE, SEDRA_DISABLE_BUSINESS_WORKSPACE): a qa-shop-like
 * business gets exactly one opportunity and one notification per recipient for Bahrain National Day; re-runs and
 * parallel workers create and remind exactly once; out-of-stock and draft products are never proposed; every line
 * cites evidence; convert makes a DRAFT campaign; roles, assistants and cross-business access; the campaigns kill switch.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Campaign opportunities (D6)", () => {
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
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const P = (t: string) => `/sedra/app/businesses/${t}`
      const SHOP = "qa-oppshop"
      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      const owner = (tenantId: string) => ({ type: "user" as const, id: ctx.owner, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "owner" as const } })
      async function product(tenantId: string, title: string, sku: string, stock: number, status: "published" | "draft" = "published") {
        const r: any = await invoke(getContainer(), owner(tenantId), { capability: "catalog.products.create", tenant: tenantId, input: { title, status, variants: [{ sku, price: 2, initial_stock: stock }] }, idempotency_key: `it-opp-${sku}` }, { channel: "app" })
        expect(r.ok).toBe(true)
        const { data: [p] }: any = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["id", "variants.id", "variants.inventory_items.inventory_item_id"], filters: { id: r.data.id } })
        return { id: p.id as string, variant: p.variants[0].id as string, item: p.variants[0].inventory_items[0]?.inventory_item_id as string }
      }
      const notes = async (q: Record<string, any>) => (getContainer().resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ type: "campaign_opportunity", ...q }, { take: 100 })
      const opps = async (tenantId: string) => (getContainer().resolve(CAMPAIGN_MODULE) as any).listCampaignOpportunities({ tenant_id: tenantId }, { take: 50 })

      beforeEach(async () => {
        delete process.env.SEDRA_DISABLE_CAMPAIGNS
        process.env.SEDRA_DISABLE_LIVING_OFFICE = "1"
        process.env.SEDRA_DISABLE_BUSINESS_WORKSPACE = "1"
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const a = await provisionTenant(c, { handle: SHOP, name: "QA Opp Shop" })
        const b = await provisionTenant(c, { handle: "oppother", name: "Opp Other" })
        Object.assign(ctx, { t: a.tenant, t2: b.tenant })
        ctx.owner = await user("owner@oppshop.test")
        ctx.manager = await user("manager@oppshop.test")
        ctx.viewer = await user("viewer@oppshop.test")
        ctx.other = await user("owner@oppother.test")
        await tenants.createTenantMembers([
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.owner, role: "owner" },
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.manager, role: "manager" },
          { tenant_id: a.tenant.id, actor_type: "user", actor_id: ctx.viewer, role: "viewer" },
          { tenant_id: b.tenant.id, actor_type: "user", actor_id: ctx.other, role: "owner" },
        ])
        for (const k of ["owner", "manager", "viewer", "other"]) ctx[`tok_${k}`] = (await issueSession(c, ctx[k], "email")).access_token
        await getSite(c, a.tenant.id)
        await publish(c, a.tenant.id, "test", "first", false)
        ctx.gahwa = await product(a.tenant.id, "Gahwa", "OPP-GAHWA", 10)
        ctx.lamp = await product(a.tenant.id, "Sold-out lamp", "OPP-LAMP", 0)
        ctx.gift = await product(a.tenant.id, "Gift wrap", "OPP-GIFT", 0)
        ctx.hidden = await product(a.tenant.id, "Draft item", "OPP-DRAFT", 5, "draft")
        // Gift wrap does not track stock: proposed, and labelled as untracked.
        await c.resolve(Modules.PRODUCT).updateProductVariants(ctx.gift.variant, { manage_inventory: false })
        await syncCalendar(c, NOW)
      })

      it("Living Office and Business Workspace switched off: one opportunity and one notification; re-runs and parallel workers add nothing", async () => {
        const c = getContainer()
        expect(process.env.SEDRA_DISABLE_LIVING_OFFICE).toBe("1")
        expect(process.env.SEDRA_DISABLE_BUSINESS_WORKSPACE).toBe("1")
        const runs = await Promise.all([runOpportunityTick(c, NOW), runOpportunityTick(c, NOW), runOpportunityTick(c, NOW)])
        expect(runs.reduce((s, r) => s + r.errors, 0)).toBe(0)
        await runOpportunityTick(c, NOW)
        await runOpportunityTick(c, new Date(+NOW + 86400_000))

        const mine = await opps(ctx.t.id)
        expect(mine).toHaveLength(1)
        expect(mine[0]).toMatchObject({ event_key: "bh_national_day", country: "BH", status: "open", specialist: "marketing", timezone: "Asia/Bahrain" })
        expect(mine[0].notified_open_at).toBeTruthy()
        // Recipients are the business's managers and owners: one notification each, never a duplicate.
        const n = await notes({ tenant_id: ctx.t.id })
        expect(n.map((x: any) => x.user_id).sort()).toEqual([ctx.owner, ctx.manager].sort())
        expect(n[0]).toMatchObject({ specialist: "marketing", requires_action: true, action_ref: `campaign_opportunity:${mine[0].id}` })
        expect(n[0].data).toMatchObject({ type: "campaign_opportunity", opportunity_id: mine[0].id, status: "open", target: { kind: "campaign_opportunity", id: mine[0].id }, sender: { key: "marketing" } })

        const list = await api.get(`${P(SHOP)}/campaigns/opportunities`, H(ctx.tok_viewer))
        expect(list.status).toBe(200)
        expect(list.data.opportunities).toHaveLength(1)
        const o = list.data.opportunities[0]
        // Never an out-of-stock or draft product; untracked stock is reported as such.
        expect(o.products.map((p: any) => [p.product_id, p.availability]).sort()).toEqual([[ctx.gahwa.id, "in_stock"], [ctx.gift.id, "untracked"]].sort())
        expect(o.products.some((p: any) => p.product_id === ctx.lamp.id || p.product_id === ctx.hidden.id)).toBe(false)
        expect(o.overlay.featured.product_ids).not.toContain(ctx.lamp.id)
        // Every line cites evidence that exists; no offer without a maximum discount; the qa business's sales are sandbox.
        const ids = new Set(o.evidence.map((e: any) => e.id))
        for (const l of o.lines) { expect(l.evidence.length).toBeGreaterThan(0); for (const e of l.evidence) expect(ids.has(e)).toBe(true) }
        for (const p of o.products) for (const e of p.evidence) expect(ids.has(e)).toBe(true)
        expect(o.offer).toBeNull()
        expect(o.evidence.find((e: any) => e.id === "sales_90d").data).toMatchObject({ environment: "sandbox", orders_considered: 0 })
        expect(o.evidence.find((e: any) => e.id === "website").data.published).toBe(true)
        expect(o).toMatchObject({ pack: { id: "bh-national-day", version: 1 }, starts_at: "2026-12-15T21:00:00.000Z", ends_at: "2026-12-17T21:00:00.000Z", priority: "medium" })
        expect(o.overlay.announcement.ar).toBeTruthy()
        expect((await api.get(`${P(SHOP)}/campaigns/opportunities/${o.id}`, H(ctx.tok_viewer))).data.id).toBe(o.id)
      })

      it("an offer is proposed only up to the merchant's maximum discount", async () => {
        const c = getContainer()
        const set = await api.put(`${P(SHOP)}/calendar/preferences`, { max_discount_pct: 10, idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))
        expect(set.status).toBe(200)
        await runOpportunityTick(c, NOW)
        const [o] = (await api.get(`${P(SHOP)}/campaigns/opportunities`, H(ctx.tok_viewer))).data.opportunities
        expect(o.offer).toMatchObject({ type: "percentage", up_to_pct: 10, margin: "unknown", created: false })
        expect(o.lines.find((l: any) => l.key === "finance").evidence).toEqual(["preferences", "promotions"])
        // No discount was created.
        expect((await c.resolve(Modules.PROMOTION).listPromotions({}, { take: 10 })).length).toBe(0)
      })

      it("day-before reminder at 10:00 business time, exactly once across parallel workers; none once dismissed", async () => {
        const c = getContainer()
        await runOpportunityTick(c, NOW)
        expect(await sendDayBeforeReminders(c, new Date("2026-12-15T06:59:00Z"))).toBe(0) // 09:59 in Bahrain
        const at = new Date("2026-12-15T07:00:00Z")
        const sent = await Promise.all([sendDayBeforeReminders(c, at), sendDayBeforeReminders(c, at), sendDayBeforeReminders(c, at), runOpportunityTick(c, at, { build: false })])
        // One reminder per opportunity (this business's and the other business's), whichever worker claimed it.
        expect(sent[0] + sent[1] + sent[2] + sent[3].reminders).toBe(2)
        expect(await sendDayBeforeReminders(c, new Date("2026-12-15T12:00:00Z"))).toBe(0)
        const rem = await notes({ tenant_id: ctx.t.id, user_id: ctx.owner })
        expect(rem.map((x: any) => x.data.status).sort()).toEqual(["open", "reminder"])
        expect(rem.find((x: any) => x.data.status === "reminder").severity).toBe("warning")

        // Dismissing clears the pending action on both notifications.
        const [o] = await opps(ctx.t.id)
        expect((await api.post(`${P(SHOP)}/campaigns/opportunities/${o.id}/dismiss`, { reason: "not this year" }, H(ctx.tok_viewer))).status).toBe(403)
        const d = await api.post(`${P(SHOP)}/campaigns/opportunities/${o.id}/dismiss`, { reason: "not this year", idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))
        expect(d.status).toBe(200)
        expect(d.data).toMatchObject({ status: "dismissed", dismiss_reason: "not this year", decided_by: `user:${ctx.manager}` })
        expect((await notes({ tenant_id: ctx.t.id, user_id: ctx.owner })).every((x: any) => x.requires_action === false)).toBe(true)
        expect((await api.post(`${P(SHOP)}/campaigns/opportunities/${o.id}/convert`, { idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager))).data.error.details.reason).toBe("invalid_state")
        expect((await api.get(`${P(SHOP)}/campaigns/opportunities`, H(ctx.tok_viewer))).data.opportunities).toHaveLength(0)
      })

      it("convert makes one DRAFT campaign, leaves out what sold out since, and the reminder then asks to schedule it", async () => {
        const c = getContainer()
        await runOpportunityTick(c, NOW)
        const [o] = await opps(ctx.t.id)
        // Gahwa sells out after the proposal was made.
        const [lvl] = await c.resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: ctx.gahwa.item })
        await c.resolve(Modules.INVENTORY).updateInventoryLevels([{ inventory_item_id: ctx.gahwa.item, location_id: lvl.location_id, stocked_quantity: 0 }])
        expect((await api.post(`${P(SHOP)}/campaigns/opportunities/${o.id}/convert`, {}, H(ctx.tok_viewer))).status).toBe(403)
        const dry = await api.post(`${P(SHOP)}/campaigns/opportunities/${o.id}/convert`, { dry_run: true }, H(ctx.tok_manager))
        expect(dry.data.status).toBe("dry_run")
        expect((await opps(ctx.t.id))[0].status).toBe("open")

        const [a, b] = await Promise.all([
          api.post(`${P(SHOP)}/campaigns/opportunities/${o.id}/convert`, { idempotency_key: crypto.randomUUID() }, H(ctx.tok_manager)),
          api.post(`${P(SHOP)}/campaigns/opportunities/${o.id}/convert`, { idempotency_key: crypto.randomUUID() }, H(ctx.tok_owner)),
        ])
        expect([a.status, b.status]).toEqual([200, 200])
        expect(a.data.campaign_id).toBe(b.data.campaign_id)
        const conv = a.data.replayed ? b.data : a.data
        expect(conv.dropped_out_of_stock).toEqual([ctx.gahwa.id])
        expect(conv.campaign).toMatchObject({ state: "draft", pack: { id: "bh-national-day", version: 1 }, occurrence_id: o.occurrence_id, starts_at: "2026-12-15T21:00:00.000Z" })
        expect(conv.campaign.overlay.featured.product_ids).toEqual([ctx.gift.id])
        expect((await (c.resolve(CAMPAIGN_MODULE) as any).listCampaigns({ tenant_id: ctx.t.id }, { take: 10 }))).toHaveLength(1)
        expect((await notes({ tenant_id: ctx.t.id, user_id: ctx.owner }))[0].requires_action).toBe(false)

        // D-1: the campaign is still a draft, so the reminder asks to schedule it; scheduling clears it.
        const at = new Date("2026-12-15T07:05:00Z")
        expect((await Promise.all([sendDayBeforeReminders(c, at), sendDayBeforeReminders(c, at)])).reduce((s, x) => s + x, 0)).toBe(2) // both businesses
        expect((await notes({ tenant_id: ctx.t.id, user_id: ctx.manager })).filter((x: any) => x.data.status === "reminder")).toHaveLength(1)
        const rem = (await notes({ tenant_id: ctx.t.id, user_id: ctx.owner })).find((x: any) => x.data.status === "reminder")
        expect(rem).toMatchObject({ requires_action: true, action_ref: `campaign_schedule:${conv.campaign_id}` })
        const sch = await api.post(`${P(SHOP)}/campaigns/${conv.campaign_id}/schedule`, { if_revision: 1 }, H(ctx.tok_owner))
        expect(sch.status).toBe(200)
        expect((await notes({ tenant_id: ctx.t.id, user_id: ctx.owner })).every((x: any) => x.requires_action === false)).toBe(true)
      })

      it("assistants read and convert to a draft only; another business is refused", async () => {
        const c = getContainer()
        await runOpportunityTick(c, NOW)
        const [o] = await opps(ctx.t.id)
        const [theirs] = await opps(ctx.t2.id)
        expect(theirs).toBeTruthy()

        // Cross-business: their owner cannot see or act on this business's opportunity, by either path.
        expect((await api.get(`${P(SHOP)}/campaigns/opportunities`, H(ctx.tok_other))).status).toBe(403)
        expect((await api.get(`${P("oppother")}/campaigns/opportunities/${o.id}`, H(ctx.tok_other))).status).toBe(404)
        expect((await api.post(`${P("oppother")}/campaigns/opportunities/${o.id}/convert`, { idempotency_key: crypto.randomUUID() }, H(ctx.tok_other))).status).toBe(404)
        expect((await api.post(`${P("oppother")}/campaigns/opportunities/${o.id}/dismiss`, { idempotency_key: crypto.randomUUID() }, H(ctx.tok_other))).status).toBe(404)
        expect((await api.get(`${P(SHOP)}/campaigns/opportunities/${theirs.id}`, H(ctx.tok_viewer))).status).toBe(404)
        expect((await opps(ctx.t.id))[0].status).toBe("open")

        const s = generateSecret("fos_ai")
        const client = await (c.resolve(TENANT_MODULE) as any).createApiClients({ name: "AI", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ["storefront:read", "storefront:write"] } })
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: ctx.t.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        const AI = { headers: { authorization: `Bearer ${s.token}` }, validateStatus: () => true }
        const inv = (cap: string, input: any) => api.post(`/sedra/agent/invoke/${cap}`, { tenant: SHOP, input, idempotency_key: crypto.randomUUID() }, AI)
        expect((await inv("campaigns.opportunities.list", {})).data).toMatchObject({ ok: true, data: { opportunities: [{ id: o.id }] } })
        const dis = await inv("campaigns.opportunities.dismiss", { id: o.id })
        expect(dis.data.ok).toBe(false)
        expect(dis.data.error.code).toBe("forbidden")
        const conv = await inv("campaigns.opportunities.convert", { id: o.id })
        expect(conv.data).toMatchObject({ ok: true, status: "success", data: { campaign: { state: "draft" } } })
        expect((await opps(ctx.t.id))[0]).toMatchObject({ status: "converted", decided_by: `ai_assistant:${client.id}` })
      })

      it("with SEDRA_DISABLE_CAMPAIGNS set nothing is built, sent or offered", async () => {
        const c = getContainer()
        process.env.SEDRA_DISABLE_CAMPAIGNS = "1"
        try {
          expect(await runCampaignOpportunities(c, process.env, NOW)).toEqual({ skipped: "campaigns_disabled" })
          expect(await opps(ctx.t.id)).toHaveLength(0)
          expect(await notes({ tenant_id: ctx.t.id })).toHaveLength(0)
          const r = await api.get(`${P(SHOP)}/campaigns/opportunities`, H(ctx.tok_owner))
          expect(r.status).toBe(403)
          expect(r.data.error.details.reason).toBe("feature_disabled")
        } finally {
          delete process.env.SEDRA_DISABLE_CAMPAIGNS
        }
        expect((await runCampaignOpportunities(c, process.env, NOW) as any).created).toBe(1 + 1)
      })
    })
  },
})
