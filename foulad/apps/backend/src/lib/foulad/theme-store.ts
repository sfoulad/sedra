import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { contentError, contentIssues, legalIssues } from "./website-content"
import { WEBSITE_MODULE } from "../../modules/website"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { activeModules, entitlementsOf } from "./business-modules"
import { CATALOGUE, LATEST, MANIFESTS, manifestOf, type ThemeManifestT } from "./themes"
import { isStudioTheme } from "./website-studio"
import { checkCompat, DEFAULT_THEME_ID, draftRevision, getSite, isThemeSelectable, publish, SiteConfig, themeOf } from "./website"

/**
 * Theme Store v1 (D4): the catalogue (list, get), favourites and scheduled publishing. Themes are repo data
 * (themes/manifests); nothing here writes the draft or the published site except the scheduled publish, which runs the
 * existing publish() on the exact snapshot the owner approved.
 */
type C = any

/* ------------------------------------------------------------------ catalogue */

export type CatalogueQuery = { collection?: string; industry?: string; modules?: "all" | "any"; favourites?: boolean; cursor?: string; limit?: number }

/** Sections of a configuration the theme does not support, and theme modules the business has not switched on. */
export function compatibilityOf(m: ThemeManifestT, draft: any, active: Set<string>) {
  const types = new Set<string>([...(draft?.home?.sections ?? []), ...((draft?.pages ?? []).flatMap((p: any) => p.sections ?? []))].map((s: any) => String(s?.type)))
  return { unsupported_sections: [...types].filter((t) => !m.sections.includes(t)).sort(), missing_modules: m.modules.filter((x) => !active.has(x)) }
}

const DAY = 864e5
/** New release: tagged new_releases and released within the catalogue window (the legacy themes are "classic"). */
export const isNew = (m: ThemeManifestT, now = new Date()) => m.tags.collections.includes("new_releases") && now.getTime() - new Date(`${m.released_at}T00:00:00Z`).getTime() < CATALOGUE.new_days * DAY && new Date(`${m.released_at}T00:00:00Z`).getTime() <= now.getTime() + 30 * DAY

/**
 * Deterministic recommendation: every module the theme needs is active and the business's industry is one the theme is
 * made for. (Seasonal reasons arrive with the Commerce Calendar.) Never personalised beyond these facts.
 */
export function recommendationOf(m: ThemeManifestT, industry: string | null, active: Set<string>) {
  const fits = m.modules.every((x) => active.has(x))
  if (fits && industry && m.tags.industries.includes(industry)) return { recommended: true, reason_code: "industry_match" as const }
  return { recommended: false, reason_code: null }
}

function summary(m: ThemeManifestT, ctx: { favourites: Set<string>; industry: string | null; active: Set<string>; draft: any; currentId: string; now: Date }) {
  return {
    id: m.id, version: m.version, name: m.name, description: m.description, layout: m.layout, modules: m.modules,
    tags: m.tags, colors: m.defaults.colors, fonts: { latin: m.defaults.font_latin, arabic: m.defaults.font_arabic, ...(m.defaults.heading_font ? { heading: m.defaults.heading_font } : {}) },
    variants: m.variants, is_current: m.id === ctx.currentId, selectable: isThemeSelectable({ theme_id: ctx.currentId }, m.id), retired: m.id !== DEFAULT_THEME_ID, is_default: m.id === DEFAULT_THEME_ID, is_favourite: ctx.favourites.has(m.id), is_new: isNew(m, ctx.now),
    studio: isStudioTheme(m.id),
    ...recommendationOf(m, ctx.industry, ctx.active), compatibility: compatibilityOf(m, ctx.draft, ctx.active), released_at: m.released_at,
  }
}

async function context(c: C, tenantId: string, userId: string) {
  const [site, active, tenant, favs] = await Promise.all([
    getSite(c, tenantId), activeModules(c, tenantId), c.resolve(TENANT_MODULE).retrieveTenant(tenantId),
    c.resolve(WEBSITE_MODULE).listThemeFavourites({ tenant_id: tenantId, user_id: userId }, { take: 200, select: ["theme_id"] }),
  ])
  return { favourites: new Set<string>(favs.map((f: any) => f.theme_id)), industry: (tenant.industry as string | null) ?? null, active, draft: site.draft, currentId: site.theme_id, currentVersion: site.theme_version, now: new Date() }
}

/** GET website/themes: the catalogue, filtered and paged (offset cursor; the catalogue is fixed repo data). */
export async function listThemes(c: C, tenantId: string, userId: string, q: CatalogueQuery) {
  if (q.collection && !CATALOGUE.collections.some((x) => x.id === q.collection)) throw new FouladError("invalid_input", "Unknown collection", { reason: "unknown_collection", collections: CATALOGUE.collections.map((x) => x.id) })
  const ctx = await context(c, tenantId, userId)
  // The platform default first, then the catalogue order.
  let list = [...LATEST.filter((m) => m.id === DEFAULT_THEME_ID), ...LATEST.filter((m) => m.id !== DEFAULT_THEME_ID)]
  if (q.collection) list = list.filter((m) => m.tags.collections.includes(q.collection!))
  if (q.industry) list = list.filter((m) => m.tags.industries.includes(q.industry!))
  if (q.modules === "all") list = list.filter((m) => m.modules.every((x) => ctx.active.has(x)))
  else if (q.modules === "any") list = list.filter((m) => !m.modules.length || m.modules.some((x) => ctx.active.has(x)))
  if (q.favourites) list = list.filter((m) => ctx.favourites.has(m.id))
  const limit = Math.min(Math.max(q.limit ?? 20, 1), 50)
  let offset = 0
  if (q.cursor) {
    offset = Number(Buffer.from(q.cursor, "base64url").toString())
    if (!Number.isInteger(offset) || offset < 0) throw new FouladError("invalid_input", "Invalid cursor", { reason: "invalid_cursor" })
  }
  const page = list.slice(offset, offset + limit)
  return {
    themes: page.map((m) => summary(m, ctx)),
    total: list.length,
    next_cursor: offset + page.length < list.length ? Buffer.from(String(offset + page.length)).toString("base64url") : null,
    collections: CATALOGUE.collections,
  }
}

/** GET website/themes/{id}?version: one theme (a released version, default the newest). */
export async function getTheme(c: C, tenantId: string, userId: string, id: string, version?: number) {
  const m = manifestOf(id, version ?? null)
  if (!m) throw new FouladError("not_found", "Theme not found", { reason: "theme_not_found" })
  const ctx = await context(c, tenantId, userId)
  const versions = MANIFESTS.filter((x) => x.id === id).map((x) => ({ version: x.version, released_at: x.released_at })).sort((a, b) => b.version - a.version)
  return {
    theme: {
      ...summary(m, ctx), defaults: m.defaults, limits: m.limits, starter_sections: m.starter_sections.map((s) => String(s.type)), sections: m.sections,
      versions, update_available: m.id === ctx.currentId && Math.max(...versions.map((v) => v.version)) > Number(ctx.currentVersion ?? 1),
    },
  }
}

/* ------------------------------------------------------------------ favourites */

/** Idempotent: setting a favourite twice keeps one row; removing a missing one is fine. Per person and business. */
export async function setFavourite(c: C, tenantId: string, userId: string, themeId: string, on: boolean) {
  if (!LATEST.some((m) => m.id === themeId)) throw new FouladError("not_found", "Theme not found", { reason: "theme_not_found" })
  const svc = c.resolve(WEBSITE_MODULE)
  const [row] = await svc.listThemeFavourites({ tenant_id: tenantId, user_id: userId, theme_id: themeId }, { take: 1 })
  if (on && !row) {
    try { await svc.createThemeFavourites({ tenant_id: tenantId, user_id: userId, theme_id: themeId }) }
    catch (e) {
      // A concurrent identical request won the unique index: the outcome is the same.
      const [again] = await svc.listThemeFavourites({ tenant_id: tenantId, user_id: userId, theme_id: themeId }, { take: 1 })
      if (!again) throw e
    }
  } else if (!on && row) await svc.deleteThemeFavourites(row.id)
  return { theme_id: themeId, is_favourite: on }
}

/* ------------------------------------------------------------------ scheduled publish (theme switch at a set time) */

export const SCHEDULE_MIN_LEAD_MS = 5 * 60e3
export const SCHEDULE_MAX_LEAD_MS = 90 * DAY

const view = (s: any, currentRevision?: string, currentThemeId?: string) => s ? {
  id: s.id, state: s.state, run_at: new Date(s.run_at).toISOString(), theme_id: s.theme_id, theme_version: s.theme_version, draft_revision: s.draft_revision, note: s.note ?? null,
  scheduled_by: s.scheduled_by, scheduled_at: s.created_at, published_version: s.published_version ?? null, outcome: s.outcome ?? null,
  ...(s.state === "scheduled" && currentRevision !== undefined ? { snapshot_matches_draft: currentRevision === s.draft_revision && currentThemeId === s.theme_id } : {}),
} : null

/** Current schedule (if any) and the last few, newest first. */
export async function getSchedule(c: C, tenantId: string) {
  const site = await getSite(c, tenantId)
  const rows = await c.resolve(WEBSITE_MODULE).listWebsiteSchedules({ tenant_id: tenantId }, { take: 10, order: { created_at: "DESC" } })
  const cur = rows.find((r: any) => r.state === "scheduled") ?? null
  return { schedule: view(cur, draftRevision(site.draft), site.theme_id), recent: rows.filter((r: any) => r !== cur).map((r: any) => view(r)) }
}

/** Checks everything publish() would check, so a schedule is refused now rather than failing later. */
async function publishable(c: C, tenantId: string, site: any) {
  const ent = await entitlementsOf(c, tenantId)
  if (ent.features.website_publishing !== true) throw new FouladError("forbidden", "Website publishing is not included in this business's plan", { feature: "website_publishing" })
  const cfg = SiteConfig.safeParse(site.draft)
  if (!cfg.success) throw new FouladError("conflict", "The draft cannot be published", { reason: "draft_invalid" })
  const theme = themeOf(site.theme_id)
  if (!theme) throw new FouladError("conflict", "The draft's theme is not available", { reason: "theme_not_found" })
  const problems = checkCompat(theme, cfg.data, await activeModules(c, tenantId))
  if (problems.length) throw new FouladError("conflict", "The draft cannot be published", { reason: "draft_incompatible", problems })
  const issues = [...(await contentIssues(c, tenantId, cfg.data, [site.published])), ...legalIssues(cfg.data, site.published)]
  if (issues.length) throw contentError(issues, "conflict")
  return cfg.data
}

/**
 * Schedules the current draft (exactly as it is now, at if_revision) to publish at run_at. This is the approval: the
 * owner approves this frozen snapshot. Any later edit to the draft voids it at run time (state "void", reason
 * snapshot_changed); nothing else is published.
 */
export async function schedulePublish(c: C, tenantId: string, by: string, i: { run_at: string; if_revision: string; note?: string; idempotency_key?: string; reviewed_theme_id?: string }, now = new Date()) {
  const at = new Date(i.run_at)
  if (i.idempotency_key) {
    // A retry of the same request returns the schedule it created; the same key for a different request is refused.
    const [prev] = await c.resolve(WEBSITE_MODULE).listWebsiteSchedules({ tenant_id: tenantId, idempotency_key: i.idempotency_key }, { take: 1 })
    if (prev) {
      if (new Date(prev.run_at).getTime() !== at.getTime() || prev.draft_revision !== i.if_revision) throw new FouladError("idempotency_conflict", "This idempotency key was used for a different schedule", { reason: "idempotency_conflict" })
      return { schedule: view(prev), replayed: true }
    }
  }
  if (isNaN(at.getTime())) throw new FouladError("invalid_input", "run_at must be an ISO 8601 date-time", { reason: "invalid_run_at" })
  if (at.getTime() < now.getTime() + SCHEDULE_MIN_LEAD_MS) throw new FouladError("invalid_input", "Schedule at least 5 minutes ahead; publish now instead", { reason: "run_at_too_soon" })
  if (at.getTime() > now.getTime() + SCHEDULE_MAX_LEAD_MS) throw new FouladError("invalid_input", "Schedule at most 90 days ahead", { reason: "run_at_too_far" })
  const site = await getSite(c, tenantId)
  const revision = draftRevision(site.draft)
  if (i.if_revision !== revision) throw new FouladError("conflict", "The website draft changed since you read it. Review it again before scheduling.", { reason: "revision_conflict", current_revision: revision })
  // An approved schedule: the theme is not part of the revision, so it is compared on this same read.
  if (i.reviewed_theme_id !== undefined && i.reviewed_theme_id !== site.theme_id) throw new FouladError("conflict", "What you reviewed has changed since this was requested. Nothing was changed; ask for a new approval.", { reason: "changed_since_request" })
  // An offline website comes back only by a person's decision (website.republish or publish), never on a timer.
  if (site.published && site.unpublished_at) throw new FouladError("conflict", "The website is offline. Bring it back online or publish now instead of scheduling.", { reason: "website_unpublished" })
  const cfg = await publishable(c, tenantId, site)
  const svc = c.resolve(WEBSITE_MODULE)
  const [existing] = await svc.listWebsiteSchedules({ tenant_id: tenantId, state: "scheduled" }, { take: 1 })
  if (existing) throw new FouladError("conflict", "A website publish is already scheduled. Cancel it first.", { reason: "schedule_exists", schedule_id: existing.id })
  let row: any
  try {
    row = await svc.createWebsiteSchedules({ tenant_id: tenantId, run_at: at, state: "scheduled", draft_revision: revision, theme_id: site.theme_id, theme_version: site.theme_version ?? 1, config: cfg, note: i.note ?? null, scheduled_by: by, idempotency_key: i.idempotency_key ?? null })
  } catch {
    throw new FouladError("conflict", "A website publish is already scheduled. Cancel it first.", { reason: "schedule_exists" })
  }
  return { schedule: view(row, revision, site.theme_id) }
}

export async function cancelSchedule(c: C, tenantId: string, by: string) {
  const svc = c.resolve(WEBSITE_MODULE)
  const [cur] = await svc.listWebsiteSchedules({ tenant_id: tenantId, state: "scheduled" }, { take: 1 })
  if (!cur) throw new FouladError("not_found", "No website publish is scheduled", { reason: "no_schedule" })
  const claimed = await claim(c, cur.id, "scheduled", "cancelled")
  if (!claimed) throw new FouladError("conflict", "The scheduled publish has already started", { reason: "schedule_running" })
  const [row] = await svc.listWebsiteSchedules({ id: cur.id }, { take: 1 })
  await svc.updateWebsiteSchedules({ id: cur.id, cancelled_by: by, outcome: { reason: "cancelled", at: new Date().toISOString() } })
  await auditSchedule(c, tenantId, "website.schedule.cancel", { schedule_id: cur.id }, { state: "cancelled" }, { type: by.split(":")[0], id: by.split(":").slice(1).join(":") })
  return { schedule: view({ ...row, cancelled_by: by }) }
}

/** Atomic state transition (one runner wins, even with several server instances). */
async function claim(c: C, id: string, from: string, to: string) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(`update foulad_website_schedule set state = ?, updated_at = now() where id = ? and state = ? and deleted_at is null returning id`, [to, id, from])
  return (r.rows ?? r).length > 0
}

async function notifyOwners(c: C, tenantId: string, input: { title: string; body: string; data: Record<string, any>; severity?: any }) {
  const { notifyUsers } = require("./push")
  const owners = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: ["owner", "manager"] }, { take: 20 }).catch(() => [])
  await notifyUsers(c, owners.map((m: any) => m.actor_id), input).catch(() => undefined)
}

const SYSTEM = { type: "system", id: "website-schedule" } as any
/** Audit row for a schedule outcome (best-effort, like every admin audit). */
async function auditSchedule(c: C, tenantId: string, action: string, input: unknown, result: unknown, actor: any = SYSTEM) {
  const { audit } = require("./admin-audit")
  await audit(c, actor, tenantId, action, "sensitive", input, result)
}

const VOID_NOTICE = { title: "Scheduled website change cancelled", body: "The website draft was edited after the change was scheduled, so the scheduled publish was cancelled and nothing was published. Review the draft and schedule or publish it again." }

/** Marks a schedule void (snapshot_changed) once, tells the team and audits it. */
async function voidSchedule(c: C, s: any, from: string) {
  if (!(await claim(c, s.id, from, "void"))) return false
  await c.resolve(WEBSITE_MODULE).updateWebsiteSchedules({ id: s.id, outcome: { reason: "snapshot_changed", at: new Date().toISOString() } })
  await notifyOwners(c, s.tenant_id, { ...VOID_NOTICE, data: { type: "website_schedule", tenant_id: s.tenant_id, schedule_id: s.id, reason: "snapshot_changed" }, severity: "warning" })
  await auditSchedule(c, s.tenant_id, "website.schedule.void", { schedule_id: s.id }, { reason: "snapshot_changed" })
  return true
}

/**
 * Called after every draft write (website.ts writeSiteJson): when the draft or its theme no longer matches the scheduled
 * snapshot, the schedule is voided straight away. Best-effort: a failure here never fails the edit (the job's
 * compare-and-swap publish still refuses the changed draft).
 */
export async function voidStaleSchedule(c: C, site: any) {
  try {
    const [s] = await c.resolve(WEBSITE_MODULE).listWebsiteSchedules({ tenant_id: site.tenant_id, state: "scheduled" }, { take: 1 })
    if (s && (draftRevision(site.draft) !== s.draft_revision || site.theme_id !== s.theme_id)) await voidSchedule(c, s, "scheduled")
  } catch (e: any) {
    c.resolve("logger")?.warn?.(`[sedra] schedule void check failed: ${e?.message ?? e}`)
  }
}

/**
 * website.unpublish: the pending scheduled publish (if any) is voided with reason website_unpublished and audited, so
 * it cannot bring the website back online by itself. The unpublish notification tells the team. Returns its id.
 */
export async function voidScheduleForUnpublish(c: C, tenantId: string): Promise<string | null> {
  const [s] = await c.resolve(WEBSITE_MODULE).listWebsiteSchedules({ tenant_id: tenantId, state: "scheduled" }, { take: 1 })
  if (!s || !(await claim(c, s.id, "scheduled", "void"))) return null
  await c.resolve(WEBSITE_MODULE).updateWebsiteSchedules({ id: s.id, outcome: { reason: "website_unpublished", at: new Date().toISOString() } })
  await auditSchedule(c, tenantId, "website.schedule.void", { schedule_id: s.id }, { reason: "website_unpublished" })
  return s.id
}

export const STUCK_AFTER_MS = 10 * 60e3

/**
 * Runs due schedules (job). Publishes only the approved snapshot: publish() compares the draft's revision and theme in
 * the same read it publishes (compare-and-swap), so an edit made at any moment before that read voids the schedule and
 * nothing is published. Rows left in "publishing" (a crashed run) are failed after 10 minutes and reported.
 */
export async function runDueSchedules(c: C, now = new Date()) {
  const svc = c.resolve(WEBSITE_MODULE)
  const out = { published: 0, void: 0, failed: 0, stuck: 0 }
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const stuck = await pg.raw(`update foulad_website_schedule set state = 'failed', outcome = ?::jsonb, updated_at = now() where state = 'publishing' and updated_at < ? and deleted_at is null returning id, tenant_id`, [JSON.stringify({ reason: "publish_interrupted", at: now.toISOString() }), new Date(now.getTime() - STUCK_AFTER_MS)])
  for (const r of stuck.rows ?? stuck) {
    await notifyOwners(c, r.tenant_id, { title: "Scheduled website change failed", body: "Sedra could not finish the scheduled website change. Open the website editor to check what is live and publish again if needed.", data: { type: "website_schedule", tenant_id: r.tenant_id, schedule_id: r.id, reason: "publish_interrupted" }, severity: "critical" })
    await auditSchedule(c, r.tenant_id, "website.schedule.failed", { schedule_id: r.id }, { reason: "publish_interrupted" })
    out.stuck++
  }
  const due = await svc.listWebsiteSchedules({ state: "scheduled", run_at: { $lte: now } }, { take: 50, order: { run_at: "ASC" } })
  for (const s of due) {
    if (!(await claim(c, s.id, "scheduled", "publishing"))) continue
    try {
      const r = await publish(c, s.tenant_id, `schedule:${s.id}`, s.note ?? `scheduled publish ${s.id}`, true, { revision: s.draft_revision, theme_id: s.theme_id })
      await svc.updateWebsiteSchedules({ id: s.id, state: "published", published_version: r.version, outcome: { reason: "published", at: new Date().toISOString() } })
      await notifyOwners(c, s.tenant_id, { title: "Scheduled website change published", body: `Your website is now live as version ${r.version}. You can roll back from the website history.`, data: { type: "website_schedule", tenant_id: s.tenant_id, schedule_id: s.id, version: r.version } })
      await auditSchedule(c, s.tenant_id, "website.schedule.published", { schedule_id: s.id }, { version: r.version })
      out.published++
    } catch (e: any) {
      const reason = e?.details?.reason ?? e?.code ?? "publish_failed"
      if (reason === "snapshot_changed") {
        if (await voidSchedule(c, s, "publishing")) out.void++
        continue
      }
      if (reason === "website_unpublished") {
        // Taken offline after it was scheduled (a race with website.unpublish): nothing was published.
        if (await claim(c, s.id, "publishing", "void")) {
          await svc.updateWebsiteSchedules({ id: s.id, outcome: { reason, at: new Date().toISOString() } })
          await auditSchedule(c, s.tenant_id, "website.schedule.void", { schedule_id: s.id }, { reason })
          out.void++
        }
        continue
      }
      await svc.updateWebsiteSchedules({ id: s.id, state: "failed", outcome: { reason, at: new Date().toISOString() } })
      await notifyOwners(c, s.tenant_id, { title: "Scheduled website change failed", body: "Sedra could not publish the scheduled website change. Nothing changed on your website. Open the website editor to review it.", data: { type: "website_schedule", tenant_id: s.tenant_id, schedule_id: s.id, reason }, severity: "critical" })
      await auditSchedule(c, s.tenant_id, "website.schedule.failed", { schedule_id: s.id }, { reason })
      out.failed++
    }
  }
  return out
}
