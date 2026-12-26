import { addressUrl, ensureAddress, websiteUrl } from "../website-address"
import { z } from "zod"
import { defineCapability } from "../registry"
import { availabilityView } from "../website-availability"
import { domainView } from "../domain-status"
import { getSite, servingContext, servingFor, publish, unpublish, unpublishPreview, republish, republishPreview, themeOf, updateDraft, instructionsFor, draftRevision, diffDraft, discardDraft, compareDraft, discardChange, discardChangePreview, createPreviewToken, rollback, THEMES, SiteConfig, Section, SECTION_ANIMATIONS, FEATURE_ICONS, validateDraft } from "../website"
import { ASSISTED_BY, isAiAssisted, type AssistedBy } from "../apple-fm/shapes"
import { professionalDraft } from "../website-templates"
import { manifestOf } from "../themes"
import { editingContract } from "../apple-fm/contract"
import { studioContract } from "../website-studio"
import { PREVIEW_PATH, renderPage } from "../website-preview"
import { jwtSecretOf } from "../qa-context"
import { assertStudio, studioEnabled } from "../website-studio-access"
import { cancelSchedule, getSchedule, getTheme, listThemes, schedulePublish, setFavourite } from "../theme-store"
import { FouladError } from "../errors"
import { WEBSITE_MODULE } from "../../../modules/website"

/** Website customization for the app, Agent API and MCP. Publishing is sensitive (human approval for AI). */
/**
 * AI-assisted draft writes (assisted_by on_device or cloud; additive 2026-12-01) are validated in full first
 * (website.validate_draft) and saved as the normalized patch (media ids resolved). Invalid ones are refused with
 * 400 invalid_input, reason draft_validation_failed, and the JSON-pointer issues. Other writes are unchanged.
 */
/**
 * API clients (AI assistants, integrations) are always treated as AI: full validation, recorded as assisted_by
 * "cloud", whatever they declare, so `manual` or `template` cannot skip the checks. People declare it themselves.
 */
export const effectiveAssistedBy = (actor: { type: string }, declared?: AssistedBy | null): AssistedBy | undefined => (actor.type === "api_client" ? "cloud" : declared ?? undefined)

export async function assistedPatch(c: any, tenantId: string, i: { patch: Record<string, unknown>; theme_id?: string; if_revision?: string | null; assisted_by?: AssistedBy | null }, vendorId: string | null = null) {
  if (!isAiAssisted(i.assisted_by)) return i.patch
  const v = await validateDraft(c, tenantId, { patch: i.patch, theme_id: i.theme_id, if_revision: i.if_revision, assisted_by: i.assisted_by }, { vendorId })
  if (!v.valid) throw new FouladError("invalid_input", "The AI draft did not pass validation", { reason: "draft_validation_failed", issues: v.issues })
  return v.normalized_patch as Record<string, unknown>
}
export const changedBy = (ctx: any) => ({ type: ctx.actor.type === "api_client" ? "ai_assistant" : ctx.actor.type, id: ctx.actor.id, name: ctx.actor.name ?? null, channel: ctx.channel })
defineCapability({
  name: "website.get", title: "Get website configuration", description: "Theme, draft configuration (branding, sections, pages, navigation, SEO) with its draft_revision, the published version, and published_state (live, unpublished = taken offline, never_published). Send draft_revision back as if_revision when editing.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true, input: z.object({}).strict(),
  handler: async (ctx) => {
    const s = await ensureAddress(ctx.container, ctx.tenantId!)
    return { theme: themeOf(s.theme_id), draft: s.draft, draft_revision: draftRevision(s.draft, s.theme_id), draft_changed_by: s.draft_changed_by ?? null, has_unpublished_changes: JSON.stringify(s.draft) !== JSON.stringify(s.published), published_version: s.published_version, published_at: s.published_at, address: s.address, address_url: s.address ? addressUrl(s.address) : null, url: await websiteUrl(ctx.container, ctx.tenantId!), ...availabilityView(s) }
  },
})

/**
 * ONE validation outcome for update_draft: the dry run and the handler both use `draftOutcome`, which is exactly what
 * website.validate_draft returns (valid, issues = errors, warnings, normalized_patch, limits, draft_revision).
 */
export async function draftOutcome(ctx: any, i: { patch: Record<string, unknown>; theme_id?: string; if_revision?: string; assisted_by?: AssistedBy }) {
  const assisted = effectiveAssistedBy(ctx.actor, i.assisted_by) ?? "manual"
  return validateDraft(ctx.container, ctx.tenantId!, { patch: i.patch, theme_id: i.theme_id, if_revision: i.if_revision, assisted_by: assisted }, { vendorId: ctx.vendorId })
}

defineCapability({
  name: "website.update_draft", title: "Edit the website draft",
  description: "Updates the website DRAFT in one validated step; nothing is live and nothing is published (publishing is website.publish, an approval a person gives once). AI assistants may change content and presentation directly: announcement, seo, home, pages, branding (colours, fonts, radius, header, motion; merged one level deep so send only what changes), navigation and footer; optional theme_id (only sedra, or the theme the website already has: any other theme is refused with theme_retired). A complete redesign is one call with several keys. The business name, logo, favicon, contact details, opening hours and social links belong to the business profile (business.profile.update) and are refused here for AI (profile_owned_key). Read website.schema first: every section, field, media field, animation, the mandatory rules (errors) and the advisory mobile-first recommendations (warnings), and every validation code. Pass if_revision (from website.get) so a concurrent edit is never overwritten (409 revision_conflict). dry_run returns the same outcome as website.validate_draft: valid, issues (errors), warnings, normalized_patch. A change with issues is refused (400 draft_validation_failed); warnings are saved.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ theme_id: z.string().optional(), patch: z.record(z.string(), z.unknown()), if_revision: z.string().max(32).optional(), assisted_by: z.enum(ASSISTED_BY).optional() }).strict(),
  preview: async (ctx, i) => {
    const v = await draftOutcome(ctx, i)
    // `errors` and `validation` are kept for earlier callers: they restate `issues`, `valid` and `warnings`.
    return { ...v, changes_keys: Object.keys(i.patch), errors: v.valid ? null : v.issues.map((x) => ({ path: x.pointer.replace(/^\//, "").replace(/\//g, "."), message: x.message })), validation: { valid: v.valid, issues: v.issues, warnings: v.warnings } }
  },
  handler: async (ctx, i) => {
    const v = await draftOutcome(ctx, i)
    if (!v.valid) throw new FouladError("invalid_input", "The website change did not pass validation", { reason: "draft_validation_failed", issues: v.issues, warnings: v.warnings })
    const assisted = effectiveAssistedBy(ctx.actor, i.assisted_by)
    const r = await updateDraft(ctx.container, ctx.tenantId!, v.normalized_patch as Record<string, unknown>, i.theme_id, i.if_revision, { ...changedBy(ctx), ...(assisted ? { assisted_by: assisted } : {}) })
    return { theme_id: r.site.theme_id, warnings: r.warnings, validation_warnings: v.warnings, draft_revision: r.revision }
  },
})

defineCapability({
  name: "website.publish", title: "Publish the website",
  description: "Publishes the current draft as a new version visible to customers (an offline website comes back online with it). AI assistants only create an approval request; a person approves it in the Sedra app. Send the draft_revision you compared as if_revision: the request and its approval then publish exactly that draft, and are refused (409 revision_conflict) once it changed (configuration or theme). if_revision needs Website Studio.",
  action: "sensitive", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: z.object({ note: z.string().max(200).optional(), if_revision: z.string().max(32).optional() }).strict(),
  preview: async (ctx, i) => {
    const s = await getSite(ctx.container, ctx.tenantId!)
    if (i.if_revision) await assertStudio(ctx.container, ctx.tenantId!)
    if (i.if_revision && i.if_revision !== draftRevision(s.draft, s.theme_id)) throw new FouladError("conflict", "The website draft changed since you compared it. Compare again.", { reason: "revision_conflict", current_revision: draftRevision(s.draft, s.theme_id) })
    // Additive: publishing an offline website also brings it back online.
    return { next_version: (s.published_version ?? 0) + 1, theme_id: s.theme_id, brings_website_online: !!(s.published && s.unpublished_at) }
  },
  handler: async (ctx, i) => {
    const r = await publish(ctx.container, ctx.tenantId!, `${ctx.actor.type}:${ctx.actor.id}`, i.note, true, undefined, i.if_revision)
    return { published_version: r.version }
  },
})

defineCapability({
  name: "website.unpublish", title: "Take the website offline",
  description: "Takes the published website offline: customers see a short \"temporarily closed\" page and the online store takes no new orders or bookings. The published version, the draft and the version history are kept; website.republish brings back exactly the last published version. A scheduled publish is cancelled. Idempotent. AI assistants only create an approval request; a person approves it in the Sedra app.",
  action: "sensitive", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: z.object({ note: z.string().max(200).optional() }).strict(),
  preview: async (ctx) => unpublishPreview(ctx.container, ctx.tenantId!),
  handler: async (ctx, i) => unpublish(ctx.container, ctx.tenantId!, `${ctx.actor.type}:${ctx.actor.id}`, i.note),
})

defineCapability({
  name: "website.republish", title: "Bring the website back online",
  description: "Brings an offline website back online exactly as it was (the last published version; no new version, the draft is not published). Idempotent. AI assistants only create an approval request; a person approves it in the Sedra app.",
  action: "sensitive", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: z.object({}).strict(),
  preview: async (ctx) => republishPreview(ctx.container, ctx.tenantId!),
  handler: async (ctx) => republish(ctx.container, ctx.tenantId!, `${ctx.actor.type}:${ctx.actor.id}`),
})

defineCapability({
  name: "domains.list", title: "List website domains", description: "The business's custom domains with status, the merchant step (dns_required, verifying, ssl_pending, active, error), step_message and readable errors (en, ar), and the DNS records needed (verification secrets are never returned). Additive: serving (true only when the website is really served through the domain: domain active, website published and online) and serving_blockers (en, ar). The free address sedra.one/<address> is always on and is not listed here.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true, input: z.object({}).strict(),
  handler: async (ctx) => {
    const sctx = await servingContext(ctx.container, ctx.tenantId!)
    return (await ctx.container.resolve(WEBSITE_MODULE).listDomains({ tenant_id: ctx.tenantId, status: { $ne: "removed" } }, { take: 50 }))
    .map((d: any) => { const v = domainView(d); return { ...servingFor(d, sctx), id: d.id, hostname: d.hostname, kind: d.kind, status: d.status, step: v.step, step_message: v.step_message, errors: v.errors, is_primary: d.is_primary, ssl_status: d.ssl_status, last_checked_at: d.last_checked_at, records: instructionsFor(d).records.map((r: any) => ({ type: r.type, name: r.name, purpose: r.purpose, purpose_ar: r.purpose_ar })) } })
  },
})

const FONTS = { latin: ["Figtree", "Inter", "DM Sans", "Playfair Display", "Lora", "Cormorant Garamond", "Montserrat", "Instrument Sans", "Fraunces", "Readex Pro"], arabic: ["Tajawal", "IBM Plex Sans Arabic", "Cairo", "Noto Kufi Arabic", "Amiri", "Readex Pro", "Noto Naskh Arabic"] }

defineCapability({
  name: "website.schema",
  title: "Website design schema",
  description: "Everything needed to design a website without guessing: the JSON schema of the website configuration, every section type with its fields, themes with default design tokens and supported sections, fonts, animations (CSS only, respecting reduced motion), feature icons, and the editing contract (which keys AI may change in the draft, the mandatory rules that are errors, the advisory mobile-first recommendations that are warnings, media fields and every validation code). Read this before a redesign.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: false,
  input: z.object({ part: z.enum(["all", "config", "sections", "themes", "contract", "studio"]).default("all") }).strict(),
  handler: async (_ctx, i) => {
    const js = (x: any) => { const o: any = z.toJSONSchema(x, { target: "draft-2020-12", io: "input" }); delete o.$schema; return o }
    const out: any = {
      format_version: 2,
      notes: ["Localized text is { en, ar }; give both for a bilingual site.", "Images are https URLs, preferably from the media library (media.search, media.import_url).", "Each section accepts optional style { background, align, spacing, width, animation } and anchor.", "branding.motion sets the overall animation level (none, subtle, expressive); visitors who prefer reduced motion never see animations."],
      animations: SECTION_ANIMATIONS, feature_icons: FEATURE_ICONS, fonts: FONTS,
    }
    // Additive per theme (Sedra-Apple Builds 12-15 ignore them): manifest_version, name_ar, tags, limits, variants.
    if (i.part === "all" || i.part === "themes") out.themes = THEMES.map((t) => {
      const m = manifestOf(t.id)
      return m ? { ...t, manifest_version: m.version, name_ar: m.name.ar, description_ar: m.description.ar, tags: m.tags, limits: m.limits, variants: m.variants } : t
    })
    if (i.part === "all" || i.part === "sections") out.sections = js(Section)
    if (i.part === "all" || i.part === "config") out.config = js(SiteConfig)
    // Additive: the AI editing contract (docs/contracts/website-editing.md): keys, mandatory rules, advisory recommendations, codes.
    if (i.part === "all" || i.part === "contract") out.editing_contract = editingContract()
    // Additive (2026-12-02, proposed for Apple Build 17): stable ids, schema paths, tokens, section operations, theme switching.
    if (i.part === "all" || i.part === "studio") out.studio = studioContract()
    return out
  },
})

defineCapability({
  name: "website.preview_link",
  title: "Preview the website draft",
  description: "Creates a private 24-hour link that shows the unpublished draft exactly as customers would see it. Share it with the owner to review before publishing. With theme_id it shows that theme built from the business's real products and categories, without changing the draft; only the Sedra theme or the website's own theme can be previewed (theme_retired otherwise).",
  action: "write", scope: "storefront:read", minRole: "manager", tenantScoped: true,
  input: z.object({ theme_id: z.string().max(40).optional(), theme_version: z.number().int().min(1).optional() }).strict(),
  handler: async (ctx, i) => {
    const t = await createPreviewToken(ctx.container, ctx.tenantId!, { theme_id: i.theme_id, theme_version: i.theme_version })
    const base = (await websiteUrl(ctx.container, ctx.tenantId!)) ?? null
    return { preview_url: base ? `${base.replace(/\/$/, "")}/?preview=${t.preview_token}` : null, expires_at: t.expires_at }
  },
})

defineCapability({
  name: "website.preview_render",
  title: "Render a website page for preview",
  description: "For the Website Studio view: the HTML of one page (home or /pages/{slug}), draft or published, in English or Arabic, exactly as the public storefront renders it. Nothing is changed, published or ordered, and shared preview links stay valid. When the page cannot be rendered, html is null with a reason; use website.preview_link instead.",
  action: "read", scope: "storefront:read", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ source: z.enum(["draft", "published"]).default("draft"), path: z.string().max(90).regex(PREVIEW_PATH).default("/"), locale: z.enum(["en", "ar"]).default("en") }).strict(),
  handler: async (ctx, i) => {
    if (!(await studioEnabled(ctx.container, ctx.tenantId!))) throw new FouladError("forbidden", "Website Studio is not switched on for this business. Use website.preview_link.", { reason: "website_studio_disabled" })
    const s = await getSite(ctx.container, ctx.tenantId!)
    const page = await renderPage({ address: s.address ?? null, published: !!s.published, secret: jwtSecretOf(ctx.container), tenantId: ctx.tenantId!, source: i.source, path: i.path, locale: i.locale })
    return { source: i.source, path: i.path, locale: i.locale, ...page }
  },
})

defineCapability({
  name: "website.versions.list",
  returnsUntrustedContent: true,
  title: "Website version history",
  description: "Published versions of the website (newest first) with who published them and when.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ limit: z.number().int().min(1).max(50).default(20) }).strict(),
  handler: async (ctx, i) => ({ versions: (await ctx.container.resolve(WEBSITE_MODULE).listWebsiteVersions({ tenant_id: ctx.tenantId }, { take: i.limit, order: { version: "DESC" } })).map((v: any) => ({ version: v.version, theme_id: v.theme_id, published_by: v.published_by, note: v.note, published_at: v.created_at })) }),
})

defineCapability({
  name: "website.rollback",
  title: "Restore a previous website version",
  description: "Publishes an earlier version again (as a new version; history is kept). AI assistants only create an approval request.",
  action: "sensitive", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: z.object({ version: z.number().int().min(1) }).strict(),
  preview: async (_ctx, i) => ({ will_restore_version: i.version }),
  handler: async (ctx, i) => ({ published_version: (await rollback(ctx.container, ctx.tenantId!, i.version, `${ctx.actor.type}:${ctx.actor.id}`)).version }),
})

defineCapability({
  name: "website.apply_template",
  title: "Start from a professional design",
  description: "Builds a professional website DRAFT for a theme from the business's real data. New websites use the Sedra theme (ADR 0020); theme_id other than sedra or the website's own current theme is refused with theme_retired (name, categories, products, delivery options, pickup points, enabled payment methods). Nothing is invented. The Sedra theme (the platform default) also applies the industry preset (artwork, accent, section order; pass industry to choose one). mode=switch is a theme switch that keeps all content and changes only the design tokens. Moving a website from a legacy theme to the Sedra theme cannot be reversed except by restoring an earlier published version: tell the merchant this and get their confirmation before switching. Use dry_run to see the proposed draft first; then refine it with website.update_draft. Nothing is published.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ theme_id: z.string().max(40).optional(), keep_colors: z.boolean().default(false), motion: z.enum(["none", "subtle", "expressive"]).optional(), if_revision: z.string().max(32).optional(), industry: z.string().max(40).optional().describe("Sedra theme: the industry preset to use (default: the business industry)"), mode: z.enum(["replace", "switch"]).default("replace").describe("switch keeps all content and changes only design tokens (theme switching)") }).strict(),
  preview: async (ctx, i) => professionalDraft(ctx.container, ctx.tenantId!, i),
  handler: async (ctx, i) => {
    if (i.theme_id && !themeOf(i.theme_id)) throw new FouladError("invalid_input", "Unknown theme")
    const p = await professionalDraft(ctx.container, ctx.tenantId!, i)
    const r = await updateDraft(ctx.container, ctx.tenantId!, p.draft as any, p.theme_id, i.if_revision, changedBy(ctx))
    return { theme_id: p.theme_id, facts_used: p.facts_used, sections: p.draft.home.sections.map((x: any) => x.type), warnings: r.warnings, draft_revision: r.revision }
  },
})

defineCapability({
  name: "website.diff",
  title: "What changed in the draft",
  description: "Before and after: the website draft against the published website (or an earlier published version with against_version). Returns the structural summary (settings changed, home sections added, removed, changed or reordered, pages added, removed or changed) and changes: one entry per change with an id, area (theme, token, setting, section, section_order, page), kind, page (null is home), section_id, before, after, can_discard and a plain-language summary (en, ar). include_config adds both full configurations for rendering side by side. To accept changes, call with the if_revision you reviewed (409 revision_conflict when the draft moved on); accepting writes nothing. To undo one change use website.discard_draft with change_id. Includes who last changed the draft. changes, include_config, against_version and if_revision need Website Studio.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ against_version: z.number().int().min(1).optional(), include_config: z.boolean().optional(), if_revision: z.string().max(32).optional() }).strict(),
  handler: async (ctx, i) => compareDraft(ctx.container, ctx.tenantId!, i),
})

/** One change is undone only against the draft the caller reviewed. */
const needsRevision = (i: { change_id?: string; if_revision?: string }) => {
  if (i.change_id && !i.if_revision) throw new FouladError("invalid_input", "Send the draft_revision you reviewed as if_revision", { reason: "revision_required" })
}

defineCapability({
  name: "website.discard_draft",
  title: "Discard draft changes",
  description: "Throws away unpublished draft changes and goes back to the published website. With change_id (from website.diff) only that one change is undone and every other change stays; if_revision is then required. Nothing is published. With if_revision a draft that moved on is refused (409 revision_conflict). change_id and if_revision need Website Studio. Supports dry_run.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ change_id: z.string().max(200).optional(), if_revision: z.string().max(32).optional() }).strict(),
  preview: async (ctx, i) => {
    needsRevision(i)
    if (i.change_id) return discardChangePreview(ctx.container, ctx.tenantId!, i.change_id, i.if_revision!)
    const s = await getSite(ctx.container, ctx.tenantId!)
    return diffDraft(s.draft, s.published)
  },
  handler: async (ctx, i) => {
    needsRevision(i)
    return i.change_id ? discardChange(ctx.container, ctx.tenantId!, i.change_id, i.if_revision!, changedBy(ctx)) : discardDraft(ctx.container, ctx.tenantId!, changedBy(ctx), i.if_revision)
  },
})

/* ------------------------------------------------------------------ Theme Store v1 (D4) */

defineCapability({
  name: "website.themes.list",
  title: "Browse website themes",
  description: "The theme catalogue (ADR 0020: Sedra is the single theme for new websites; the others are retired and kept only for websites already on them): every theme, with selectable and retired flags, its name (en, ar), layout, modules, colours, fonts, whether it is new, recommended (with reason_code), a favourite of the person, and compatibility with the current draft (unsupported sections, missing modules). Filters: collection, industry, modules (all = every module the theme needs is active; any), favourites. Paged with cursor and limit (at most 50).",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ collection: z.string().max(40).optional(), industry: z.string().max(40).optional(), modules: z.enum(["all", "any"]).optional(), favourites: z.boolean().optional(), cursor: z.string().max(40).optional(), limit: z.number().int().min(1).max(50).default(20) }).strict(),
  handler: async (ctx, i) => listThemes(ctx.container, ctx.tenantId!, ctx.actor.id, i),
})

defineCapability({
  name: "website.themes.get",
  title: "Get a website theme",
  description: "One Theme Store theme (newest version, or the given version): default design tokens, variants, limits, starter section types, released versions, compatibility with the current draft and whether an update is available for the current theme. Only a theme with selectable=true (Sedra, or the website's current theme) can be previewed with website.preview_link or applied with website.apply_template; others are refused with theme_retired.",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ theme_id: z.string().max(40), version: z.number().int().min(1).optional() }).strict(),
  handler: async (ctx, i) => getTheme(ctx.container, ctx.tenantId!, ctx.actor.id, i.theme_id, i.version),
})

defineCapability({
  name: "website.themes.favourite",
  title: "Mark a theme as a favourite",
  description: "Adds or removes a theme from the person's favourites for this business. Idempotent.",
  action: "write", scope: "storefront:read", minRole: "viewer", tenantScoped: true, humanOnly: true,
  input: z.object({ theme_id: z.string().max(40), favourite: z.boolean() }).strict(),
  handler: async (ctx, i) => setFavourite(ctx.container, ctx.tenantId!, ctx.actor.id, i.theme_id, i.favourite),
})

defineCapability({
  name: "website.schedule.get",
  title: "Scheduled website publish",
  description: "The website publish scheduled for later (for example a theme switch at a set time), whether the draft still matches the approved snapshot, and recent schedules with their outcome (published, void because the draft changed, cancelled, failed).",
  action: "read", scope: "storefront:read", minRole: "viewer", tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => getSchedule(ctx.container, ctx.tenantId!),
})

defineCapability({
  name: "website.schedule_publish",
  title: "Schedule the website publish",
  description: "Schedules the current draft, exactly as it is at if_revision, to publish at run_at (5 minutes to 90 days ahead) as a new version. Scheduling is the approval: any later edit to the draft voids it and nothing is published. Rollback works as for any version. AI assistants only create an approval request; a person approves it in the Sedra app.",
  action: "sensitive", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: z.object({ run_at: z.string().datetime({ offset: true }), if_revision: z.string().max(32), note: z.string().max(200).optional() }).strict(),
  preview: async (ctx, i) => {
    const s = await getSite(ctx.container, ctx.tenantId!)
    return { run_at: i.run_at, theme_id: s.theme_id, revision_matches: i.if_revision === draftRevision(s.draft, s.theme_id), diff: diffDraft(s.draft, s.published) }
  },
  handler: async (ctx, i) => schedulePublish(ctx.container, ctx.tenantId!, `${ctx.actor.type}:${ctx.actor.id}`, i),
})

defineCapability({
  name: "website.schedule.cancel",
  title: "Cancel the scheduled website publish",
  description: "Cancels the scheduled website publish before it runs. Nothing on the live website changes.",
  action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true,
  input: z.object({}).strict(),
  handler: async (ctx) => cancelSchedule(ctx.container, ctx.tenantId!, `${ctx.actor.type}:${ctx.actor.id}`),
})
