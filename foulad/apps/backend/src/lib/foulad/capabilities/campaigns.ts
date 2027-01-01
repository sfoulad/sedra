import { z } from "zod"
import { defineCapability, type CapabilityContext } from "../registry"
import { MerchantEventInput, PreferencesInput, createMerchantEvent, deleteMerchantEvent, preferencesOf, setPreferences, upcoming } from "../calendar"
import {
  CancelInput, CreateInput, RetryInput, ScheduleInput, UpdateInput, STATES, PACKS, campaignOf, campaignPreviewToken, cancelCampaign, checkOverlay,
  campaignViewOf, createCampaign, historyOf, occurrenceStatuses, listCampaigns, packSummary, retryCampaign, scheduleCampaign, snapshotHash, updateCampaign, type CampaignActor,
} from "../campaigns"
import { websiteUrl } from "../website-address"
import { ConvertInput, DismissInput, ListInput as OppListInput, convertOpportunity, dismissOpportunity, listOpportunities, opportunityViewOf } from "../campaign-opportunities"

/**
 * Commerce Calendar and campaigns (D5), behind SEDRA_CAMPAIGNS. Calendar and campaign reads are for every member;
 * drafts are written by managers (and by assistants, as drafts only); scheduling is the approval of one frozen
 * snapshot (sensitive, like website.publish: an assistant's call only creates an approval request); cancel and retry
 * are a person's decisions (an assistant's call only proposes them).
 */
const actorOf = (ctx: CapabilityContext): CampaignActor => ({ type: ctx.actor.type === "api_client" ? "ai_assistant" : ctx.actor.type, id: ctx.actor.id, channel: ctx.channel })
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const common = { scope: "storefront:read" as const, tenantScoped: true, feature: "campaigns" as const }
const writes = { scope: "storefront:write" as const, tenantScoped: true, feature: "campaigns" as const }
/** For API clients (assistants, integrations) the call only creates an approval request; people act directly. */
const peopleDecide = { reason: "Cancelling or retrying a campaign is a person's decision", when: () => true }

defineCapability({
  name: "calendar.upcoming", returnsUntrustedContent: true, title: "Upcoming commerce events",
  description: "Upcoming national, religious and commercial events (GCC-first) and the business's own events for a period (default: the next 120 days), in the business's preferred countries or one country. Each item has its dates, local timezone, campaign window (starts_at, ends_at), status (confirmed, tentative or cancelled; Hijri dates are tentative until confirmed), tier, days_until and suggested campaign packs. For the business's own events, event_id is the id that calendar.events.create returns and calendar.events.delete accepts (null for Sedra's events and the business anniversary).",
  action: "read", minRole: "viewer", ...common,
  input: z.object({ from: day.optional(), to: day.optional(), country: z.enum(["BH", "SA", "AE", "KW", "QA", "OM"]).optional() }).strict(),
  handler: async (ctx, i) => upcoming(ctx.container, ctx.tenantId!, i),
})

defineCapability({
  name: "calendar.preferences.get", returnsUntrustedContent: true, title: "Calendar preferences",
  description: "The business's calendar preferences: countries (default: its own country, then the rest of the GCC), hidden events, lead days and the maximum discount a proposal may suggest (none by default).",
  action: "read", minRole: "viewer", ...common, input: z.object({}).strict(),
  handler: async (ctx) => preferencesOf(ctx.container, ctx.tenantId!),
})

defineCapability({
  name: "calendar.preferences.set", title: "Change calendar preferences",
  description: "Sets the business's calendar countries, hidden event keys, lead days and maximum discount percentage (0 or null: no offer is ever proposed). For an assistant, changing the maximum discount only creates an approval request for a person. Supports dry_run.",
  action: "write", minRole: "manager", ...writes, input: PreferencesInput,
  apiClientApproval: { reason: "The maximum discount limits every future offer proposal; a person sets it", when: (_ctx, i) => i.max_discount_pct !== undefined },
  preview: async (ctx, i) => ({ current: await preferencesOf(ctx.container, ctx.tenantId!), changes: i }),
  handler: async (ctx, i) => setPreferences(ctx.container, ctx.tenantId!, i, `${ctx.actor.type}:${ctx.actor.id}`),
})

defineCapability({
  name: "calendar.events.create", title: "Add a business event",
  description: "Adds the business's own event to its calendar (a yearly date or a one-off period of up to 31 days), for example a store anniversary sale. Visible only to this business. Supports dry_run.",
  action: "write", minRole: "manager", ...writes, returnsUntrustedContent: true, input: MerchantEventInput,
  preview: async (_ctx, i) => ({ would_create: i }),
  handler: async (ctx, i) => createMerchantEvent(ctx.container, ctx.tenantId!, i),
})

defineCapability({
  name: "calendar.events.delete", title: "Remove a business event",
  description: "Removes one of the business's own calendar events (Sedra's events can be hidden with calendar.preferences.set instead). Supports dry_run.",
  action: "write", minRole: "manager", ...writes, input: z.object({ id: z.string().max(60) }).strict(),
  handler: async (ctx, i) => deleteMerchantEvent(ctx.container, ctx.tenantId!, i.id),
})

defineCapability({
  name: "campaigns.packs.list", title: "Campaign packs",
  description: "Ready-made campaign packs (for example Bahrain National Day and New Year): bilingual announcement, compact banner, accent colours already checked for readable contrast, and the featured-products rule (merchant_pick, newest_in_stock or category). Packs contain no prices or claims.",
  action: "read", minRole: "viewer", ...common, input: z.object({}).strict(),
  handler: async () => ({ packs: PACKS.map(packSummary) }),
})

defineCapability({
  name: "campaigns.list", title: "List campaigns",
  description: "The business's storefront campaigns, newest first, with state (draft, pending_approval, scheduled, active, expired, cancelled, failed), window and whether the overlay is live now.",
  action: "read", minRole: "viewer", ...common, returnsUntrustedContent: true,
  input: z.object({ state: z.array(z.enum(STATES)).max(7).optional(), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  handler: async (ctx, i) => ({ campaigns: await listCampaigns(ctx.container, ctx.tenantId!, i) }),
})

defineCapability({
  name: "campaigns.get", title: "Get a campaign",
  description: "One campaign with its overlay (announcement, accent, banner, featured products), window, revision (send it back as if_revision), approval and failure details.",
  action: "read", minRole: "viewer", ...common, returnsUntrustedContent: true,
  input: z.object({ id: z.string().max(60) }).strict(),
  handler: async (ctx, i) => campaignViewOf(ctx.container, await campaignOf(ctx.container, ctx.tenantId!, i.id)),
})

defineCapability({
  name: "campaigns.history", returnsUntrustedContent: true, title: "Campaign history",
  description: "The campaign's audit trail: every state change with who made it, through which channel, why and when.",
  action: "read", minRole: "viewer", ...common,
  input: z.object({ id: z.string().max(60) }).strict(),
  handler: async (ctx, i) => ({ events: await historyOf(ctx.container, ctx.tenantId!, i.id) }),
})

defineCapability({
  name: "campaigns.create", title: "Create a draft campaign",
  description: "Creates a DRAFT storefront campaign, usually from a pack (pack_id) and a calendar occurrence (occurrence_id gives the window), or with an explicit starts_at/ends_at. The overlay is light and mobile-first: an announcement (≤ 90 characters), an optional accent colour, a compact banner below the hero and up to 8 featured products. It never changes the website. Nothing runs until a person schedules it. Supports dry_run.",
  action: "write", minRole: "manager", ...writes, returnsUntrustedContent: true, input: CreateInput,
  preview: async (ctx, i) => {
    try { if (i.overlay) await checkOverlay(ctx.container, ctx.tenantId!, i.overlay); return { valid: true, would_create: i } } catch (e: any) { return { valid: false, error: e?.toJSON?.() ?? String(e) } }
  },
  handler: async (ctx, i) => campaignViewOf(ctx.container, await createCampaign(ctx.container, ctx.tenantId!, i, actorOf(ctx))),
})

defineCapability({
  name: "campaigns.update", title: "Edit a campaign",
  description: "Edits a campaign's title, overlay or window. Pass if_revision (from campaigns.get); a stale revision is refused with 409 revision_conflict. Any edit returns the campaign to draft, so an earlier approval no longer applies; a running campaign cannot be edited (cancel it instead). Supports dry_run.",
  action: "write", minRole: "manager", ...writes, returnsUntrustedContent: true, input: UpdateInput,
  preview: async (ctx, i) => { const cp = await campaignOf(ctx.container, ctx.tenantId!, i.id); return { state: cp.state, returns_to_draft: cp.state !== "draft", revision_matches: cp.revision === i.if_revision } },
  handler: async (ctx, i) => campaignViewOf(ctx.container, await updateCampaign(ctx.container, ctx.tenantId!, i, actorOf(ctx))),
})

defineCapability({
  name: "campaigns.preview_link", title: "Preview a campaign",
  description: "Creates a private 24-hour link that shows the published website with this campaign's overlay, whatever its dates, so the owner can check it on mobile and desktop in English and Arabic before scheduling.",
  action: "write", minRole: "manager", ...writes,
  input: z.object({ id: z.string().max(60) }).strict(),
  handler: async (ctx, i) => {
    const t = await campaignPreviewToken(ctx.container, ctx.tenantId!, i.id)
    const base = (await websiteUrl(ctx.container, ctx.tenantId!)) ?? null
    return { preview_url: base ? `${base.replace(/\/$/, "")}/?campaign_preview=${t.preview_token}` : null, expires_at: t.expires_at }
  },
})

defineCapability({
  name: "campaigns.schedule", title: "Approve and schedule a campaign",
  description: "Approves exactly the campaign revision given (if_revision) and schedules it: Core then shows the overlay from starts_at to ends_at and ends it on time, without the app. Refused with 409 snapshot_changed if the campaign changed, and 409 campaign_overlap if another campaign runs in the same period. AI assistants only create an approval request; a person approves it in the Sedra app.",
  action: "sensitive", minRole: "manager", ...writes, input: ScheduleInput,
  preview: async (ctx, i) => {
    const cp = await campaignOf(ctx.container, ctx.tenantId!, i.id)
    const occurrence_status = (await occurrenceStatuses(ctx.container, [cp])).get(cp.occurrence_id) ?? null
    return { id: cp.id, title: cp.title, revision: cp.revision, revision_matches: cp.revision === i.if_revision, occurrence_id: cp.occurrence_id, occurrence_status, starts_at: cp.starts_at, ends_at: cp.ends_at, timezone: cp.timezone, overlay: cp.overlay, snapshot_hash: (() => { try { return snapshotHash(cp) } catch { return null } })() }
  },
  handler: async (ctx, i) => campaignViewOf(ctx.container, await scheduleCampaign(ctx.container, ctx.tenantId!, i, actorOf(ctx), { approvalId: ctx.approvedExecution?.approvalId ?? null })),
})

defineCapability({
  name: "campaigns.cancel", title: "Cancel a campaign",
  description: "Emergency stop: cancels a campaign immediately (the storefront stops showing it within 60 seconds). The website itself was never changed, so there is nothing to restore. An assistant's call only creates an approval request for a person. Supports dry_run.",
  inputAliases: { cancellation_reason: "reason" },
  action: "write", minRole: "manager", ...writes, input: CancelInput, apiClientApproval: peopleDecide,
  preview: async (ctx, i) => { const cp = await campaignOf(ctx.container, ctx.tenantId!, i.id); return { id: cp.id, title: cp.title, state: cp.state, would_become: "cancelled", reason: i.reason } },
  handler: async (ctx, i) => campaignViewOf(ctx.container, await cancelCampaign(ctx.container, ctx.tenantId!, i, actorOf(ctx))),
})

defineCapability({
  name: "campaigns.retry", title: "Retry a failed campaign",
  description: "Schedules a failed campaign again after checking everything once more (same approved content and window). An assistant's call only creates an approval request for a person. Supports dry_run.",
  action: "write", minRole: "manager", ...writes, input: RetryInput, apiClientApproval: peopleDecide,
  preview: async (ctx, i) => { const cp = await campaignOf(ctx.container, ctx.tenantId!, i.id); return { id: cp.id, state: cp.state, failure: cp.failure } },
  handler: async (ctx, i) => campaignViewOf(ctx.container, await retryCampaign(ctx.container, ctx.tenantId!, i, actorOf(ctx))),
})

/* ------------------------------------------------------------------ campaign opportunities (D6) */

defineCapability({
  name: "campaigns.opportunities.list", title: "Campaign opportunities",
  description: "The marketing specialist's proposals for upcoming events (default: open ones), built deterministically from the business's own stock, sales of the last 90 days and last year's event, preferences and website status. Each has a priority, the window, up to 8 available products (never out of stock; untracked stock is labelled), an offer only up to the business's maximum discount, bilingual copy from a pack, and lines that each cite evidence ids. Nothing is published, discounted or sent to customers.",
  action: "read", minRole: "viewer", ...common, returnsUntrustedContent: true, input: OppListInput,
  handler: async (ctx, i) => ({ opportunities: await listOpportunities(ctx.container, ctx.tenantId!, i) }),
})

defineCapability({
  name: "campaigns.opportunities.get", title: "Get a campaign opportunity",
  description: "One campaign opportunity with its proposal lines, products, offer, pack, theme suggestion, draft overlay and the evidence each line cites.",
  action: "read", minRole: "viewer", ...common, returnsUntrustedContent: true,
  input: z.object({ id: z.string().max(60) }).strict(),
  handler: async (ctx, i) => opportunityViewOf(ctx.container, ctx.tenantId!, i.id),
})

defineCapability({
  name: "campaigns.opportunities.convert", title: "Turn an opportunity into a draft campaign",
  description: "Creates a DRAFT campaign from an open opportunity (its pack, window, copy and the products still available; a product that sold out since is left out). Nothing is scheduled or published: a person schedules the campaign. Repeating it returns the same campaign. Supports dry_run.",
  action: "write", minRole: "manager", ...writes, returnsUntrustedContent: true, input: ConvertInput,
  preview: async (ctx, i) => { const o = await opportunityViewOf(ctx.container, ctx.tenantId!, i.id); return { id: o.id, status: o.status, would_create: o.status === "open" ? { state: "draft", pack: o.pack, starts_at: o.starts_at, ends_at: o.ends_at, product_ids: o.products.map((p: any) => p.product_id) } : null } },
  handler: async (ctx, i) => {
    const r = await convertOpportunity(ctx.container, ctx.tenantId!, i, actorOf(ctx))
    return { ...r, campaign: await campaignViewOf(ctx.container, await campaignOf(ctx.container, ctx.tenantId!, r.campaign_id)) }
  },
})

defineCapability({
  name: "campaigns.opportunities.dismiss", title: "Dismiss a campaign opportunity",
  description: "The merchant does not want this proposal; it stays in the history as dismissed. Supports dry_run.",
  action: "write", minRole: "manager", ...writes, humanOnly: true,
  mcpExempt: "Declining the marketing specialist's proposal is the merchant's decision in the Sedra app; assistants may read opportunities and convert them to draft campaigns.",
  input: DismissInput,
  preview: async (ctx, i) => { const o = await opportunityViewOf(ctx.container, ctx.tenantId!, i.id); return { id: o.id, status: o.status, would_become: o.status === "open" ? "dismissed" : o.status } },
  handler: async (ctx, i) => dismissOpportunity(ctx.container, ctx.tenantId!, i, `${ctx.actor.type}:${ctx.actor.id}`),
})
