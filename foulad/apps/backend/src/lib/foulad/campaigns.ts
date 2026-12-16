import crypto from "crypto"
import { z } from "zod"
import { ContainerRegistrationKeys, generateEntityId } from "@medusajs/framework/utils"
import bhNationalDay1 from "./themes/packs/bh-national-day/1.json"
import newYear1 from "./themes/packs/new-year/1.json"
import { CAMPAIGN_MODULE } from "../../modules/campaign"
import { COMMERCE_CALENDAR_MODULE } from "../../modules/commerce-calendar"
import { TENANT_MODULE } from "../../modules/tenant"
import { WEBSITE_MODULE } from "../../modules/website"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import { isValidTimeZone } from "./booking/time"
import { occurrenceFor, windowOf } from "./calendar"
import { TenantScope, tenantCategoryIds } from "./scope"
import { notifyUsers, recipientsFor } from "./push"
import { resolveNotificationActions } from "./notification-meta"
import { contrast, textOn, usableAsBackground } from "./themes/contrast"
import { safeOverlay, type SiteOverlay } from "./themes/resolver"

/**
 * Campaigns (D5): a light storefront overlay (announcement, accent, compact banner after the hero, up to 8 featured
 * products) shown only inside [starts_at, ends_at). The overlay lives in its own row: the merchant's website draft,
 * published configuration and versions are never read for writing or written, so ending or cancelling a campaign
 * restores nothing because nothing was changed.
 *
 * Nothing is automatic. Scheduling is the approval: a person with the website-publishing role approves one frozen
 * snapshot (overlay + window + pack); any edit returns the campaign to draft and voids it. Core then activates and
 * expires it on time (sedra-campaigns job), and the storefront also checks the window at read time, so a late job
 * never shows an overlay early or late.
 */
type C = any
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

/* ------------------------------------------------------------------ contrast (WCAG 2.2) */

export const contrastRatio = contrast
export const LIGHT_TEXT = "#FFFFFF"
export const DARK_TEXT = "#111111"
/** Text colour for an accent background (≥ 4.5:1, the resolver's rule), or null when neither white nor near-black text passes. */
export function onAccent(accent: string): string | null {
  if (!usableAsBackground(accent)) return null
  return textOn(accent, LIGHT_TEXT, DARK_TEXT).color
}

/* ------------------------------------------------------------------ overlay */

export const LIMITS = { announcement_max_chars: 90, banner_max_height_mobile_px: 140, featured_max_products: 8, max_duration_days: 45 } as const
const T = (max: number) => z.object({ en: z.string().trim().max(max).optional(), ar: z.string().trim().max(max).optional() }).strict()
const Tr = (max: number) => T(max).refine((v) => !!(v.en || v.ar), "Give the text in English or Arabic")
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const pid = z.string().regex(/^[A-Za-z0-9_-]{1,60}$/)
/** Campaign images come only from the Sedra media library (media.sedra.one); links stay inside the store. */
const mediaUrl = z.string().max(2000).regex(/^https:\/\/media\.sedra\.one\/[^\s"'<>]+$/, "Use an image from the Sedra media library")
const storeHref = z.string().max(300).regex(/^\/(products|categories)(\/[A-Za-z0-9_-]+)?(\?[A-Za-z0-9_=&%-]*)?$/, "Link to /products or /categories in your store")

export const Overlay = z.object({
  announcement: Tr(LIMITS.announcement_max_chars),
  accent: hex.nullable().optional(),
  banner: z.object({ title: Tr(60), subtitle: T(120).optional(), image_url: mediaUrl.optional(), cta: z.object({ label: Tr(30), href: storeHref }).strict().optional() }).strict().nullable().optional(),
  featured: z.object({
    title: T(60).optional(),
    /** newest_in_stock: the newest products that are available (sold-out ones are never featured). */
    source: z.enum(["merchant_pick", "newest_in_stock", "category"]),
    product_ids: z.array(pid).max(LIMITS.featured_max_products).optional(),
    category_id: pid.optional(),
  }).strict().nullable().optional(),
}).strict()
export type OverlayT = z.infer<typeof Overlay>

/* ------------------------------------------------------------------ packs */

const Pack = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/), version: z.number().int().min(1), event_keys: z.array(z.string()), name: Tr(80), description: Tr(300),
  locale_first: z.enum(["en", "ar"]), overlay: Overlay, accent_options: z.array(hex).min(1).max(6), notes: z.string().optional(),
}).strict()
export type PackT = z.infer<typeof Pack>
/** Reference packs, validated at load: every accent option must have a text colour with ≥ 4.5:1 contrast. */
export const PACKS: PackT[] = [bhNationalDay1, newYear1].map((p) => {
  const pack = Pack.parse(p)
  for (const a of [...pack.accent_options, pack.overlay.accent].filter(Boolean) as string[]) if (!onAccent(a)) throw new Error(`Pack ${pack.id}@${pack.version}: accent ${a} fails contrast`)
  return pack
})
export const packOf = (id: string, version?: number | null) => PACKS.filter((p) => p.id === id && (version == null || p.version === version)).sort((a, b) => b.version - a.version)[0]
export const packSummary = (p: PackT) => ({ id: p.id, version: p.version, ref: `${p.id}@${p.version}`, name: p.name, description: p.description, event_keys: p.event_keys, locale_first: p.locale_first, accent_options: p.accent_options.map((a) => ({ color: a, on_accent: onAccent(a) })), overlay: p.overlay, limits: LIMITS })

/* ------------------------------------------------------------------ view and snapshot */

export const STATES = ["draft", "pending_approval", "scheduled", "active", "expired", "cancelled", "failed"] as const
export type State = (typeof STATES)[number]
const iso = (d: any) => (d ? new Date(d).toISOString() : null)

/** The frozen content a person approves: overlay, window and pack. Title and bookkeeping are not part of it. */
export function snapshotHash(cp: any) {
  const o = Overlay.parse(cp.overlay)
  return sha(JSON.stringify({ overlay: o, starts_at: iso(cp.starts_at), ends_at: iso(cp.ends_at), timezone: cp.timezone, pack: cp.pack_id ? `${cp.pack_id}@${cp.pack_version}` : null }))
}

/** Statuses (confirmed, tentative, cancelled) of the calendar occurrences behind these campaigns. */
export async function occurrenceStatuses(c: C, rows: any[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.occurrence_id).filter(Boolean))]
  if (!ids.length) return new Map()
  const occ = await c.resolve(COMMERCE_CALENDAR_MODULE).listCalendarOccurrences({ id: ids }, { take: ids.length, select: ["id", "status"] })
  return new Map(occ.map((o: any) => [o.id, o.status]))
}
/** One campaign's view with the status of its calendar occurrence (tentative dates are shown as such). */
export async function campaignViewOf(c: C, cp: any) {
  return campaignView(cp, new Date(), (await occurrenceStatuses(c, [cp])).get(cp.occurrence_id) ?? null)
}

export function campaignView(cp: any, now = new Date(), occurrenceStatus: string | null = null) {
  const inWindow = +new Date(cp.starts_at) <= +now && +now < +new Date(cp.ends_at)
  return {
    id: cp.id, title: cp.title, state: cp.state, revision: cp.revision, pack: cp.pack_id ? { id: cp.pack_id, version: cp.pack_version } : null, occurrence_id: cp.occurrence_id,
    occurrence_status: cp.occurrence_id ? occurrenceStatus : null,
    overlay: cp.overlay, on_accent: cp.overlay?.accent ? onAccent(cp.overlay.accent) : null, starts_at: iso(cp.starts_at), ends_at: iso(cp.ends_at), timezone: cp.timezone,
    approved: cp.snapshot_hash ? { by: cp.approved_by, at: iso(cp.approved_at), approval_id: cp.approval_id } : null,
    failure: cp.failure ?? null, activated_at: iso(cp.activated_at), ended_at: iso(cp.ended_at),
    live: (cp.state === "scheduled" || cp.state === "active") && inWindow,
    created_at: iso(cp.created_at), updated_at: iso(cp.updated_at),
  }
}

/* ------------------------------------------------------------------ persistence helpers */

const svcOf = (c: C) => c.resolve(CAMPAIGN_MODULE)
export type CampaignActor = { type: string; id: string; channel: string }
export const SYSTEM: CampaignActor = { type: "system", id: "sedra-campaigns", channel: "job" }

/** Reads one campaign of this business; another business's id reads as not found. */
export async function campaignOf(c: C, tenantId: string, id: string) {
  const [cp] = await svcOf(c).listCampaigns({ id, tenant_id: tenantId }, { take: 1 })
  if (!cp) throw new FouladError("not_found", "Campaign not found")
  return cp
}

async function record(c: C, cp: any, from: string | null, to: string, actor: CampaignActor, reason?: string | null, details?: any) {
  await recordIn(pgOf(c), cp, from, to, actor, reason, details)
}
/** Writes one audit row with the given connection or transaction (so a state change and its audit commit together). */
async function recordIn(db: any, cp: any, from: string | null, to: string, actor: CampaignActor, reason?: string | null, details?: any) {
  await db.raw(`insert into "foulad_campaign_event" ("id", "tenant_id", "campaign_id", "from_state", "to_state", "revision", "actor_type", "actor_id", "channel", "reason", "details", "at", "created_at", "updated_at") values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, now(), now(), now())`,
    [generateEntityId(undefined, "campev"), cp.tenant_id, cp.id, from, to, cp.revision, actor.type, actor.id, actor.channel, reason ?? null, details == null ? null : JSON.stringify(details)])
}

const COLS = new Set(["state", "revision", "title", "overlay", "starts_at", "ends_at", "timezone", "snapshot_hash", "approval_id", "approved_by", "approved_at", "failure", "activated_at", "ended_at", "preview_token_hash", "preview_expires_at", "occurrence_id"])
const JSONB = new Set(["overlay", "failure"])

/**
 * Compare-and-set: changes the row only if it still has the state and revision we read (the job and a person can
 * race). Returns the updated row, or throws 409 state_changed. Whole JSON documents are written (no merge).
 */
async function cas(db: any, cp: any, set: Record<string, unknown>) {
  const keys = Object.keys(set).filter((k) => COLS.has(k))
  const sql = `update "foulad_campaign" set ${keys.map((k) => `"${k}" = ?${JSONB.has(k) ? "::jsonb" : ""}`).join(", ")}, "updated_at" = now() where "id" = ? and "state" = ? and "revision" = ? and "deleted_at" is null returning *`
  const vals = keys.map((k) => (JSONB.has(k) ? (set[k] == null ? null : JSON.stringify(set[k])) : set[k]))
  const r = await db.raw(sql, [...vals, cp.id, cp.state, cp.revision])
  const row = r.rows?.[0]
  if (!row) throw new FouladError("conflict", "The campaign changed since you read it. Read it again.", { reason: "state_changed" })
  return row
}
const pgOf = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)

/** A state change and its audit row, in one transaction (both or neither). */
async function transition(c: C, cp: any, to: State, set: Record<string, unknown>, actor: CampaignActor, reason?: string | null, details?: any) {
  return pgOf(c).transaction(async (trx: any) => {
    const row = await cas(trx, cp, { ...set, state: to })
    await recordIn(trx, row, cp.state, to, actor, reason, details)
    return row
  })
}

/* ------------------------------------------------------------------ validation */

function checkWindow(starts: Date, ends: Date, tz: string, now: Date) {
  if (!isValidTimeZone(tz)) throw new FouladError("invalid_input", "Unknown timezone", { reason: "invalid_timezone" })
  if (!(+ends > +starts)) throw new FouladError("invalid_input", "A campaign must end after it starts", { reason: "invalid_window" })
  if (+ends - +starts > LIMITS.max_duration_days * 86400_000) throw new FouladError("invalid_input", `A campaign runs at most ${LIMITS.max_duration_days} days`, { reason: "window_too_long", max_days: LIMITS.max_duration_days })
  if (+ends <= +now) throw new FouladError("conflict", "This campaign's end time has passed", { reason: "window_passed" })
}

/** Overlay rules beyond the schema: contrast, and products and categories of this business only. */
export async function checkOverlay(c: C, tenantId: string, overlay: unknown) {
  const p = Overlay.safeParse(overlay)
  if (!p.success) throw new FouladError("invalid_input", "Invalid campaign overlay", { reason: "invalid_overlay", issues: p.error.issues.slice(0, 30).map((x) => ({ pointer: "/" + x.path.map(String).join("/"), message: x.message, code: x.code })) })
  const o = p.data
  if (o.accent && !onAccent(o.accent)) throw new FouladError("invalid_input", "This accent colour does not give readable text (contrast below 4.5:1)", { reason: "accent_contrast", accent: o.accent })
  for (const id of o.featured?.product_ids ?? []) await TenantScope.assertProduct(c, tenantId, id)
  if (o.featured?.source === "category") {
    if (!o.featured.category_id) throw new FouladError("invalid_input", "Choose a category for the featured products", { reason: "invalid_overlay" })
    if (!(await tenantCategoryIds(c, tenantId)).includes(o.featured.category_id)) throw new FouladError("not_found", "Category not found in this business")
  }
  return o
}

/* ------------------------------------------------------------------ create, update, read */

const Window = { starts_at: z.string().datetime({ offset: true }).optional(), ends_at: z.string().datetime({ offset: true }).optional(), timezone: z.string().max(60).optional() }
export const CreateInput = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  pack_id: z.string().max(60).optional(), pack_version: z.number().int().min(1).optional(),
  occurrence_id: z.string().max(60).optional(),
  overlay: z.record(z.string(), z.unknown()).optional(),
  ...Window,
}).strict()
export const UpdateInput = z.object({ id: z.string().max(60), if_revision: z.number().int().min(1), title: z.string().trim().min(1).max(120).optional(), overlay: z.record(z.string(), z.unknown()).optional(), ...Window }).strict()

const ACTIVE_CAMPAIGNS_MAX = 20

export async function createCampaign(c: C, tenantId: string, input: z.infer<typeof CreateInput>, actor: CampaignActor, now = new Date()) {
  const pack = input.pack_id ? packOf(input.pack_id, input.pack_version) : null
  if (input.pack_id && !pack) throw new FouladError("not_found", "Campaign pack not found")
  const occ = input.occurrence_id ? await occurrenceFor(c, tenantId, input.occurrence_id) : null
  if (occ?.status === "cancelled") throw new FouladError("conflict", "This event was cancelled for this year", { reason: "occurrence_cancelled" })
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const w = occ ? windowOf(occ) : null
  const timezone = input.timezone ?? w?.timezone ?? t.timezone ?? "Asia/Bahrain"
  const starts = input.starts_at ? new Date(input.starts_at) : w?.starts_at
  const ends = input.ends_at ? new Date(input.ends_at) : w?.ends_at
  if (!starts || !ends) throw new FouladError("invalid_input", "Give starts_at and ends_at, or an occurrence_id from the calendar", { reason: "window_required" })
  checkWindow(starts, ends, timezone, now)
  const overlay = await checkOverlay(c, tenantId, { ...(pack?.overlay ?? {}), ...(input.overlay ?? {}) })
  const open = await svcOf(c).listCampaigns({ tenant_id: tenantId, state: ["draft", "pending_approval", "scheduled", "active", "failed"] }, { take: ACTIVE_CAMPAIGNS_MAX + 1, select: ["id"] })
  if (open.length >= ACTIVE_CAMPAIGNS_MAX) throw new FouladError("conflict", `A business can keep up to ${ACTIVE_CAMPAIGNS_MAX} open campaigns`, { reason: "limit_reached", limit: ACTIVE_CAMPAIGNS_MAX })
  const title = input.title ?? pack?.name.en ?? pack?.name.ar ?? "Campaign"
  const cp = await svcOf(c).createCampaigns({ tenant_id: tenantId, revision: 1, title, pack_id: pack?.id ?? null, pack_version: pack?.version ?? null, occurrence_id: occ?.id ?? null, overlay, starts_at: starts, ends_at: ends, timezone, state: "draft", created_by: `${actor.type}:${actor.id}` })
  await record(c, cp, null, "draft", actor, "created", { pack: pack ? `${pack.id}@${pack.version}` : null, occurrence_id: occ?.id ?? null })
  return cp
}

const EDITABLE: State[] = ["draft", "pending_approval", "scheduled", "failed"]

/** Edits a campaign. Any edit returns it to draft: an approval covers one frozen snapshot only. */
export async function updateCampaign(c: C, tenantId: string, input: z.infer<typeof UpdateInput>, actor: CampaignActor, now = new Date()) {
  const cp = await campaignOf(c, tenantId, input.id)
  if (cp.revision !== input.if_revision) throw new FouladError("conflict", "The campaign changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: cp.revision })
  if (!EDITABLE.includes(cp.state)) throw new FouladError("conflict", cp.state === "active" ? "A running campaign cannot be edited. Cancel it, then create a new one." : `A ${cp.state} campaign cannot be edited`, { reason: "invalid_state", state: cp.state })
  const timezone = input.timezone ?? cp.timezone
  const starts = input.starts_at ? new Date(input.starts_at) : new Date(cp.starts_at)
  const ends = input.ends_at ? new Date(input.ends_at) : new Date(cp.ends_at)
  checkWindow(starts, ends, timezone, now)
  const overlay = input.overlay ? await checkOverlay(c, tenantId, input.overlay) : cp.overlay
  const row = await transition(c, cp, "draft", {
    revision: cp.revision + 1, title: input.title ?? cp.title, overlay, starts_at: starts, ends_at: ends, timezone,
    snapshot_hash: null, approval_id: null, approved_by: null, approved_at: null, failure: null,
  }, actor, cp.state === "draft" ? "edited" : "edited_after_approval", { fields: Object.keys(input).filter((k) => !["id", "if_revision"].includes(k)) })
  if (cp.state === "failed") await resolveNotificationActions(c, [`campaign:${cp.id}`])
  return row
}

export async function listCampaigns(c: C, tenantId: string, q: { state?: State[]; limit?: number } = {}) {
  const rows = await svcOf(c).listCampaigns({ tenant_id: tenantId, ...(q.state?.length ? { state: q.state } : {}) }, { take: q.limit ?? 50, order: { starts_at: "DESC" } })
  const occ = await occurrenceStatuses(c, rows)
  return rows.map((r: any) => campaignView(r, new Date(), occ.get(r.occurrence_id) ?? null))
}

export async function historyOf(c: C, tenantId: string, id: string) {
  await campaignOf(c, tenantId, id)
  const rows = await svcOf(c).listCampaignEvents({ tenant_id: tenantId, campaign_id: id }, { take: 200, order: { at: "ASC" } })
  return rows.map((e: any) => ({ from: e.from_state, to: e.to_state, revision: e.revision, actor_type: e.actor_type, actor_id: e.actor_id, channel: e.channel, reason: e.reason, details: e.details, at: iso(e.at) }))
}

/** A private 24-hour link token that shows the published website with this campaign's overlay, whatever the date. */
export async function campaignPreviewToken(c: C, tenantId: string, id: string) {
  const cp = await campaignOf(c, tenantId, id)
  if (cp.state === "cancelled" || cp.state === "expired") throw new FouladError("conflict", `A ${cp.state} campaign cannot be previewed`, { reason: "invalid_state", state: cp.state })
  const token = `cp_${crypto.randomBytes(24).toString("base64url")}`
  const expires = new Date(Date.now() + 24 * 3600 * 1000)
  await svcOf(c).updateCampaigns({ id: cp.id, preview_token_hash: sha(token), preview_expires_at: expires })
  return { preview_token: token, expires_at: expires.toISOString(), how_to_use: "GET /store/sedra/site?campaign_preview=<token> (with the storefront's publishable key)" }
}

/* ------------------------------------------------------------------ approval, schedule, cancel, retry */

/**
 * Overlap guard and state change in one transaction under a per-business advisory lock, so two approvals at the
 * same moment cannot both schedule overlapping campaigns.
 */
async function scheduleLocked(c: C, cp: any, set: Record<string, unknown>, audit: { actor: CampaignActor; reason: string; details?: (row: any) => any }) {
  return pgOf(c).transaction(async (trx: any) => {
    await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [`sedra-campaign:${cp.tenant_id}`])
    const r = await trx.raw(`select id, title, starts_at, ends_at from "foulad_campaign" where tenant_id = ? and id <> ? and state in ('scheduled', 'active') and deleted_at is null and starts_at < ? and ends_at > ? limit 1`, [cp.tenant_id, cp.id, new Date(cp.ends_at), new Date(cp.starts_at)])
    const o = r.rows?.[0]
    if (o) throw new FouladError("conflict", "Another campaign already runs in this period", { reason: "campaign_overlap", campaign_id: o.id, title: o.title, starts_at: iso(o.starts_at), ends_at: iso(o.ends_at) })
    const row = await cas(trx, cp, { ...set, state: "scheduled" })
    await recordIn(trx, row, cp.state, "scheduled", audit.actor, audit.reason, audit.details?.(row) ?? null)
    return row
  })
}

/** Checks everything a campaign needs to run (also used by the job before activation). */
export async function checkRunnable(c: C, cp: any, now = new Date()) {
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(cp.tenant_id)
  if (t.status !== "active") throw new FouladError("conflict", "The business is suspended", { reason: "business_suspended" })
  const [site] = await c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: cp.tenant_id }, { take: 1, select: ["id", "published_version"] })
  if (!site?.published_version) throw new FouladError("conflict", "Publish the website before scheduling a campaign", { reason: "website_unpublished" })
  checkWindow(new Date(cp.starts_at), new Date(cp.ends_at), cp.timezone, now)
  await checkOverlay(c, cp.tenant_id, cp.overlay)
}

export const ScheduleInput = z.object({ id: z.string().max(60), if_revision: z.number().int().min(1) }).strict()

/**
 * Approves and schedules exactly the revision the approver saw. A changed campaign is refused with 409
 * snapshot_changed (nothing is scheduled). Called directly by the owner in the app, or when a manager or owner
 * approves an assistant's request (approvalId set).
 */
export async function scheduleCampaign(c: C, tenantId: string, input: z.infer<typeof ScheduleInput>, actor: CampaignActor, opts: { approvalId?: string | null; approvedBy?: string } = {}, now = new Date()) {
  const cp = await campaignOf(c, tenantId, input.id)
  if (cp.revision !== input.if_revision) throw new FouladError("conflict", "The campaign changed after this approval was requested. Review it again.", { reason: "snapshot_changed", current_revision: cp.revision })
  if (cp.state !== "draft" && cp.state !== "pending_approval") throw new FouladError("conflict", `A ${cp.state} campaign cannot be scheduled`, { reason: "invalid_state", state: cp.state })
  if (opts.approvalId && cp.state === "pending_approval" && cp.approval_id && cp.approval_id !== opts.approvalId) throw new FouladError("conflict", "A newer approval request exists for this campaign", { reason: "snapshot_changed" })
  await checkRunnable(c, cp, now)
  let approvedBy = opts.approvedBy ?? `${actor.type}:${actor.id}`
  if (opts.approvalId) {
    const [apr] = await c.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: opts.approvalId }, { take: 1 })
    if (apr?.decided_by) approvedBy = `user:${apr.decided_by}`
  }
  const row = await scheduleLocked(c, cp, { snapshot_hash: snapshotHash(cp), approval_id: opts.approvalId ?? null, approved_by: approvedBy, approved_at: new Date(), failure: null },
    { actor, reason: "approved", details: (r) => ({ approval_id: opts.approvalId ?? null, approved_by: approvedBy, snapshot_hash: r.snapshot_hash }) })
  // A day-before reminder from a campaign opportunity (D6) asked to schedule this campaign: that is now done.
  await resolveNotificationActions(c, [`campaign_schedule:${cp.id}`])
  return row
}

/** An assistant's schedule request became an approval request: the campaign waits for a person's decision. */
export async function markPendingApproval(c: C, approvalId: string) {
  const [apr] = await c.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: approvalId }, { take: 1 })
  if (!apr || apr.capability !== "campaigns.schedule" || apr.status !== "pending") return null
  const [cp] = await svcOf(c).listCampaigns({ id: apr.input?.id, tenant_id: apr.tenant_id }, { take: 1 })
  if (!cp || cp.revision !== apr.input?.if_revision || (cp.state !== "draft" && cp.state !== "pending_approval")) return null
  if (cp.state === "pending_approval" && cp.approval_id === apr.id) return cp // already marked (idempotent)
  try {
    return await transition(c, cp, "pending_approval", { approval_id: apr.id }, { type: apr.requested_by_type, id: apr.requested_by_id, channel: "approval" }, "approval_requested", { approval_id: apr.id })
  } catch (e: any) {
    // Marked concurrently (the subscriber and a retry), or changed by a person meanwhile: their state wins.
    if ((e?.details as any)?.reason === "state_changed") return null
    throw e
  }
}

export const CancelInput = z.object({ id: z.string().max(60), reason: z.string().trim().min(1).max(300) }).strict()
const CANCELLABLE: State[] = ["draft", "pending_approval", "scheduled", "active", "failed"]

/** Emergency stop: immediate. The storefront stops showing the overlay at its next read (edge cache ≤ 60 s). */
export async function cancelCampaign(c: C, tenantId: string, input: z.infer<typeof CancelInput>, actor: CampaignActor) {
  const cp = await campaignOf(c, tenantId, input.id)
  if (!CANCELLABLE.includes(cp.state)) throw new FouladError("conflict", `A ${cp.state} campaign cannot be cancelled`, { reason: "invalid_state", state: cp.state })
  const row = await transition(c, cp, "cancelled", { ended_at: new Date() }, actor, input.reason)
  await resolveNotificationActions(c, [`campaign:${cp.id}`, `campaign_schedule:${cp.id}`])
  return row
}

export const RetryInput = z.object({ id: z.string().max(60) }).strict()

/** A person retries a failed campaign: everything is checked again, and the same approved snapshot is scheduled. */
export async function retryCampaign(c: C, tenantId: string, input: z.infer<typeof RetryInput>, actor: CampaignActor, now = new Date()) {
  const cp = await campaignOf(c, tenantId, input.id)
  if (cp.state !== "failed") throw new FouladError("conflict", "Only a failed campaign can be retried", { reason: "invalid_state", state: cp.state })
  if (!cp.snapshot_hash || snapshotHash(cp) !== cp.snapshot_hash) throw new FouladError("conflict", "The campaign is not the one that was approved", { reason: "snapshot_changed" })
  await checkRunnable(c, cp, now)
  const row = await scheduleLocked(c, cp, { failure: null }, { actor, reason: "retried" })
  await resolveNotificationActions(c, [`campaign:${cp.id}`])
  return row
}

/* ------------------------------------------------------------------ storefront (read time) */

/**
 * Whether a campaign may be shown now: scheduled or active, inside its window, still the approved snapshot, and not
 * failing its activation checks (hidden while they are retried; shown again once a check passes).
 */
export function isLive(cp: any, now = new Date()) {
  if (cp.state !== "scheduled" && cp.state !== "active") return false
  if (Number(cp.failure?.attempts ?? 0) > 0) return false
  if (!(+new Date(cp.starts_at) <= +now && +now < +new Date(cp.ends_at))) return false
  try { return !!cp.snapshot_hash && snapshotHash(cp) === cp.snapshot_hash } catch { return false }
}
/** Render extras the storefront needs beside the resolver's { id, overlay, starts_at, ends_at } (additive). */
export const renderExtras = (overlay: any) => ({ on_accent: overlay?.accent ? onAccent(overlay.accent) : null, limits: { banner_max_height_mobile_px: LIMITS.banner_max_height_mobile_px, featured_max_products: LIMITS.featured_max_products } })
const renderOf = (cp: any) => { const overlay = safeOverlay(Overlay.parse(cp.overlay)); return { id: cp.id, overlay, ...renderExtras(overlay), starts_at: iso(cp.starts_at), ends_at: iso(cp.ends_at) } }

/**
 * The campaign record for the site resolver's overlay slot (themes/resolver.ts resolveSite): the business's campaign
 * that is live now and still the approved snapshot, or null. The resolver checks the window again at read time.
 */
export async function liveCampaignRecord(c: C, tenantId: string, now = new Date()): Promise<SiteOverlay | null> {
  const rows = await svcOf(c).listCampaigns({ tenant_id: tenantId, state: ["scheduled", "active"], starts_at: { $lte: now }, ends_at: { $gt: now } }, { take: 5, order: { starts_at: "ASC" } })
  const live = rows.find((r: any) => isLive(r, now))
  return live ? { id: live.id, state: live.state, starts_at: live.starts_at, ends_at: live.ends_at, overlay: Overlay.parse(live.overlay) as any } : null
}

/** A campaign preview (token from campaigns.preview_link): its overlay regardless of state and window. */
export async function previewCampaign(c: C, tenantId: string, token: string) {
  const rows = await svcOf(c).listCampaigns({ tenant_id: tenantId, preview_token_hash: sha(token) }, { take: 1 })
  const cp = rows[0]
  if (!cp || !cp.preview_expires_at || +new Date(cp.preview_expires_at) < Date.now() || cp.state === "cancelled" || cp.state === "expired") throw new FouladError("unauthenticated", "Invalid or expired preview token")
  return renderOf(cp)
}

/* ------------------------------------------------------------------ the job */

export const ACTIVATION_ATTEMPTS = 3
export const RETRY_GAP_MS = 5 * 60 * 1000

async function notifyCampaign(c: C, cp: any, title: { en: string }, body: string, status: string, severity?: "info" | "warning" | "critical") {
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(cp.tenant_id)
  await notifyUsers(c, await recipientsFor(c, cp.tenant_id), { title: `${t.name}: ${title.en}`, body, severity, data: { type: "campaign", campaign_id: cp.id, tenant_id: cp.tenant_id, status, specialist: "marketing" } })
}

/**
 * One scheduler tick (every 5 minutes): approvals that ended without running return their campaign to draft;
 * due campaigns are re-validated and activated (up to 3 attempts, 5 minutes apart, then failed with a critical
 * notification); ended campaigns expire. Each change is a compare-and-set, so parallel workers cannot double-apply.
 */
export async function runCampaignTick(c: C, now = new Date()) {
  const svc = svcOf(c)
  const out = { approvals_closed: 0, activated: 0, retrying: 0, failed: 0, expired: 0, errors: 0 }
  const step = async (fn: () => Promise<void>) => { try { await fn() } catch (e: any) { if (!(e instanceof FouladError && (e.details as any)?.reason === "state_changed")) { out.errors++; c.resolve("logger")?.warn?.(`[sedra-campaigns] ${e?.message ?? e}`) } } }

  const pending = await svc.listCampaigns({ state: "pending_approval" }, { take: 200 })
  if (pending.length) {
    const aprs = await c.resolve(AGENT_GOVERNANCE_MODULE).listApprovalRequests({ id: pending.map((p: any) => p.approval_id).filter(Boolean) }, { take: 200 })
    const status = new Map(aprs.map((a: any) => [a.id, a.status]))
    for (const cp of pending) {
      const s = status.get(cp.approval_id)
      if (s === "pending" || s === "approved") continue
      await step(async () => { await transition(c, cp, "draft", { approval_id: null }, SYSTEM, `approval_${s ?? "missing"}`); out.approvals_closed++ })
    }
  }

  const ended = await svc.listCampaigns({ state: ["scheduled", "active"], ends_at: { $lte: now } }, { take: 500 })
  for (const cp of ended) await step(async () => { await transition(c, cp, "expired", { ended_at: now }, SYSTEM, "window_ended"); out.expired++ })

  const due = await svc.listCampaigns({ state: "scheduled", starts_at: { $lte: now }, ends_at: { $gt: now } }, { take: 500 })
  for (const cp of due) {
    const f = cp.failure ?? null
    if (f?.last_attempt_at && +now - +new Date(f.last_attempt_at) < RETRY_GAP_MS) continue
    await step(async () => {
      try {
        if (!cp.snapshot_hash || snapshotHash(cp) !== cp.snapshot_hash) throw new FouladError("conflict", "The campaign is not the approved snapshot", { reason: "snapshot_changed" })
        await checkRunnable(c, cp, now)
      } catch (e: any) {
        const reason = (e?.details as any)?.reason ?? e?.code ?? "invalid"
        const attempts = (f?.attempts ?? 0) + 1
        const failure = { reason, message: String(e?.message ?? e).slice(0, 200), attempts, last_attempt_at: now.toISOString() }
        if (attempts >= ACTIVATION_ATTEMPTS || reason === "snapshot_changed") {
          const row = await transition(c, cp, "failed", { failure }, SYSTEM, reason, failure)
          await notifyCampaign(c, row, { en: "campaign could not start" }, `"${cp.title}" was not shown (${failure.message}). Open the campaign to retry or cancel it.`, "failed", "critical")
          out.failed++
        } else {
          await cas(pgOf(c), cp, { failure })
          out.retrying++
        }
        return
      }
      await transition(c, cp, "active", { activated_at: now, failure: null }, SYSTEM, "window_started")
      out.activated++
    })
  }
  return out
}

/* ------------------------------------------------------------------ calendar corrections */

/**
 * A platform administrator changed an occurrence's dates (or cancelled it). Linked campaigns waiting for approval,
 * scheduled or failed go back to draft with a notification; their window is never moved automatically.
 */
export async function onOccurrenceChanged(c: C, occurrenceId: string, adminId: string) {
  const rows = await svcOf(c).listCampaigns({ occurrence_id: occurrenceId, state: ["pending_approval", "scheduled", "failed"] }, { take: 500 })
  let reverted = 0
  for (const cp of rows) {
    try {
      const row = await transition(c, cp, "draft", { revision: cp.revision + 1, snapshot_hash: null, approval_id: null, approved_by: null, approved_at: null, failure: null }, { type: "platform_admin", id: adminId, channel: "admin" }, "calendar_dates_changed", { occurrence_id: occurrenceId })
      await notifyCampaign(c, row, { en: "event dates changed" }, `The dates of the event behind "${cp.title}" were confirmed differently. The campaign is back in draft: check its dates and schedule it again.`, "reverted_to_draft", "warning")
      reverted++
    } catch { /* changed concurrently: the person's own action wins */ }
  }
  return { reverted }
}
