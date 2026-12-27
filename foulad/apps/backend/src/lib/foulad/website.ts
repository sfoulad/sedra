import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import crypto from "crypto"
import { z } from "zod"
import { WEBSITE_MODULE } from "../../modules/website"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { assertCapacity, deprovision, edgeConfigured, provisionCustomHostname, readCapacity, readCustomHostname, retryValidation, type EdgeHostname } from "./edge"
import { HOST, PLATFORM_DOMAIN, SITES_TARGET, isApex, isPlatformHost, normalizeHostname, registrableDomain, wwwOf } from "./custom-domain-policy"
import { buildInstructions, detectDnsProvider, type ProviderId } from "./domain-instructions"
import { domainView, errorsFromEdge, servingOf, type DomainError, type ServingContext } from "./domain-status"
import { isTestBusiness } from "./test-business"
import { activeModules, entitlementsOf } from "./business-modules"
import { scanUnsafe, type DraftIssue } from "./apple-fm/safety"
import { MANDATORY_LIMIT_CODES, limitIssues, limitsFor, siteLimitIssues, translationWarnings } from "./apple-fm/limits"
import { brandingContrastIssues } from "./apple-fm/contract"
import { designIssues } from "./website-design"
import { studioEnabled } from "./website-studio-access"
import { AI_SITE_KEYS, PROFILE_OWNED_BRANDING_KEYS, PROFILE_OWNED_SITE_KEYS, CampaignOverlayDraft, CopyDraft, accentReadable, isAiAssisted, type AssistedBy, type GenerationTarget } from "./apple-fm/shapes"
import { aiLinkIssues, referenceIssues, resolveMediaIds } from "./apple-fm/resolve"
import { acceptedStrings, at, changedOnly, contentError, contentIssues, ensureLegalLinks, footerGrows, legalFooterFullIssue, legalIssues, REMOVABLE_LEGAL, removedLegalCategories, withoutAccepted } from "./website-content"
import { availabilityView, publishedStateOf } from "./website-availability"
import { LATEST, MANIFESTS, legacyTheme, manifestOf, manifestRender, presetOf, resolveSite, sedraBranding, validateStarterSections, type LegacyTheme, type PublicSite, type SiteOverlay } from "./themes"

/**
 * Merchant websites: configuration-driven (validated sections, no custom code), rendered by the shared storefront.
 * Draft → preview → publish (immutable version) → rollback. Publishing also updates the legacy tenant theme/content
 * fields so today's storefronts reflect it immediately.
 */
type C = any
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex")

/* ------------------------------------------------------------------ schema */

const L = (max: number) => z.object({ en: z.string().max(max).optional(), ar: z.string().max(max).optional() }).strict()
const httpsUrl = z.string().url().max(2000).refine((u) => u.startsWith("https://"), "Only https URLs")
const href = z.string().max(500).refine((h) => /^\/[^\s]*$/.test(h) || /^https:\/\//.test(h) || /^mailto:|^tel:/.test(h), "Use a relative path, https URL, mailto: or tel:")
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const id = z.string().max(60)

/** Shared presentation options for every section (all optional; the renderer has sensible defaults). */
export const SECTION_ANIMATIONS = ["none", "fade", "rise", "zoom", "slide", "stagger"] as const
const SectionStyle = z.object({
  background: z.enum(["default", "surface", "primary", "accent", "gradient", "dark"]).optional(),
  align: z.enum(["start", "center"]).optional(),
  spacing: z.enum(["compact", "normal", "spacious"]).optional(),
  width: z.enum(["contained", "full"]).optional(),
  animation: z.enum(SECTION_ANIMATIONS).optional(),
}).strict()
const sid = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/)
const common = {
  id: sid.optional(), anchor: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(), style: SectionStyle.optional(),
  // Added 2026-12-02 (additive, Website Studio): a hidden section stays in the configuration and is not rendered.
  hidden: z.boolean().optional().describe("true hides the section on the storefront without deleting it"),
}
const sec = <T extends z.ZodRawShape>(type: string, shape: T) => z.object({ type: z.literal(type), ...common, ...shape }).strict()
const Cta = z.object({ label: L(40), href }).strict()
const Img = z.object({ url: httpsUrl, alt: L(200).optional() }).strict()
export const FEATURE_ICONS = ["delivery", "pickup", "payment", "quality", "gift", "leaf", "star", "heart", "clock", "shield", "chat", "location", "coffee", "sparkle"] as const

export const Section = z.discriminatedUnion("type", [
  sec("hero", { title: L(120), subtitle: L(300).optional(), eyebrow: L(60).optional(), image_url: httpsUrl.optional(), image_mobile_url: httpsUrl.optional().describe("Portrait crop shown on phones (Sedra theme); image_url is the wide crop"), image_alt: L(200).optional(), layout: z.enum(["center", "split", "overlay"]).optional(), cta: Cta.optional(), cta_secondary: Cta.optional() }),
  sec("announcement", { text: L(200) }),
  sec("product_collection", { title: L(80).optional(), subtitle: L(200).optional(), category_id: id.optional(), product_ids: z.array(id).max(48).optional(), limit: z.number().int().min(1).max(48).default(12), layout: z.enum(["grid", "carousel"]).optional(), cta: Cta.optional(), filter: z.enum(["in_stock"]).optional().describe("in_stock: show only products with stock available now (read live; the section is hidden when none are)") }),
  sec("service_list", { title: L(80).optional(), service_ids: z.array(id).max(48).optional(), limit: z.number().int().min(1).max(48).default(12) }),
  sec("booking_cta", { title: L(80), text: L(300).optional(), service_id: id.optional() }),
  sec("text", { title: L(120).optional(), body: L(5000) }),
  sec("image_banner", { image_url: httpsUrl, image_mobile_url: httpsUrl.optional().describe("Portrait or square crop shown on phones (Sedra theme)"), alt: L(200).optional(), href: href.optional(), title: L(120).optional(), subtitle: L(200).optional() }),
  sec("locations", { title: L(80).optional() }),
  sec("contact", { title: L(80).optional() }),
  sec("faq", { title: L(80).optional(), items: z.array(z.object({ q: L(200), a: L(2000) }).strict()).max(30) }),
  // Added 2026-11-29 (additive): richer storefront components.
  sec("gallery", { title: L(80).optional(), images: z.array(Img).min(1).max(24), layout: z.enum(["grid", "masonry", "carousel"]).optional() }),
  sec("features", { title: L(80).optional(), items: z.array(z.object({ icon: z.enum(FEATURE_ICONS).optional(), title: L(80), text: L(300).optional() }).strict()).min(1).max(12) }),
  sec("split", { title: L(120), text: L(1500).optional(), image_url: httpsUrl, image_alt: L(200).optional(), image_side: z.enum(["start", "end"]).optional(), cta: Cta.optional() }),
  sec("category_grid", { title: L(80).optional(), category_ids: z.array(id).max(24).optional(), limit: z.number().int().min(1).max(24).default(8) }),
  sec("testimonials", { title: L(80).optional(), items: z.array(z.object({ quote: L(600), author: L(80) }).strict()).min(1).max(12) }),
  sec("cta_band", { title: L(120), text: L(300).optional(), cta: Cta }),
])
export type SectionT = z.infer<typeof Section>

const NavItem = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(), label: L(40), href }).strict()
export const SiteConfig = z.object({
  branding: z.object({
    store_name: L(80), logo_url: httpsUrl.nullable().optional(), favicon_url: httpsUrl.nullable().optional(),
    colors: z.object({ primary: hex, accent: hex, background: hex, surface: hex, text: hex, muted: hex }).strict(),
    radius: z.string().regex(/^\d{1,2}px$/).default("8px"), font_latin: z.string().max(40).default("Figtree"), font_arabic: z.string().max(40).default("Tajawal"),
    // Added 2026-11-29 (additive): design tokens for professional storefronts.
    heading_font: z.string().max(40).optional(),
    gradient: z.object({ from: hex, to: hex, angle: z.number().int().min(0).max(360).default(135) }).strict().optional(),
    button_style: z.enum(["rounded", "pill", "square"]).optional(),
    type_scale: z.enum(["compact", "comfortable", "large"]).optional(),
    motion: z.enum(["none", "subtle", "expressive"]).optional(),
    header: z.object({ style: z.enum(["solid", "light", "transparent"]).optional(), sticky: z.boolean().optional(), centered: z.boolean().optional() }).strict().optional(),
    // Added 2026-12-02 (additive, Website Studio tokens): section rhythm, and the artwork set of the Sedra theme.
    spacing: z.enum(["compact", "comfortable", "spacious"]).optional().describe("Gap between sections (Sedra theme)"),
    art: z.enum(["retail", "cafe", "beauty", "services", "fashion"]).optional().describe("Artwork set for the hero, product placeholders and empty states (Sedra theme)"),
    // Added 2026-12-02 (additive, optional): colour appearance and the logo for dark surfaces. Absent = light (the earlier automatic dark palette is gone).
    appearance: z.enum(["light", "dark", "system"]).optional().describe("Colour appearance of the storefront. Absent means light. system follows the shopper's device setting; dark is always dark. There is no shopper-facing toggle."),
    logo_dark: httpsUrl.nullable().optional().describe("Logo for dark surfaces (media library URL, same shape as logo_url). Used when the storefront is dark; without it the regular logo is shown on a light plate"),
  }).strict(),
  announcement: L(200).nullable().optional(),
  seo: z.object({ title: L(70).optional(), description: L(160).optional(), image_url: httpsUrl.optional() }).strict().default({}),
  contact: z.object({ email: z.string().email().optional(), phone: z.string().max(40).optional(), whatsapp: z.string().max(40).optional(), address: L(300).optional(), opening_hours: L(500).optional() }).strict().default({}),
  social: z.array(z.object({ network: z.enum(["instagram", "x", "facebook", "tiktok", "snapchat", "youtube", "linkedin", "whatsapp"]), url: httpsUrl }).strict()).max(10).default([]),
  navigation: z.object({ header: z.array(NavItem).max(12).default([]), footer: z.array(NavItem).max(20).default([]) }).strict().default({ header: [], footer: [] }),
  footer: z.object({ text: L(300).optional(), show_locations: z.boolean().default(true) }).strict().default({ show_locations: true }),
  // Added 2026-12-02 (additive, optional): how the storefront treats products that cannot be bought now. Absent = show (the earlier behaviour).
  catalog: z.object({ unavailable_products: z.enum(["hide", "end", "show"]).optional().describe("hide: sold-out products are left out of listings, search, rails and recommendations. end: they are listed after available ones everywhere. show (default when absent): the earlier behaviour (available first in listings, merchant order in hand-picked collections). A direct product URL always works and shows the sold-out state; checkout always refuses unavailable stock.") }).strict().optional(),
  home: z.object({ sections: z.array(Section).max(30) }).strict(),
  pages: z.array(z.object({ slug: z.string().regex(/^[a-z0-9-]{1,60}$/), title: L(80), sections: z.array(Section).max(30), seo: z.object({ title: L(70).optional(), description: L(160).optional() }).strict().optional() }).strict()).max(30).default([]),
}).strict()
export type SiteConfigT = z.infer<typeof SiteConfig>

/* ------------------------------------------------------------------ themes */

export type Theme = LegacyTheme
const ALL = ["hero", "announcement", "product_collection", "service_list", "booking_cta", "text", "image_banner", "locations", "contact", "faq", "gallery", "features", "split", "category_grid", "testimonials", "cta_band"]
/**
 * Themes come from the theme manifests (themes/manifests/<id>/<version>.json), projected onto the legacy theme object
 * that Sedra-Apple decodes. The seven original themes are version 1 manifests with identical values.
 */
export const THEMES: Theme[] = LATEST.map(legacyTheme)
// Every starter section must be a valid section, and every theme may only list known section types (boot check).
validateStarterSections(MANIFESTS, Section)
for (const t of THEMES) for (const s of t.sections) if (!ALL.includes(s)) throw new Error(`Theme ${t.id} lists an unknown section type "${s}"`)
/** The theme every new website starts from. */
export const DEFAULT_THEME_ID = "sedra"
export const themeOf = (id: string) => THEMES.find((t) => t.id === id)

/**
 * ADR 0020 (single Sedra theme): a website may choose the Sedra theme, or keep the theme it already has. Any other
 * theme is retired for choosing: refused as a switch, a draft theme, an applied template or a theme preview.
 * History is not a choice: rollback, restore and publishing a site on its own theme never go through this check.
 */
export const isThemeSelectable = (site: { theme_id?: string | null } | null | undefined, themeId: string) => themeId === DEFAULT_THEME_ID || themeId === site?.theme_id
export function assertThemeSelectable(site: { theme_id?: string | null } | null | undefined, themeId: string) {
  if (!isThemeSelectable(site, themeId)) throw new FouladError("conflict", `The "${themeId}" theme is retired for new choices. New websites use the Sedra theme; a website already on another theme keeps it.`, { reason: "theme_retired", theme_id: themeId, selectable_theme_ids: [...new Set([DEFAULT_THEME_ID, site?.theme_id].filter(Boolean))] })
}
const SECTION_MODULE: Record<string, string> = { product_collection: "commerce.physical", service_list: "reservations", booking_cta: "reservations" }

function defaultConfig(t: any, theme: Theme): SiteConfigT {
  const name = t.theme?.logo_text ?? { en: t.name }
  const c = t.content ?? {}
  const sections: SectionT[] = [{ type: "hero", title: c.hero_title ?? { en: t.name }, subtitle: c.hero_subtitle } as any]
  if (theme.modules.includes("commerce.physical")) sections.push({ type: "product_collection", limit: 12 } as any)
  if (theme.modules.includes("reservations")) sections.push({ type: "service_list", limit: 12 } as any, { type: "booking_cta", title: { en: "Book an appointment", ar: "احجز موعدًا" } } as any)
  sections.push({ type: "contact" } as any)
  // The Sedra theme brings its own tokens (neutral base, the industry accent and artwork); the draft builder
  // (website-templates.ts) fills the rest from the business's real data.
  if (theme.id === DEFAULT_THEME_ID) {
    const b = sedraBranding(presetOf(t.industry))
    return SiteConfig.parse({ branding: { store_name: name, ...b }, announcement: c.announcement ?? null, seo: c.seo_description ? { description: c.seo_description } : {}, home: { sections } })
  }
  return SiteConfig.parse({
    branding: { store_name: name, colors: { ...theme.defaults.colors, ...(t.theme?.colors ?? {}) }, radius: t.theme?.radius ?? theme.defaults.radius, font_latin: theme.defaults.font_latin, font_arabic: theme.defaults.font_arabic },
    announcement: c.announcement ?? null, seo: c.seo_description ? { description: c.seo_description } : {}, home: { sections },
  })
}

/* ------------------------------------------------------------------ site operations */

/**
 * Replaces the website's JSON configuration columns. The module's update merges JSON objects (removed keys would
 * survive), so draft and published configurations are written as whole documents.
 */
const JSON_COLS = new Set(["draft", "published", "draft_changed_by"])
export async function writeSiteJson(c: C, siteId: string, cols: { draft?: unknown; published?: unknown }, rest: Record<string, unknown> = {}, expectedDraft?: unknown) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  // Compare and swap: a revision checked a moment ago is not enough when two edits are saved at the same time.
  if (expectedDraft !== undefined && cols.draft !== undefined) {
    const r = await pg.raw(`update foulad_website set draft = ?::jsonb, updated_at = now() where id = ? and draft = ?::jsonb`, [JSON.stringify(cols.draft), siteId, JSON.stringify(expectedDraft)])
    if (r.rowCount === 0) {
      const [now] = await c.resolve(WEBSITE_MODULE).listWebsites({ id: siteId }, { take: 1 })
      throw new FouladError("conflict", "The website draft changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: draftRevision(now?.draft) })
    }
  }
  const json: Record<string, unknown> = expectedDraft !== undefined ? { published: cols.published } : { ...cols }
  if ("draft_changed_by" in rest) { json.draft_changed_by = rest.draft_changed_by; delete rest.draft_changed_by }
  for (const [k, v] of Object.entries(json)) if (v !== undefined && JSON_COLS.has(k)) await pg.raw(`update foulad_website set "${k}" = ?::jsonb, updated_at = now() where id = ?`, [v === null ? null : JSON.stringify(v), siteId])
  if (Object.keys(rest).length) await c.resolve(WEBSITE_MODULE).updateWebsites({ id: siteId, ...rest })
  const [site] = await c.resolve(WEBSITE_MODULE).listWebsites({ id: siteId }, { take: 1 })
  // A scheduled publish approved one frozen draft: editing the draft (or its theme) voids it now, not at run time.
  if (cols.draft !== undefined || "theme_id" in rest) await require("./theme-store").voidStaleSchedule(c, site)
  // A publish approval is bound to the draft it was proposed for: editing the draft invalidates it (WS-02).
  if (cols.draft !== undefined) await voidStalePublishApprovals(c, site)
  return site
}



/** Pending website.publish approvals whose bound revision is no longer the draft's revision expire at once (never approvable). Best effort: execution still refuses. */
export async function voidStalePublishApprovals(c: C, site: any) {
  try {
    const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    await pg.raw(`update foulad_approval_request set status = 'expired', result = ?::jsonb, updated_at = now() where tenant_id = ? and capability = 'website.publish' and status = 'pending' and deleted_at is null and coalesce(input->>'if_revision', '') <> ?`, [JSON.stringify({ reason: "draft_changed", at: new Date().toISOString() }), site.tenant_id, draftRevision(site.draft)])
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] publish approval void check failed: ${e?.message ?? e}`) } catch { /* best effort */ }
  }
}

export async function getSite(c: C, tenantId: string) {
  const svc = c.resolve(WEBSITE_MODULE)
  const [site] = await svc.listWebsites({ tenant_id: tenantId }, { take: 1 })
  if (site) return site
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const mods = await activeModules(c, tenantId)
  // The Sedra theme is the platform default (2026-12-02); every other theme stays available in the Theme Store.
  const theme = themeOf(DEFAULT_THEME_ID)!
  return svc.createWebsites({ tenant_id: tenantId, theme_id: theme.id, theme_version: theme.version, draft: defaultConfig(t, theme) })
}

export function checkCompat(theme: Theme, cfg: SiteConfigT, active: Set<string>) {
  const problems: string[] = []
  const all = [...cfg.home.sections, ...cfg.pages.flatMap((p) => p.sections)]
  for (const s of all) {
    if (!theme.sections.includes(s.type)) problems.push(`The ${theme.name} theme does not support "${s.type}" sections`)
    const m = SECTION_MODULE[s.type]
    if (m && !active.has(m)) problems.push(`"${s.type}" needs the ${m} module to be active`)
  }
  const slugs = cfg.pages.map((p) => p.slug)
  if (new Set(slugs).size !== slugs.length) problems.push("Page slugs must be unique")
  return problems
}

/** Short fingerprint of a draft: clients send it back as if_revision so concurrent edits never overwrite each other. */
export const draftRevision = (draft: unknown) => sha(JSON.stringify(draft ?? null)).slice(0, 16)
/** Full SHA-256 of the draft (the 64-bit revision is the short form): a publish approval records both. */
export const draftContentHash = (draft: unknown) => sha(JSON.stringify(draft ?? null))

/** Replaces the draft (partial top-level keys allowed: { branding }, { home }, { pages } …). Validated; never published. */
/** Every section and navigation item gets a stable id (kept across edits) so editors can reorder and delete safely. */
export function withIds(cfg: SiteConfigT): SiteConfigT {
  const nid = (p: string) => `${p}_${crypto.randomBytes(5).toString("hex")}`
  const used = new Set<string>()
  const fix = (x: any, p: string) => { if (!x.id || used.has(x.id)) x.id = nid(p); used.add(x.id); return x }
  cfg.home.sections.forEach((x) => fix(x, "sec"))
  cfg.pages.forEach((pg) => pg.sections.forEach((x) => fix(x, "sec")))
  cfg.navigation.header.forEach((x) => fix(x, "nav"))
  cfg.navigation.footer.forEach((x) => fix(x, "nav"))
  return cfg
}
/** Validation issues with JSON-pointer paths (for example /home/sections/2/title/en). */
export const issuesOf = (err: z.ZodError) => err.issues.slice(0, 50).map((x) => ({ pointer: "/" + x.path.map(String).join("/"), message: x.message, code: x.code }))

/** `assisted_by` (additive, 2026-12-01): "on_device" | "cloud" | "template" | "manual" when AI or a template helped. */
export type ChangedBy = { type: string; id: string; name?: string | null; channel?: string | null; assisted_by?: AssistedBy | null }

/** Categories of published notices a person deliberately removed from the draft (kept until the draft is published or discarded). */
const confirmedRemovals = (site: any): string[] => (Array.isArray(site?.draft_changed_by?.legal_removal_confirmed) ? site.draft_changed_by.legal_removal_confirmed : [])

/** Who made a capability's draft change. */
export const changedBy = (ctx: any) => ({ type: ctx.actor.type === "api_client" ? "ai_assistant" : ctx.actor.type, id: ctx.actor.id, name: ctx.actor.name ?? null, channel: ctx.channel })

export async function updateDraft(c: C, tenantId: string, patch: Record<string, unknown>, themeId?: string, ifRevision?: string | null, changedBy?: ChangedBy, opts: { confirmLegalRemoval?: boolean } = {}) {
  // Without if_revision a caller accepts being applied to the latest draft: if another edit is saved in between, merge
  // again on top of it, so edits to other keys are never silently lost.
  for (let attempt = 1; ; attempt++) {
    try {
      return await saveDraft(c, tenantId, patch, themeId, ifRevision, changedBy, opts)
    } catch (e: any) {
      if (ifRevision || e?.details?.reason !== "revision_conflict" || attempt >= 8) throw e
    }
  }
}

async function saveDraft(c: C, tenantId: string, patch: Record<string, unknown>, themeId?: string, ifRevision?: string | null, changedBy?: ChangedBy, opts: { confirmLegalRemoval?: boolean } = {}) {
  const site = await getSite(c, tenantId)
  if (ifRevision && ifRevision !== draftRevision(site.draft)) throw new FouladError("conflict", "The website draft changed since you read it. Read it again and reapply your change.", { reason: "revision_conflict", current_revision: draftRevision(site.draft) })
  const theme = themeOf(themeId ?? site.theme_id)
  if (!theme) throw new FouladError("invalid_input", "Unknown theme")
  if (themeId) assertThemeSelectable(site, themeId)
  const merged = SiteConfig.safeParse({ ...site.draft, ...patch })
  if (!merged.success) throw new FouladError("invalid_input", "Invalid website configuration", { ...(z.treeifyError(merged.error) as any), issues: issuesOf(merged.error) })
  const automated = changedBy?.type === "ai_assistant" || changedBy?.type === "api_client" || isAiAssisted(changedBy?.assisted_by)
  // The platform's terms and privacy links are part of every draft (WS-05): added here, after the content rules ran on what was written.
  const issues = await contentIssues(c, tenantId, merged.data, [site.draft, site.published], { automated })
  // A person may deliberately remove a published shipping or legal page (explicit confirmation); an assistant never.
  const confirmed = [...(!automated && opts.confirmLegalRemoval ? REMOVABLE_LEGAL : []), ...confirmedRemovals(site)]
  issues.push(...legalIssues(merged.data, site.published, { automated, current: site.draft, confirmed }))
  // The footer limit applies to a write that makes the footer longer or adds links, not to one that leaves existing links as they are.
  if (footerGrows(site.draft, merged.data) && ensureLegalLinks(JSON.parse(JSON.stringify(merged.data))).full) issues.push(legalFooterFullIssue())
  if (issues.length) throw contentError(issues)
  ensureLegalLinks(merged.data)
  withIds(merged.data)
  const removed = removedLegalCategories(merged.data, site.published).filter((x) => confirmed.includes(x))
  const problems = checkCompat(theme, merged.data, await activeModules(c, tenantId))
  const updated = await writeSiteJson(c, site.id, { draft: merged.data }, { ...(themeId ? { theme_id: theme.id, theme_version: theme.version } : {}), ...(changedBy ? { draft_changed_by: { ...changedBy, at: new Date().toISOString(), ...(removed.length ? { legal_removal_confirmed: removed } : {}) } } : {}) }, site.draft)
  return { site: updated, warnings: problems, revision: draftRevision(updated.draft) }
}

/** Optional preview of another theme: the draft rendered as that theme's starter with the business's real data. */
export type PreviewParams = { theme_id?: string; theme_version?: number }

export async function createPreviewToken(c: C, tenantId: string, params: PreviewParams = {}) {
  const site = await getSite(c, tenantId)
  if (params.theme_id && !manifestOf(params.theme_id, params.theme_version ?? null)) throw new FouladError("not_found", "Theme not found", { reason: "theme_not_found" })
  if (params.theme_id) assertThemeSelectable(site, params.theme_id)
  const token = crypto.randomBytes(24).toString("base64url")
  const expires = new Date(Date.now() + 24 * 3600 * 1000)
  const preview_params = params.theme_id ? { theme_id: params.theme_id, ...(params.theme_version ? { theme_version: params.theme_version } : {}) } : null
  // Writes only the token columns: the draft, its revision and the published site are never touched by a preview.
  await c.resolve(WEBSITE_MODULE).updateWebsites({ id: site.id, preview_token_hash: sha(token), preview_expires_at: expires, preview_params })
  return { preview_token: token, expires_at: expires.toISOString(), how_to_use: "GET /store/sedra/site?preview=<token> (with the storefront's publishable key) returns the draft", ...(preview_params ? { theme_id: preview_params.theme_id } : {}) }
}

function syncLegacy(cfg: SiteConfigT, theme: Theme) {
  const hero = cfg.home.sections.find((s) => s.type === "hero") as any
  return {
    theme: { colors: cfg.branding.colors, radius: cfg.branding.radius, font_latin: cfg.branding.font_latin, font_arabic: cfg.branding.font_arabic, logo_text: cfg.branding.store_name, layout: theme.layout, logo_url: cfg.branding.logo_url ?? null },
    content: { announcement: cfg.announcement ?? null, hero_title: hero?.title ?? null, hero_subtitle: hero?.subtitle ?? null, seo_description: cfg.seo?.description ?? null },
  }
}

/** Publishes the current draft as a new immutable version. Refuses incompatible sections. */
/**
 * `expected` (scheduled publishing): compare-and-swap. The draft is published only if it is exactly the approved
 * snapshot (same revision and theme) in the very read that is published; otherwise 409 snapshot_changed and nothing is
 * published. Later edits stay in the draft.
 */
/** Plan checks for putting the website in front of customers (publish, rollback and republish). */
async function assertPublishAllowed(c: C, tenantId: string, site: any) {
  const ent = await entitlementsOf(c, tenantId)
  if (ent.features.website_publishing !== true) throw new FouladError("forbidden", "Website publishing is not included in this business's plan", { feature: "website_publishing" })
  // limits.stores: storefronts per business (one website per business today). Unset/null = unlimited.
  const stores = ent.limits.stores
  if (typeof stores === "number" && stores < 1) throw new FouladError("forbidden", "Your plan's storefront limit is reached", { reason: "plan_limit_reached", limit_key: "limits.stores", limit: stores, used: site.published_version ? 1 : 0, plan: ent.plan?.code ?? null })
}

/**
 * A person's publish (or rollback) while the website is offline (website.unpublish) also brings it back online:
 * publishing always means "show this to customers". A scheduled publish never does: it is refused (409
 * website_unpublished) and the job voids the schedule, so an offline website only comes back by a person's decision.
 */
export async function publish(c: C, tenantId: string, actor: string, note?: string, entCheck = true, expected?: { revision: string; theme_id: string; content_sha256?: string; approval?: boolean }, trusted: unknown[] = []) {
  const site = await getSite(c, tenantId)
  if (expected && (draftRevision(site.draft) !== expected.revision || site.theme_id !== expected.theme_id || (expected.content_sha256 && draftContentHash(site.draft) !== expected.content_sha256))) {
    throw new FouladError("conflict", expected.approval ? "The website draft changed after this publish was approved. Nothing was published: review the current draft and approve a new publish." : "The website draft changed after the publish was scheduled; nothing was published", { reason: "snapshot_changed", current_revision: draftRevision(site.draft) })
  }
  // An approved publish (a person at the screen) may bring an offline website back; only a scheduled publish may not.
  if (expected && !expected.approval && site.published && site.unpublished_at) {
    throw new FouladError("conflict", "The website was taken offline after the publish was scheduled; nothing was published", { reason: "website_unpublished" })
  }
  const theme = themeOf(site.theme_id)!
  if (entCheck) await assertPublishAllowed(c, tenantId, site)
  const cfg = SiteConfig.parse(site.draft)
  const problems = checkCompat(theme, cfg, await activeModules(c, tenantId))
  if (problems.length) throw new FouladError("conflict", "The draft cannot be published", { problems })
  // A draft stored before these rules, or written by any other path, is held to them too.
  await assertPublishSafeguards(c, tenantId, site, cfg, trusted, { fromDraft: true })
  // Mandatory legal links are added to configurations that predate the rule (the draft follows, so draft and published stay equal).
  if (ensureLegalLinks(cfg).added.length) await writeSiteJson(c, site.id, { draft: cfg })
  const svc = c.resolve(WEBSITE_MODULE)
  const version = (site.published_version ?? 0) + 1
  await svc.createWebsiteVersions({ tenant_id: tenantId, version, theme_id: theme.id, theme_version: theme.version, config: cfg, published_by: actor, note: note ?? null })
  const updated = await writeSiteJson(c, site.id, { published: cfg }, { published_version: version, published_at: new Date(), ...(site.unpublished_at ? { unpublished_at: null, unpublished_by: null } : {}) })
  const legacy = syncLegacy(cfg, theme)
  const tenants = c.resolve(TENANT_MODULE)
  const t = await tenants.retrieveTenant(tenantId)
  await tenants.updateTenants({ id: tenantId, theme: { ...(t.theme ?? {}), ...legacy.theme }, content: { ...(t.content ?? {}), ...legacy.content } })
  return { site: updated, version }
}

/**
 * The same safeguards for everything that goes live (publish, rollback, scheduled publish, republish): the one content rule
 * set (safety scan, links, approved fonts, library-only images, readable colours) plus the legal notices. Refuses with 409
 * conflict, details.reason draft_validation_failed (the shape of every website refusal).
 * `trusted`: further configurations whose content is already accepted (for a rollback, the old version being restored);
 * what is already on the published site is always accepted.
 */
export async function assertPublishSafeguards(c: C, tenantId: string, site: any, cfg: any, trusted: unknown[] = [], o: { rescanText?: boolean; fromDraft?: boolean } = {}) {
  // The platform links are added at publish, so the legal rules judge the configuration as it will go live.
  const probe = JSON.parse(JSON.stringify(cfg))
  const full = ensureLegalLinks(probe).full
  const issues = [...(await contentIssues(c, tenantId, cfg, [site.published, ...trusted], o)), ...legalIssues(cfg, site.published, { confirmed: o.fromDraft ? confirmedRemovals(site) : [] })]
  if (full) issues.push(legalFooterFullIssue())
  if (issues.length) throw contentError(issues, "conflict")
}

export async function rollback(c: C, tenantId: string, version: number, actor: string) {
  const svc = c.resolve(WEBSITE_MODULE)
  const [v] = await svc.listWebsiteVersions({ tenant_id: tenantId, version }, { take: 1 })
  if (!v) throw new FouladError("not_found", "Version not found")
  const site = await getSite(c, tenantId)
  // Validate the old version BEFORE it overwrites the draft: a refusal leaves the merchant's draft untouched.
  const old = SiteConfig.parse(v.config)
  await assertPublishSafeguards(c, tenantId, site, old, [old], { rescanText: true })
  await writeSiteJson(c, site.id, { draft: v.config }, { theme_id: v.theme_id, theme_version: v.theme_version })
  return publish(c, tenantId, actor, `rollback to version ${version}`, true, undefined, [old])
}

/* ------------------------------------------------------------------ availability: unpublish and republish */

export type AvailabilityResult = ReturnType<typeof availabilityView> & { published_version: number; changed: boolean; voided_schedule_id?: string | null }

async function notifyTeam(c: C, tenantId: string, input: { title: string; body: string; data: Record<string, any>; severity?: any }) {
  try {
    const { notifyUsers } = require("./push")
    const team = await c.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user", role: ["owner", "manager"] }, { take: 20 })
    await notifyUsers(c, team.map((m: any) => m.actor_id), input)
  } catch (e: any) {
    c.resolve("logger")?.warn?.(`[sedra] website status notification failed: ${e?.message ?? e}`)
  }
}

/** What website.unpublish would do (dry run and approval preview): nothing is written. */
export async function unpublishPreview(c: C, tenantId: string) {
  const site = await getSite(c, tenantId)
  const [sch] = await c.resolve(WEBSITE_MODULE).listWebsiteSchedules({ tenant_id: tenantId, state: "scheduled" }, { take: 1 })
  return {
    ...availabilityView(site), published_version: site.published_version ?? 0, can_unpublish: publishedStateOf(site) === "live",
    will_void_schedule_id: publishedStateOf(site) === "live" ? sch?.id ?? null : null,
    keeps: ["published_version", "draft", "versions"], checkout: "closed_while_unpublished",
  }
}

/**
 * Takes the published website offline. Kept as they are: the published configuration and its version, the draft and
 * the version history. A pending scheduled publish is voided (reason website_unpublished) so it cannot bring the
 * website back by itself. Idempotent: an offline website stays offline (changed: false). Atomic: one conditional
 * update, so two concurrent requests change it once.
 */
export async function unpublish(c: C, tenantId: string, actor: string, note?: string | null): Promise<AvailabilityResult> {
  const site = await getSite(c, tenantId)
  if (!site.published) throw new FouladError("conflict", "The website was never published; there is nothing to take offline", { reason: "never_published" })
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(`update foulad_website set unpublished_at = now(), unpublished_by = ?, updated_at = now() where id = ? and unpublished_at is null and published is not null and deleted_at is null returning id`, [actor, site.id])
  const changed = (r.rows ?? r).length > 0
  const [now] = await c.resolve(WEBSITE_MODULE).listWebsites({ id: site.id }, { take: 1 })
  if (!changed) return { ...availabilityView(now), published_version: now.published_version, changed: false, voided_schedule_id: null }
  const voided = await require("./theme-store").voidScheduleForUnpublish(c, tenantId)
  await notifyTeam(c, tenantId, {
    title: "Website taken offline",
    body: `Your website is offline: customers see a "temporarily closed" page and cannot place orders online. Version ${now.published_version} and your draft are kept; bring the website back from the website editor.${voided ? " The scheduled website change was cancelled." : ""}`,
    data: { type: "website_status", tenant_id: tenantId, event: "unpublished", version: now.published_version, ...(voided ? { schedule_id: voided } : {}), ...(note ? { note: String(note).slice(0, 200) } : {}) },
    severity: "warning",
  })
  return { ...availabilityView(now), published_version: now.published_version, changed: true, voided_schedule_id: voided ?? null }
}

/** What website.republish would do (dry run and approval preview): nothing is written. */
export async function republishPreview(c: C, tenantId: string) {
  const site = await getSite(c, tenantId)
  return { ...availabilityView(site), published_version: site.published_version ?? 0, can_republish: publishedStateOf(site) === "unpublished", restores_version: site.published ? site.published_version : null }
}

/**
 * Brings an offline website back exactly as it was: the last published version (no new version; the draft is not
 * published). Same plan checks as publishing. Idempotent: a live website stays live (changed: false).
 */
export async function republish(c: C, tenantId: string, actor: string): Promise<AvailabilityResult> {
  const site = await getSite(c, tenantId)
  if (!site.published) throw new FouladError("conflict", "The website was never published; publish it instead", { reason: "never_published" })
  if (site.unpublished_at) await assertPublishAllowed(c, tenantId, site)
  // The configuration that comes back online is checked like any publish (legacy content cannot return unchecked).
  if (site.unpublished_at) await assertPublishSafeguards(c, tenantId, site, SiteConfig.parse(site.published))
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await pg.raw(`update foulad_website set unpublished_at = null, unpublished_by = null, updated_at = now() where id = ? and unpublished_at is not null and deleted_at is null returning id`, [site.id])
  const changed = (r.rows ?? r).length > 0
  const [now] = await c.resolve(WEBSITE_MODULE).listWebsites({ id: site.id }, { take: 1 })
  if (changed) {
    await notifyTeam(c, tenantId, {
      title: "Website back online",
      body: `Your website is live again as version ${now.published_version}. Customers can place orders.`,
      data: { type: "website_status", tenant_id: tenantId, event: "republished", version: now.published_version, by: actor.split(":")[0] },
    })
  }
  return { ...availabilityView(now), published_version: now.published_version, changed }
}

/** The theme part of the store payload: legacy fields, plus the manifest's render subset (additive). */
function themePayload(theme: Theme, version?: number | null) {
  const m = manifestOf(theme.id, version ?? theme.version) ?? manifestOf(theme.id)
  return { id: theme.id, version: theme.version, layout: theme.layout, ...(m ? { manifest: manifestRender(m) } : {}) }
}

/** Public, customer-safe configuration (published, or draft with a valid preview token), through the site resolver. */
export async function publicSite(c: C, tenantId: string, previewToken?: string, overlay: SiteOverlay | null = null) {
  const site = await getSite(c, tenantId)
  const theme = themeOf(site.theme_id)!
  let base: PublicSite
  // A signed QA storefront link (qa-link.ts) sent as the preview: valid only for the flagged test business it names. It shows the
  // published site when there is one, else the draft (like a preview). Never honoured for any other business.
  const qaLink = typeof previewToken === "string" && previewToken.startsWith("qa_")
  if (qaLink) {
    const qaT = await (require("./qa-context") as typeof import("./qa-context")).qaLinkBusiness(c, previewToken)
    if (!qaT || qaT.id !== tenantId) throw new FouladError("unauthenticated", "Invalid or expired preview token")
  }
  // Website Studio render token (website-preview.ts): this business's draft, for two minutes.
  const render = typeof previewToken === "string" && previewToken.startsWith("rp_") && (require("./website-preview") as typeof import("./website-preview")).verifyRenderToken((require("./qa-context") as typeof import("./qa-context")).jwtSecretOf(c), tenantId, previewToken)
  if (previewToken && !(qaLink && site.published && !site.unpublished_at)) {
    const ok = qaLink || render || (site.preview_token_hash && site.preview_expires_at && new Date(site.preview_expires_at) > new Date() && crypto.timingSafeEqual(Buffer.from(sha(previewToken!)), Buffer.from(site.preview_token_hash)))
    if (!ok) throw new FouladError("unauthenticated", "Invalid or expired preview token")
    const pp = (render ? null : site.preview_params) as PreviewParams | null
    // A token created before ADR 0020 may name a retired theme: it falls back to previewing the draft.
    const other = pp?.theme_id && isThemeSelectable(site, pp.theme_id) ? themeOf(pp.theme_id) : null
    if (other) {
      // Preview of another theme: its starter built from the business's real data, rendered without writing anything.
      const { professionalDraft } = require("./website-templates")
      const p = await professionalDraft(c, tenantId, { theme_id: other.id })
      base = { mode: "preview", theme: themePayload(other, pp!.theme_version), config: p.draft, preview_theme_id: other.id }
    } else base = { mode: "preview", theme: themePayload(theme, site.theme_version), config: site.draft }
  } else if (!site.published) base = { mode: "unpublished", theme: themePayload(theme, site.theme_version), config: null }
  else if (site.unpublished_at) {
    // Taken offline (website.unpublish): no configuration and no campaign. `published_state` tells the storefront to
    // show its "temporarily closed" page (503); `unavailable` carries only what that page shows (the business's name,
    // logo and public contact details from the published version). Absent on every other payload.
    // The business profile (#136) wins where it has a value; the published version's own values are the fallback.
    const cfg: any = site.published
    let pub: any = null
    try { pub = await require("./business-profile").publicProfile(c, tenantId, cfg ?? null) } catch (e) {
      try { c.resolve("logger")?.warn?.(`[foulad] business profile not applied to the closed page: ${(e as Error).message}`) } catch {}
    }
    const pc = pub?.contact ?? {}
    return {
      mode: "unpublished", published_state: "unpublished", theme: themePayload(theme, site.theme_version), config: null,
      // The public profile rides along in every mode (docs/contracts/business-profile.md), the closed state included; omitted
      // only when the profile cannot be read (never breaks the closed page).
      ...(pub ? { business: pub } : {}),
      unavailable: {
        since: new Date(site.unpublished_at).toISOString(),
        branding: { store_name: pub?.trading_name ?? cfg?.branding?.store_name ?? null, logo_url: pub?.logo_url ?? cfg?.branding?.logo_url ?? null },
        contact: { phone: pc.phone ?? cfg?.contact?.phone ?? null, whatsapp: pc.whatsapp ?? cfg?.contact?.whatsapp ?? null, email: pc.email ?? cfg?.contact?.email ?? null, opening_hours: pc.opening_hours ?? cfg?.contact?.opening_hours ?? null },
      },
    } as PublicSite
  } else {
    // The live site shows the theme it was published with (a theme chosen in the draft is not live until published).
    const [v] = await c.resolve(WEBSITE_MODULE).listWebsiteVersions({ tenant_id: tenantId, version: site.published_version }, { take: 1, select: ["theme_id", "theme_version"] })
    const live = (v && themeOf(v.theme_id)) || theme
    base = { mode: "published", version: site.published_version, published_at: site.published_at, theme: themePayload(live, v && live.id === v.theme_id ? v.theme_version : site.theme_version), config: site.published }
  }
  // Central business profile (additive): its public subset rides along as `business`, and the configuration shown
  // takes the profile's contact, opening hours, logo, favicon and social links (the website's own values are the
  // fallback) with {{profile tokens}} in texts resolved. Never written back; a profile problem never breaks the store.
  try {
    const { applyProfile, publicProfile } = require("./business-profile")
    const business = await publicProfile(c, tenantId, base.config ?? null)
    base = { ...base, config: base.config ? applyProfile(base.config, business) : base.config, business }
  } catch (e) {
    try { c.resolve("logger")?.warn?.(`[foulad] business profile not applied to the site: ${(e as Error).message}`) } catch {}
  }
  // Overlay slot (layer 3): the business's live campaign record (campaigns.ts liveCampaignRecord), or null.
  return resolveSite(base, overlay)
}

/* ------------------------------------------------------------------ domains */

/**
 * Merchant custom domains on Cloudflare for SaaS. The default store address stays sedra.one/<address> (free, always on);
 * a custom domain is added on top. Merchants no longer get name.sedra.one subdomains (existing rows keep being served).
 *
 * Flow: add domain -> DNS instructions (www CNAME + ownership TXT) -> automatic verification -> automatic SSL -> active.
 *  1. pending_verification: waiting for the _sedra-verify TXT (checked over DoH; this also keeps unproven claims from
 *     using Cloudflare hostname capacity). A claim that never proved ownership never blocks another business.
 *  2. verified: the Cloudflare custom hostname and its route are created (refused at the capacity limit).
 *  3. provisioning: Cloudflare verifies ownership and issues the certificate; read back by checkDomain and every
 *     10-15 minutes by the custom-domain-sync job.
 *  4. active: ONLY when Cloudflare reports both the hostname and the certificate active. Only then is the host served.
 */
export { PLATFORM_DOMAIN, SITES_TARGET }
export const RESERVED = new Set(["www", "api", "mcp", "media", "developers", "docs", "admin", "app", "apps", "mail", "smtp", "imap", "status", "sites", "cdn", "static", "assets", "help", "support", "billing", "pay", "payments", "checkout", "auth", "login", "id", "sso", "oauth", "market", "foulad", "midad", "dev", "staging", "test", "preview", "ns1", "ns2", "email", "privacy", "terms", "security", "abuse", "root", "sedra", "store", "shop"])
const PENDING_EXPIRY_MS = 7 * 24 * 3600_000

const provisioningConfigured = edgeConfigured
const log = (c: C) => { try { return c.resolve("logger") } catch { return undefined } }

/** Custom domains already connected at the edge, as Sedra's database counts them. */
async function databaseHostnameCount(svc: any) {
  return (await svc.listDomains({ kind: "custom", provider_ref: { $ne: null }, status: { $ne: "removed" } }, { take: 1000, select: ["id"] })).length
}

/** The platform status read: capacity of the included Cloudflare custom hostnames (Cloudflare's count and Sedra's, the larger decides). */
export async function customHostnameCapacity(c: C) {
  const svc = c.resolve(WEBSITE_MODULE)
  return { ...(await readCapacity(await databaseHostnameCount(svc), log(c))), edge_configured: edgeConfigured() }
}

const EDGE_TEMPORARY: DomainError = { code: "edge_unavailable", en: "Sedra could not reach Cloudflare just now. It will retry automatically.", ar: "تعذر على سيدرا الوصول إلى Cloudflare الآن وستعيد المحاولة تلقائيًا." }
const CAPACITY_ERROR: DomainError = { code: "platform_capacity", en: "Sedra is at its included limit of custom domains right now. Connecting more needs the owner's approval; your request is kept and the team can see it.", ar: "وصلت سيدرا إلى الحد المشمول من النطاقات المخصصة حاليًا. تتطلب زيادته موافقة المالك، وطلبك محفوظ ويراه الفريق." }

const CAS_COLUMNS = new Set(["status", "tenant_id", "kind", "verification_token", "is_primary", "verified_at", "ssl_status", "provider_ref", "dns_status", "last_checked_at"])
/** Marker for casDomain: set verified_at only when it is still empty. */
export const FIRST_VERIFIED = Symbol("first_verified")
/**
 * Compare-and-set write of a domain row: it only applies while the row still belongs to the same business, carries the
 * same ownership token and is in one of the expected statuses. Returns the updated row, or null when another write
 * (a takeover of a pending claim, a removal, a parallel check) got there first; callers then abort.
 */
export async function casDomain(c: C, d: { id: string; tenant_id: string; verification_token: string | null }, from: string[], set: Record<string, unknown>) {
  const cols: string[] = [], vals: unknown[] = []
  for (const [k, v] of Object.entries(set)) {
    if (!CAS_COLUMNS.has(k)) throw new Error(`casDomain: column ${k} not allowed`)
    if (k === "verified_at" && v === FIRST_VERIFIED) { cols.push("verified_at = COALESCE(verified_at, ?)"); vals.push(new Date()) }
    else if (k === "dns_status") { cols.push("dns_status = ?::jsonb"); vals.push(v == null ? null : JSON.stringify(v)) }
    else { cols.push(`${k} = ?`); vals.push(v) }
  }
  cols.push("updated_at = ?"); vals.push(new Date())
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `UPDATE foulad_domain SET ${cols.join(", ")} WHERE id = ? AND tenant_id = ? AND verification_token IS NOT DISTINCT FROM ? AND status IN (${from.map(() => "?").join(", ")}) AND deleted_at IS NULL RETURNING id`,
    [...vals, d.id, d.tenant_id, d.verification_token, ...from]
  )
  if (!rows?.length) return null
  const [row] = await c.resolve(WEBSITE_MODULE).listDomains({ id: d.id }, { take: 1 })
  return row ?? null
}

/**
 * Releases a hostname that was created at Cloudflare for a row that was removed (or deleted) in the meantime.
 * Skipped while any live row still points at the same Cloudflare hostname, so a concurrent claim of the same name by another
 * business never loses its edge hostname or route. Failure is logged, never thrown.
 */
async function releaseOrphan(c: C, hostname: string, ref: string | null) {
  try {
    if (ref) {
      const holders = await c.resolve(WEBSITE_MODULE).listDomains({ provider_ref: ref, status: { $ne: "removed" } }, { take: 1 })
      if (holders.length) return
    }
    await deprovision(hostname, ref)
  } catch (e: any) {
    try { log(c)?.warn?.(`[sedra] orphaned custom hostname ${hostname} could not be released: ${String(e?.details?.reason ?? e?.message ?? e).slice(0, 120)}`) } catch {}
  }
}

/**
 * Finishes a domain replacement: releases the replaced domain (Cloudflare hostname and route, then the row) and only then
 * clears dns_status.replaces on the live replacement. A failed release keeps the marker, so the next sync run retries it.
 * Idempotent: a replaced domain that is already removed or gone just clears the marker.
 */
async function releaseReplaced(c: C, d: any) {
  const replaces: string | undefined = d?.dns_status?.replaces
  if (!replaces || d.status !== "active") return d
  const svc = c.resolve(WEBSITE_MODULE)
  const [old] = await svc.listDomains({ id: replaces, tenant_id: d.tenant_id }, { take: 1 })
  if (old && old.status !== "removed" && old.id !== d.id) {
    try { await removeDomain(c, d.tenant_id, old.id) } catch (e: any) {
      try { log(c)?.warn?.(`[sedra] replaced domain ${old.id} could not be released yet, will retry: ${String(e?.details?.reason ?? e?.message ?? e).slice(0, 120)}`) } catch {}
      return d
    }
  }
  const { replaces: _done, ...rest } = d.dns_status
  return (await casDomain(c, d, ["active"], { dns_status: rest })) ?? d
}

/** Reads (or creates) the Cloudflare hostname for a verified domain and updates status, certificate status and readable errors. Activates automatically when both are active. */
export async function syncDomain(c: C, d: any, opts: { retry?: boolean } = {}) {
  const svc = c.resolve(WEBSITE_MODULE)
  if (d.kind !== "custom" || !["verified", "provisioning"].includes(d.status) || !edgeConfigured()) return d
  const now = new Date()
  try {
    let h: EdgeHostname | null = null
    let row = d
    if (d.provider_ref) {
      h = await readCustomHostname(d.provider_ref)
      if (!h) {
        const back = await casDomain(c, d, ["verified", "provisioning"], { provider_ref: null, status: "verified" })
        if (!back) return (await svc.listDomains({ id: d.id }, { take: 1 }))[0] ?? d
        row = back
      }
      else if (opts.retry && /timed_out/.test(h.ssl_status ?? "")) h = await retryValidation(d.provider_ref)
    }
    if (!h) h = await provisionCustomHostname(d.hostname, null, await databaseHostnameCount(svc), log(c))
    const live = h.hostname_status === "active" && h.ssl_status === "active"
    const errors = live ? [] : errorsFromEdge(h)
    const cf = { hostname_status: h.hostname_status, ssl_status: h.ssl_status, ownership_verification: h.ownership_verification, validation_records: h.validation_records, synced_at: now.toISOString() }
    const updated = await casDomain(c, row, ["verified", "provisioning"], { provider_ref: h.provider_ref, status: live ? "active" : "provisioning", ssl_status: h.ssl_status, last_checked_at: now, dns_status: { ...(row.dns_status ?? {}), cf, errors } })
    // The row changed hands or was removed while Cloudflare was called: nothing of this result applies to it.
    if (!updated) {
      const [now2] = await svc.listDomains({ id: d.id }, { take: 1 })
      // Release the hostname created just now only when this row is removed or gone (it would be orphaned and count against capacity).
      // NEVER on a tenant change: provisionCustomHostname reuses a Cloudflare hostname by name, so after a takeover the
      // hostname and route belong to the other business's claim.
      if (!row.provider_ref && (!now2 || now2.status === "removed")) await releaseOrphan(c, d.hostname, h.provider_ref)
      return now2 ?? d
    }
    if (live && d.status !== "active") {
      // First live custom domain of a business becomes its primary (canonical) address; the sedra.one address stays as the default.
      const primary = await svc.listDomains({ tenant_id: d.tenant_id, is_primary: true, status: { $ne: "removed" } }, { take: 1 })
      // Replacement (addDomain with replaces_domain_id): once the new domain is live it becomes primary and the old one is released.
      // The marker (dns_status.replaces) stays until the release succeeded; the sync job retries it.
      const replaces: string | undefined = row.dns_status?.replaces
      if (replaces) {
        const promoted = await svc.updateDomains({ id: d.id, is_primary: true })
        const [old] = await svc.listDomains({ id: replaces, tenant_id: d.tenant_id }, { take: 1 })
        if (old && old.status !== "removed" && old.is_primary) await svc.updateDomains({ id: old.id, is_primary: false })
        return releaseReplaced(c, promoted)
      }
      if (!primary.length) return svc.updateDomains({ id: d.id, is_primary: true })
    }
    return updated
  } catch (e: any) {
    try { log(c)?.warn?.(`[sedra] custom domain sync failed for ${d.id}: ${String(e?.details?.reason ?? e?.message ?? e).slice(0, 160)}`) } catch {}
    const errored = await casDomain(c, d, [d.status], { last_checked_at: now, dns_status: { ...(d.dns_status ?? {}), errors: [e?.details?.reason === "custom_domain_capacity" ? CAPACITY_ERROR : EDGE_TEMPORARY] } })
    return errored ?? (await svc.listDomains({ id: d.id }, { take: 1 }))[0] ?? d
  }
}

export function instructionsFor(d: any, provider?: { id: ProviderId; detected: boolean } | null) {
  if (d.kind === "sedra_subdomain") return { records: [], note: "Sedra subdomains need no DNS changes from you.", dns_provider: { id: "generic", label: "", detected: false }, steps: { en: [], ar: [] }, warnings: { en: [], ar: [] }, root_domain: null }
  return buildInstructions(d, provider)
}

/** Instructions with the merchant's DNS provider detected from public NS records (DNS-over-HTTPS; falls back to generic wording). */
const providerCache = new Map<string, { at: number; v: { provider: ProviderId; detected: boolean } }>()
export async function instructionsWithProvider(d: any) {
  if (d.kind !== "custom" || d.status === "active") return instructionsFor(d)
  const key = registrableDomain(String(d.hostname))
  let hit = providerCache.get(key)
  if (!hit || Date.now() - hit.at > 10 * 60_000) {
    const p = await detectDnsProvider(String(d.hostname))
    hit = { at: Date.now(), v: { provider: p.provider, detected: p.detected } }
    if (providerCache.size > 500) providerCache.clear()
    providerCache.set(key, hit)
  }
  return instructionsFor(d, { id: hit.v.provider, detected: hit.v.detected })
}

async function dohTxt(name: string): Promise<string[]> {
  const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5000) })
  const j: any = await r.json()
  return (j.Answer ?? []).map((a: any) => String(a.data).replace(/^"|"$/g, "").replace(/" "/g, ""))
}

const armedAt = (d: any) => new Date(d.dns_status?.armed_at ?? d.created_at ?? Date.now()).getTime()

/** Looks for the ownership TXT of a pending domain; marks it verified when found. */
async function verifyOwnership(c: C, d: any) {
  const svc = c.resolve(WEBSITE_MODULE)
  const dns: any = { ...(d.dns_status ?? {}), checked_at: new Date().toISOString() }
  let status = d.status
  try {
    const txt = await dohTxt(`_sedra-verify.${d.hostname}`)
    dns.txt_found = txt.includes(`sedra-verify=${d.verification_token}`)
    delete dns.error
    if (dns.txt_found) { status = "verified"; delete dns.expired; dns.errors = [] }
  } catch (e: any) {
    dns.error = String(e?.message ?? e).slice(0, 120)
  }
  if (status === "pending_verification" && Date.now() - armedAt(d) > PENDING_EXPIRY_MS) dns.expired = true
  // Compare-and-set: the proof applies only to the claim it was checked for (same business, same token, still pending).
  // A claim taken over by another business in the meantime is left as it is.
  const updated = await casDomain(c, d, ["pending_verification"], { status, dns_status: dns, last_checked_at: new Date(), ...(status === "verified" ? { verified_at: FIRST_VERIFIED } : {}) })
  return updated ?? (await svc.listDomains({ id: d.id }, { take: 1 }))[0] ?? d
}

export async function addDomain(c: C, tenantId: string, hostnameRaw: string, opts: { connect_apex?: boolean; replaces_domain_id?: string } = {}) {
  const requested = normalizeHostname(hostnameRaw)
  if (!HOST.test(requested)) throw new FouladError("invalid_input", "Not a valid hostname")
  // Merchants get sedra.one/<address> for free and add a custom domain on top. No name.sedra.one subdomains any more, and no other platform host can be claimed.
  if (isPlatformHost(requested)) throw new FouladError("invalid_input", "This is a Sedra address and cannot be used as a custom domain. Your free address is sedra.one/<your-address>; to use your own domain, enter a domain you own, for example www.yourshop.com.", { reason: "platform_host" })
  // The default is www.<domain>: a root domain is connected only when asked (connect_apex) and then on a best-effort basis.
  const hostname = isApex(requested) && !opts.connect_apex ? wwwOf(requested) : requested
  const svc = c.resolve(WEBSITE_MODULE)
  const ent = await entitlementsOf(c, tenantId)
  if (ent.features.custom_domains !== true) throw new FouladError("forbidden", "Custom domains are not included in this business's plan", { feature: "custom_domains" })
  let replaces: string | undefined
  if (opts.replaces_domain_id) {
    const [old] = await svc.listDomains({ id: opts.replaces_domain_id, tenant_id: tenantId }, { take: 1 })
    if (!old || old.status === "removed" || old.kind !== "custom") throw new FouladError("not_found", "The domain to replace was not found", { reason: "replace_target_not_found" })
    if (old.hostname === hostname) throw new FouladError("invalid_input", "A domain cannot replace itself", { reason: "replace_self" })
    replaces = old.id
  }
  const [existing] = await svc.listDomains({ hostname }, { take: 1 })
  const token = crypto.randomBytes(16).toString("hex")
  if (existing && existing.status !== "removed") {
    if (existing.tenant_id === tenantId) {
      if (existing.status !== "failed") {
        // Asking again with a replacement records it on the waiting domain (never on one that is already live).
        if (replaces && existing.status !== "active") { const u = await casDomain(c, existing, [existing.status], { dns_status: { ...(existing.dns_status ?? {}), replaces } }); if (u) return withRequested(u, requested, hostname) }
        return withRequested(existing, requested, hostname)
      }
    } else if (existing.status !== "pending_verification" && existing.status !== "failed") {
      // One business per hostname: a claim that proved ownership (and anything connected at the edge) is never taken over.
      throw new FouladError("conflict", "This hostname is already used by another business", { reason: "hostname_claimed" })
    }
  }
  // Only claims that did not pay for Cloudflare capacity yet need the check, and it must come before any new claim is stored.
  if (edgeConfigured()) assertCapacity(await readCapacity(await databaseHostnameCount(svc), log(c)))
  const fields = { tenant_id: tenantId, kind: "custom" as const, status: "pending_verification", verification_token: token, is_primary: false, verified_at: null, ssl_status: null, provider_ref: null, dns_status: { armed_at: new Date().toISOString(), ...(replaces ? { replaces } : {}) } }
  let row: any
  try {
    if (existing) {
      // Takeover of an unproven or failed claim: only while it is still exactly the claim read above.
      row = await casDomain(c, existing, [existing.status], fields)
      if (!row) throw new FouladError("conflict", "This hostname is already used by another business", { reason: "hostname_claimed" })
    } else row = await svc.createDomains({ hostname, ...fields })
  } catch (e) {
    if (e instanceof FouladError) throw e
    // Lost a race on the unique hostname index: another business claimed it first.
    const [now] = await svc.listDomains({ hostname }, { take: 1 })
    if (now && now.tenant_id !== tenantId) throw new FouladError("conflict", "This hostname is already used by another business", { reason: "hostname_claimed" })
    throw e
  }
  const fresh = (await svc.listDomains({ id: row.id }, { take: 1 }))[0]
  // Records already in place (a hostname moved from another host): verify right away instead of waiting for the next scheduled check.
  const verified = await verifyOwnership(c, fresh).catch(() => fresh)
  return withRequested(await syncDomain(c, verified), requested, hostname)
}
const withRequested = (d: any, requested: string, hostname: string) => (requested === hostname ? d : { ...d, requested_hostname: requested, normalized_to_www: true })

/** Checks DNS ownership and reads the Cloudflare hostname. Never marks a domain active without Cloudflare's confirmation. */
export async function checkDomain(c: C, tenantId: string, domainId: string) {
  const svc = c.resolve(WEBSITE_MODULE)
  const [d0] = await svc.listDomains({ id: domainId, tenant_id: tenantId }, { take: 1 })
  if (!d0 || d0.status === "removed") throw new FouladError("not_found", "Domain not found")
  let d = d0
  // A manual check re-arms a domain that stopped waiting (7 days without DNS records, or failed).
  if (d.status === "failed" || d.dns_status?.expired) d = await svc.updateDomains({ id: d.id, status: d.provider_ref ? "provisioning" : "pending_verification", dns_status: { ...(d.dns_status ?? {}), expired: false, armed_at: new Date().toISOString() } })
  if (d.kind === "custom" && d.status === "pending_verification") d = await verifyOwnership(c, d)
  d = await syncDomain(c, d, { retry: true })
  const provisioning = provisioningConfigured() ? "configured" : "not_configured"
  return { domain: d, instructions: await instructionsWithProvider(d), provisioning, note: provisioning === "not_configured" && d.status !== "pending_verification" ? "Ownership is verified, but Sedra cannot serve websites on custom domains yet; the domain will start working once it is enabled." : null }
}

/**
 * Scheduled job body (every 10-15 minutes): for every custom domain that is waiting (pending, verified or provisioning),
 * looks for the ownership TXT, reads the Cloudflare hostname, updates ownership/certificate/active status and the readable
 * errors, and activates the domain once Cloudflare reports both active. Bounded per run; one failing row never stops the rest.
 */
export async function syncCustomDomains(c: C, max = 100) {
  const svc = c.resolve(WEBSITE_MODULE)
  const rows = await svc.listDomains({ kind: "custom", status: ["pending_verification", "verified", "provisioning"] }, { take: max, order: { last_checked_at: "ASC" } })
  const out = { examined: 0, verified: 0, activated: 0, errors: 0, skipped_expired: 0, released: 0 }
  for (const row of rows) {
    out.examined++
    try {
      // The list is minutes old by the time later rows are reached: work on the row as it is now.
      const [cur] = await svc.listDomains({ id: row.id }, { take: 1 })
      if (!cur || cur.kind !== "custom" || !["pending_verification", "verified", "provisioning"].includes(cur.status)) continue
      let d = cur
      if (d.status === "pending_verification") {
        if (d.dns_status?.expired) { out.skipped_expired++; continue }
        d = await verifyOwnership(c, d)
        if (d.status === "verified") out.verified++
      }
      const next = await syncDomain(c, d)
      if (next.status === "active" && row.status !== "active") out.activated++
      if ((next.dns_status?.errors ?? []).length) out.errors++
    } catch (e: any) {
      out.errors++
      try { log(c)?.warn?.(`[sedra] custom domain check failed for ${row.id}: ${String(e?.message ?? e).slice(0, 160)}`) } catch {}
    }
  }
  // Replacements whose old domain could not be released yet (Cloudflare unavailable): retry, idempotent.
  if (edgeConfigured()) {
    try {
      const live = await svc.listDomains({ kind: "custom", status: "active" }, { take: 1000 })
      for (const d of live.filter((x: any) => x.dns_status?.replaces).slice(0, max)) {
        try {
          const after = await releaseReplaced(c, d)
          if (after.dns_status?.replaces) out.errors++
          else out.released++
        } catch (e: any) {
          out.errors++
          try { log(c)?.warn?.(`[sedra] release of replaced domain failed for ${d.id}: ${String(e?.message ?? e).slice(0, 160)}`) } catch {}
        }
      }
    } catch { out.errors++ }
  }
  return out
}

export async function setPrimary(c: C, tenantId: string, domainId: string) {
  const svc = c.resolve(WEBSITE_MODULE)
  const [d] = await svc.listDomains({ id: domainId, tenant_id: tenantId }, { take: 1 })
  if (!d || !["verified", "active"].includes(d.status) || (d.kind === "custom" && d.status !== "active")) throw new FouladError("conflict", "Only a domain that is live can be primary", { reason: "domain_not_active" })
  const cur = await svc.listDomains({ tenant_id: tenantId, is_primary: true }, { take: 10 })
  if (cur.length) await svc.updateDomains(cur.map((x: any) => ({ id: x.id, is_primary: false })))
  return svc.updateDomains({ id: d.id, is_primary: true })
}

/** Releases a domain: the Cloudflare hostname and its route are deleted first, then the row is marked removed (the hostname can be claimed again). */
export async function removeDomain(c: C, tenantId: string, domainId: string) {
  const svc = c.resolve(WEBSITE_MODULE)
  const [d] = await svc.listDomains({ id: domainId, tenant_id: tenantId }, { take: 1 })
  if (!d || d.status === "removed") throw new FouladError("not_found", "Domain not found")
  // Only custom domains own a Cloudflare hostname and route; legacy sedra.one rows are only marked removed.
  // Fail closed: without the Cloudflare token the hostname cannot be released, and marking the row removed would leave it counting against capacity.
  if (d.kind === "custom" && d.provider_ref && !edgeConfigured()) throw new FouladError("unavailable", "Sedra cannot release this domain at Cloudflare right now. Try again shortly.", { reason: "edge_not_configured" })
  if (edgeConfigured() && d.kind === "custom" && d.provider_ref) await deprovision(d.hostname, d.provider_ref)
  const removed = await svc.updateDomains({ id: d.id, status: "removed", is_primary: false, provider_ref: null, ssl_status: null, dns_status: null })
  // The canonical address never points at a removed domain: another live custom domain takes over (the sedra.one address is the fallback).
  if (d.is_primary) {
    const next = (await svc.listDomains({ tenant_id: tenantId, kind: "custom", status: "active" }, { take: 5 })).find((x: any) => x.id !== d.id)
    if (next) await svc.updateDomains({ id: next.id, is_primary: true })
  }
  return removed
}

/** What decides whether a website is really served: published, not offline, active and not a test business. */
export async function servingContext(c: C, tenantId: string): Promise<ServingContext> {
  const site = await getSite(c, tenantId)
  let t: any = null
  try { t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId) } catch {}
  return { published: !!site.published, offline: !!site.unpublished_at, business_active: !t || t.status === "active", test_business: !!t && isTestBusiness(t) }
}
/** Additive serving fields for one domain row (serving, serving_blockers). */
export const servingFor = (d: any, ctx: ServingContext) => servingOf(d, ctx)

/* ------------------------------------------------------------------ review: diff and discard */

const label = (x: any) => x?.title?.en ?? x?.title?.ar ?? x?.text?.en ?? x?.type
/** Structured differences between the draft and the published website (what a reviewer needs to see). */
export function diffDraft(draft: any, published: any) {
  const out: any = { has_changes: JSON.stringify(draft ?? null) !== JSON.stringify(published ?? null), never_published: !published, settings: [] as string[], home: { added: [] as any[], removed: [] as any[], changed: [] as any[], reordered: false }, pages: { added: [] as string[], removed: [] as string[], changed: [] as string[] } }
  if (!published) return out
  for (const k of ["branding", "announcement", "seo", "contact", "social", "navigation", "footer", "catalog"]) if (JSON.stringify(draft?.[k] ?? null) !== JSON.stringify(published?.[k] ?? null)) out.settings.push(k)
  const key = (x: any, i: number) => x.id ?? `${x.type}#${i}`
  const a = (published.home?.sections ?? []).map((x: any, i: number) => [key(x, i), x]), b = (draft.home?.sections ?? []).map((x: any, i: number) => [key(x, i), x])
  const am = new Map(a), bm = new Map(b)
  for (const [k, x] of b) if (!am.has(k)) out.home.added.push({ id: k, type: x.type, label: label(x) }); else if (JSON.stringify(am.get(k)) !== JSON.stringify(x)) out.home.changed.push({ id: k, type: x.type, label: label(x) })
  for (const [k, x] of a) if (!bm.has(k)) out.home.removed.push({ id: k, type: (x as any).type, label: label(x) })
  out.home.reordered = a.filter(([k]: any) => bm.has(k)).map(([k]: any) => k).join() !== b.filter(([k]: any) => am.has(k)).map(([k]: any) => k).join()
  const pa = new Map((published.pages ?? []).map((p: any) => [p.slug, p])), pb = new Map((draft.pages ?? []).map((p: any) => [p.slug, p]))
  for (const [k, p] of pb) if (!pa.has(k)) out.pages.added.push(k); else if (JSON.stringify(pa.get(k)) !== JSON.stringify(p)) out.pages.changed.push(k)
  for (const k of pa.keys()) if (!pb.has(k)) out.pages.removed.push(k as string)
  return out
}

/** Reverts the draft to the published website ("discard changes"). */
export async function discardDraft(c: C, tenantId: string, changedBy?: ChangedBy) {
  const site = await getSite(c, tenantId)
  if (!site.published) throw new FouladError("conflict", "The website was never published; there is nothing to go back to", { reason: "never_published" })
  const [v] = await c.resolve(WEBSITE_MODULE).listWebsiteVersions({ tenant_id: tenantId, version: site.published_version }, { take: 1 })
  const updated = await writeSiteJson(c, site.id, { draft: site.published }, { ...(v ? { theme_id: v.theme_id, theme_version: v.theme_version } : {}), draft_changed_by: changedBy ? { ...changedBy, at: new Date().toISOString(), action: "discarded" } : null })
  return { draft_revision: draftRevision(updated.draft), published_version: site.published_version }
}

/* ------------------------------------------------------------------ validate (D7; docs/contracts/apple-fm.md) */

export type ValidateDraftInput = { target?: GenerationTarget; patch: unknown; theme_id?: string | null; if_revision?: string | null; assisted_by?: AssistedBy | null }

/** Compatibility problems with JSON pointers (same rules as checkCompat, which publish enforces). */
function compatIssues(theme: Theme, cfg: SiteConfigT, active: Set<string>): DraftIssue[] {
  const out: DraftIssue[] = []
  const check = (s: SectionT, path: string) => {
    if (!theme.sections.includes(s.type)) out.push({ pointer: `${path}/type`, code: "unsupported_section", message: `The ${theme.name} theme does not support "${s.type}" sections` })
    const m = SECTION_MODULE[s.type]
    if (m && !active.has(m)) out.push({ pointer: `${path}/type`, code: "module_inactive", message: `"${s.type}" needs the ${m} module to be active` })
  }
  cfg.home.sections.forEach((s, i) => check(s, `/home/sections/${i}`))
  cfg.pages.forEach((p, i) => p.sections.forEach((s, j) => check(s, `/pages/${i}/sections/${j}`)))
  const seen = new Set<string>()
  cfg.pages.forEach((p, i) => { if (seen.has(p.slug)) out.push({ pointer: `/pages/${i}/slug`, code: "duplicate_slug", message: "Page slugs must be unique" }); seen.add(p.slug) })
  return out
}

/** Pointers of patch sections identical (same id and content) to a section of the current draft. */
export function unchangedSectionPointers(draft: any, patch: any): string[] {
  const out: string[] = []
  const same = (list: unknown, prev: unknown, base: string) => {
    if (!Array.isArray(list) || !Array.isArray(prev)) return
    const byId = new Map(prev.filter((s: any) => s?.id).map((s: any) => [s.id, JSON.stringify(s)]))
    list.forEach((s: any, i) => { if (s?.id && byId.get(s.id) === JSON.stringify(s)) out.push(`${base}/${i}`) })
  }
  same(patch?.home?.sections, draft?.home?.sections, "/home/sections")
  if (Array.isArray(patch?.pages)) patch.pages.forEach((pg: any, i: number) => {
    const prev = Array.isArray(draft?.pages) ? draft.pages.find((p: any) => p?.slug === pg?.slug) : null
    same(pg?.sections, prev?.sections, `/pages/${i}/sections`)
  })
  return out
}

/**
 * Validates an AI (or any) draft change WITHOUT writing anything: not the draft, not a website row, not a version.
 * Runs every check the update_draft dry run skips: content safety (no HTML, CSS, scripts or templates), media ids
 * resolved from the business's library and image URLs limited to it, the full website schema, theme and module
 * compatibility (what publish enforces), references to the business's own products, categories and services, and
 * contrast, and the mobile-first recommendations (advisory warnings for everyone). A valid result carries
 * `normalized_patch`, which the app sends unchanged to update_draft (with assisted_by); publishing stays an approval.
 */
export async function validateDraft(c: C, tenantId: string, input: ValidateDraftInput, scope: { vendorId?: string | null; compatAsWarnings?: boolean; confirmLegalRemoval?: boolean } = {}) {
  const target: GenerationTarget = input.target ?? "site"
  const [row] = await c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: tenantId }, { take: 1 })
  let draft: any = row?.draft ?? null
  let themeId: string | undefined = row?.theme_id
  if (!row) {
    // No website yet: validate against the default draft getSite would create, without creating it.
    const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
    const mods = await activeModules(c, tenantId)
    const th = themeOf(mods.has("commerce.physical") && mods.has("reservations") ? "hybrid" : mods.has("reservations") ? "services" : "retail")!
    draft = defaultConfig(t, th)
    themeId = th.id
  }
  const theme = themeOf(input.theme_id ?? themeId ?? "")
  // Generation limits from the theme manifest (the site's own manifest version when the theme is unchanged).
  const limits = limitsFor(theme ? (manifestOf(theme.id, theme.id === themeId ? row?.theme_version ?? null : null) ?? manifestOf(theme.id) ?? null) : null)
  const ai = isAiAssisted(input.assisted_by)
  const revision = draftRevision(row?.draft ?? null)
  const revisionMatches = !input.if_revision || input.if_revision === revision
  const issues: DraftIssue[] = []
  const warnings: DraftIssue[] = []
  const done = (normalized: unknown) => {
    const valid = issues.length === 0
    return { valid, target, theme_id: theme?.id ?? null, assisted_by: input.assisted_by ?? null, issues: issues.slice(0, 50), warnings: warnings.slice(0, 50), limits, normalized_patch: valid ? normalized : null, draft_revision: revision, revision_matches: revisionMatches }
  }
  if (!revisionMatches) warnings.push({ pointer: "", code: "revision_conflict", message: "The draft changed since it was read; update_draft will refuse this if_revision" })
  if (!theme) { issues.push({ pointer: "/theme_id", code: "unknown_theme", message: "Unknown theme" }); return done(null) }
  if (input.theme_id && !isThemeSelectable({ theme_id: row ? themeId : DEFAULT_THEME_ID }, input.theme_id)) { issues.push({ pointer: "/theme_id", code: "theme_retired", message: "This theme is retired for new choices; new websites use the Sedra theme" }); return done(null) }
  const patch = input.patch
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) { issues.push({ pointer: "", code: "invalid_type", message: "The patch must be an object" }); return done(null) }
  // People may type the approved business-profile tokens ({{trading_name}} ...); AI may not (closed list, WS-01).
  // Only what this write adds or changes is scanned and counted toward the size limit: text already stored in the draft or the
  // published site passes unchanged. An assistant's write stays under the full rules.
  const stored = [draft, row?.published ?? null]
  issues.push(...scanUnsafe(ai ? patch : withoutAccepted(changedOnly(patch, stored), acceptedStrings(stored)), { profileTokens: !ai }))
  if (issues.length) return done(null)
  const media = await resolveMediaIds(c, tenantId, patch)
  issues.push(...media.issues)
  if (issues.length) return done(null)
  let normalized: any = media.value
  const existing = [draft, row?.published ?? null]
  const limitList: DraftIssue[] = []

  const profileHint = "Change it with business.profile.update (the business profile is the source of truth for the public identity)"
  if (target === "site" && ai) {
    // AI may change content and presentation in the draft. Contact, social links, name, logo and favicon belong to the
    // business profile; every other key is refused.
    for (const k of Object.keys(normalized)) {
      if ((PROFILE_OWNED_SITE_KEYS as readonly string[]).includes(k)) issues.push({ pointer: `/${k}`, code: "profile_owned_key", message: `${k} belongs to the business profile. ${profileHint}` })
      else if (!(AI_SITE_KEYS as readonly string[]).includes(k)) issues.push({ pointer: `/${k}`, code: "key_not_allowed", message: `AI-assisted changes may only change ${AI_SITE_KEYS.join(", ")}` })
    }
    const b = normalized.branding
    if (b && typeof b === "object" && !Array.isArray(b)) {
      const cur = draft?.branding ?? {}
      for (const k of PROFILE_OWNED_BRANDING_KEYS) if (k in b && JSON.stringify(b[k] ?? null) !== JSON.stringify(cur[k] ?? null)) issues.push({ pointer: `/branding/${k}`, code: "profile_owned_key", message: `branding.${k} belongs to the business profile. ${profileHint}` })
      // Presentation changes are partial: branding merges onto the draft one level deep, so a colour change sends only the colour.
      const deep = (a: any, x: any) => (a || x ? { ...(a ?? {}), ...(x ?? {}) } : undefined)
      const merged = { ...cur, ...b, colors: deep(cur.colors, b.colors) }
      for (const k of ["header", "gradient"]) { const d = deep(cur[k], b[k]); if (d) (merged as any)[k] = d }
      normalized = { ...normalized, branding: merged }
    }
    if (issues.length) return done(null)
  }
  if (target === "site") {
    // AI patches suggest SEO texts only: keep the rest of the SEO settings (for example its image).
    if (ai && normalized.seo && typeof normalized.seo === "object") normalized.seo = { ...(draft?.seo ?? {}), ...normalized.seo }
    const merged = SiteConfig.safeParse({ ...(draft ?? {}), ...normalized })
    if (!merged.success) issues.push(...issuesOf(merged.error))
    else {
      const touched = new Set(Object.keys(normalized))
      for (const x of compatIssues(theme, merged.data, await activeModules(c, tenantId))) (touched.has(x.pointer.split("/")[1]) && !scope.compatAsWarnings ? issues : warnings).push(x)
      // The legal footer links are part of every draft: an edit that would leave no room for them is refused.
      if (normalized.navigation && footerGrows(draft, merged.data) && ensureLegalLinks(JSON.parse(JSON.stringify(merged.data))).full) issues.push(legalFooterFullIssue())
      const ids = merged.data.home.sections.map((s) => s.id).filter(Boolean)
      if (new Set(ids).size !== ids.length) warnings.push({ pointer: "/home/sections", code: "duplicate_id", message: "Section ids repeat; the server assigns new ids to the duplicates" })
      if (merged.data.home.sections.filter((s) => s.type === "hero").length > 1) warnings.push({ pointer: "/home/sections", code: "multiple_heroes", message: "More than one hero pushes products below the first screen on mobile" })
      // Accessibility: text must reach 4.5:1. An error when an AI-assisted change sets colours; a warning otherwise.
      if (normalized.branding) {
        const colorsChanged = JSON.stringify(normalized.branding.colors ?? null) !== JSON.stringify(draft?.branding?.colors ?? null)
        for (const x of brandingContrastIssues((merged.data as any).branding)) (ai && colorsChanged ? issues : warnings).push(x)
        // Approved fonts, and no colour or appearance that hides a button (errors for AI, warnings for people).
        // Website Studio businesses only: without it, validation is what it was before these checks.
        if (await studioEnabled(c, tenantId)) for (const x of designIssues(draft?.branding, merged.data.branding)) (ai ? issues : warnings).push(x)
      }
      normalized = Object.fromEntries(Object.keys(normalized).map((k) => [k, (merged.data as any)[k]]))
    }
    limitList.push(...siteLimitIssues(limits, normalized))
  } else if (target === "section") {
    const parsed = Section.safeParse(normalized)
    if (!parsed.success) issues.push(...issuesOf(parsed.error))
    else {
      normalized = parsed.data
      const active = await activeModules(c, tenantId)
      if (!theme.sections.includes(parsed.data.type)) issues.push({ pointer: "/type", code: "unsupported_section", message: `The ${theme.name} theme does not support "${parsed.data.type}" sections` })
      const m = SECTION_MODULE[parsed.data.type]
      if (m && !active.has(m)) issues.push({ pointer: "/type", code: "module_inactive", message: `"${parsed.data.type}" needs the ${m} module to be active` })
    }
    limitList.push(...limitIssues(limits, normalized, [], "section"))
  } else if (target === "campaign_overlay") {
    const parsed = CampaignOverlayDraft.safeParse(normalized)
    if (!parsed.success) issues.push(...issuesOf(parsed.error))
    else {
      normalized = parsed.data
      if (parsed.data.accent && !accentReadable(parsed.data.accent)) issues.push({ pointer: "/accent", code: "contrast_insufficient", message: "Text on this accent colour would not reach 4.5:1 contrast" })
      if (parsed.data.featured?.source === "category" && !parsed.data.featured.category_id) issues.push({ pointer: "/featured/category_id", code: "required", message: "Choose the category to feature" })
    }
    limitList.push(...limitIssues(limits, normalized, [], "overlay"))
  } else {
    const parsed = CopyDraft.safeParse(normalized)
    if (!parsed.success) issues.push(...issuesOf(parsed.error))
    else normalized = parsed.data
    limitList.push(...limitIssues(limits, normalized, [], "copy"))
  }
  // Limits apply to what the AI writes. Sections it sends back unchanged (same id and content as the current draft)
  // are a person's or a template's choice: their limit findings stay warnings so they never block the AI's edit.
  const kept = target === "site" ? unchangedSectionPointers(draft, normalized) : []
  const isKept = (p: string) => kept.some((k) => p === k || p.startsWith(`${k}/`))
  // Mobile-first limits are advisory recommendations (warnings for everyone); only mandatory limit codes are errors for AI.
  for (const x of limitList) (ai && MANDATORY_LIMIT_CODES.has(x.code) && !isKept(x.pointer) ? issues : warnings).push(x)
  if (!issues.length) {
    // The same content rules update_draft and publish apply, so a dry run never accepts what they refuse.
    const next = target === "site" ? { ...(draft ?? {}), ...normalized } : normalized
    issues.push(...(await contentIssues(c, tenantId, next, existing, { automated: ai })))
    if (target === "site") issues.push(...legalIssues(next, row?.published, { automated: ai, current: draft, confirmed: [...(!ai && scope.confirmLegalRemoval ? REMOVABLE_LEGAL : []), ...confirmedRemovals(row)] }))
    if (ai) issues.push(...(await aiLinkIssues(c, tenantId, normalized)))
    const refs = await referenceIssues({ container: c, tenantId, vendorId: scope.vendorId ?? null }, normalized)
    // A reference that is merely sent again (it is already stored) does not block saving; it is reported as a warning.
    // New references, and everything an assistant writes, must resolve.
    const known = acceptedStrings(stored)
    for (const r of refs) { const v = at(normalized, r.pointer); ((!ai && typeof v === "string" && known.has(v)) ? warnings : issues).push(r) }
  }
  warnings.push(...translationWarnings(normalized))
  return done(normalized)
}
