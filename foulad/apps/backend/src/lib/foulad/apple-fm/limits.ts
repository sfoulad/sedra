import type { DraftIssue } from "./safety"
import { toPointer } from "./safety"

/**
 * Mobile-first RECOMMENDATIONS for website content (docs/contracts/apple-fm.md, owner principle 2026-12-01: premium,
 * minimal, straight to the point; no filler). They are tighter than the website schema's own limits (website.ts),
 * which are the mandatory technical maxima. Since 2026-12-02 they are ADVISORY: validate_draft reports them as
 * warnings for everyone (an authorised merchant's explicit request may exceed them within the schema maxima). The
 * same table still narrows the guided-generation JSON Schemas for the on-device model, so what the device is asked
 * for stays the recommended default. The only limit finding that is an error is `section_not_generatable`.
 *
 * Theme manifests (D4) may tighten them further through `theme.limits`; they can never loosen them.
 */

/** Sections a model may generate. No testimonials (never invent social proof); every other type stays editable by people. */
export const GENERATABLE_SECTIONS = [
  "hero", "announcement", "product_collection", "category_grid", "features", "split", "image_banner", "text", "faq",
  "cta_band", "gallery", "contact", "locations", "service_list", "booking_cta",
] as const

/** Light animations (recommended; zoom, slide and stagger are supported but advisory); `none` is always fine. */
export const GENERATION_ANIMATIONS = ["none", "fade", "rise"] as const

/** Manifest limits (D4 theme manifest `limits`); every field optional so today's code-defined themes work unchanged. */
export type ManifestLimits = Partial<{ default_sections_max: number; home_sections_max: number; announcement_max_chars: number; featured_max_products: number; banner_max_height_mobile_px: number }>

/** Limit finding codes that are errors for AI-assisted changes. Every other limit code is advisory (a warning for everyone). */
export const MANDATORY_LIMIT_CODES: ReadonlySet<string> = new Set(["section_not_generatable"])

export type GenerationLimits = {
  home_sections_max: number
  /** From the theme manifest (informative for the app; the storefront enforces it when rendering). */
  banner_max_height_mobile_px: number
  announcement_max_chars: number
  featured_max_products: number
  categories_max: number
  services_max: number
  product_collection_limit_max: number
  category_grid_limit_max: number
  features_items_max: number
  faq_items_max: number
  gallery_images_max: number
  animations: readonly string[]
  text_max: Record<string, number>
}

export const DEFAULT_LIMITS: GenerationLimits = {
  home_sections_max: 8,
  banner_max_height_mobile_px: 140,
  announcement_max_chars: 90,
  featured_max_products: 8,
  categories_max: 8,
  services_max: 8,
  product_collection_limit_max: 12,
  category_grid_limit_max: 8,
  features_items_max: 4,
  faq_items_max: 6,
  gallery_images_max: 6,
  animations: GENERATION_ANIMATIONS,
  // Characters per language. Keys are field names, or "<context>.<field>" for a specific place.
  text_max: {
    title: 60, subtitle: 140, eyebrow: 30, body: 1200, text: 300, label: 24, alt: 120, image_alt: 120, q: 120, a: 400, author: 60,
    "features.items.title": 40, "features.items.text": 120, "split.text": 600, "seo.title": 60, "seo.description": 155,
    // Copy target (apple-fm/shapes.ts CopyDraft).
    cta_label: 24,
  },
}

const min = (a: number, b: unknown) => (typeof b === "number" && b > 0 ? Math.min(a, Math.floor(b)) : a)

/** Generation limits for a theme: the defaults, tightened (never loosened) by the theme manifest's limits. */
export function limitsFor(theme?: { limits?: ManifestLimits | null } | null): GenerationLimits {
  const m = theme?.limits ?? {}
  const home = min(min(DEFAULT_LIMITS.home_sections_max, m.default_sections_max), m.home_sections_max)
  const ann = min(DEFAULT_LIMITS.announcement_max_chars, m.announcement_max_chars)
  return {
    ...DEFAULT_LIMITS,
    home_sections_max: home,
    banner_max_height_mobile_px: min(DEFAULT_LIMITS.banner_max_height_mobile_px, m.banner_max_height_mobile_px),
    announcement_max_chars: ann,
    featured_max_products: min(DEFAULT_LIMITS.featured_max_products, m.featured_max_products),
    text_max: { ...DEFAULT_LIMITS.text_max, "announcement.text": ann, announcement: ann },
  }
}

/** Max characters for `field` in `context` (section type or nested place), or null when the field is not text. */
export function textMax(l: GenerationLimits, context: string, field: string): number | null {
  return l.text_max[`${context}.${field}`] ?? l.text_max[field] ?? null
}

/** Max items of an array field in a context. */
export function itemsMax(l: GenerationLimits, context: string, field: string): number | null {
  if (field === "product_ids") return l.featured_max_products
  if (field === "category_ids") return l.categories_max
  if (field === "service_ids") return l.services_max
  if (context === "features" && field === "items") return l.features_items_max
  if (context === "faq" && field === "items") return l.faq_items_max
  if (context === "gallery" && field === "images") return l.gallery_images_max
  if (context === "home" && field === "sections") return l.home_sections_max
  return null
}

export function numberMax(l: GenerationLimits, context: string, field: string): number | null {
  if (field !== "limit") return null
  if (context === "category_grid") return l.category_grid_limit_max
  if (context === "product_collection" || context === "service_list") return l.product_collection_limit_max
  return null
}

const isLocalized = (v: unknown): v is { en?: string; ar?: string } =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => (k === "en" || k === "ar") && typeof (v as any)[k] === "string")

/** Limit issues for one value placed at `path` in `context`. Pure; used for sections, overlays and copy. */
export function limitIssues(l: GenerationLimits, value: unknown, path: Array<string | number>, context: string): DraftIssue[] {
  const out: DraftIssue[] = []
  const visit = (v: unknown, p: Array<string | number>, ctx: string) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return
    if (typeof (v as any).type === "string" && (ctx === "section" || (p.length >= 2 && /sections$/.test(String(p[p.length - 2]))))) {
      const t = (v as any).type
      if (!(GENERATABLE_SECTIONS as readonly string[]).includes(t)) out.push({ pointer: toPointer([...p, "type"]), code: "section_not_generatable", message: `"${t}" sections are not generated by AI; a person adds them` })
      ctx = t
    }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const here = [...p, k]
      if (isLocalized(x)) {
        const max = textMax(l, ctx, k)
        if (max != null) for (const lang of ["en", "ar"] as const) {
          const s = x[lang]
          if (typeof s === "string" && [...s].length > max) out.push({ pointer: toPointer([...here, lang]), code: "text_too_long", message: `Recommended at most ${max} characters for a mobile-first ${k}` })
        }
        continue
      }
      if (Array.isArray(x)) {
        const max = itemsMax(l, ctx, k)
        if (max != null && x.length > max) out.push({ pointer: toPointer(here), code: "too_many_items", message: `Recommended at most ${max} items` })
        x.forEach((item, i) => visit(item, [...here, i], k === "sections" ? ctx : `${ctx}.${k}`))
        continue
      }
      if (typeof x === "number") {
        const max = numberMax(l, ctx, k)
        if (max != null && x > max) out.push({ pointer: toPointer(here), code: "limit_exceeded", message: `Recommended at most ${max}` })
        continue
      }
      if (k === "style" && x && typeof x === "object") {
        const a = (x as any).animation
        if (a != null && !l.animations.includes(a)) out.push({ pointer: toPointer([...here, "animation"]), code: "animation_not_allowed", message: `Recommended light animations: ${l.animations.join(", ")}` })
        continue
      }
      if (x && typeof x === "object") visit(x, here, k === "cta" || k === "cta_secondary" ? `${ctx}.cta` : ctx === "site" ? k : `${ctx}.${k}`)
    }
  }
  if (Array.isArray(value)) {
    const max = itemsMax(l, context, String(path[path.length - 1]))
    if (max != null && value.length > max) out.push({ pointer: toPointer(path), code: "too_many_items", message: `Recommended at most ${max} items` })
    value.forEach((item, i) => visit(item, [...path, i], context))
  } else visit(value, path, context)
  return out
}

/** Limit issues for a site patch (top-level keys of the website configuration). */
export function siteLimitIssues(l: GenerationLimits, patch: Record<string, unknown>): DraftIssue[] {
  const out: DraftIssue[] = []
  for (const [k, v] of Object.entries(patch)) {
    if (k === "announcement" && isLocalized(v)) {
      for (const lang of ["en", "ar"] as const) if ((v[lang]?.length ?? 0) > l.announcement_max_chars) out.push({ pointer: toPointer([k, lang]), code: "text_too_long", message: `Recommended at most ${l.announcement_max_chars} characters` })
    } else if (k === "home" && v && typeof v === "object") {
      const secs = (v as any).sections
      if (Array.isArray(secs)) out.push(...limitIssues(l, secs, ["home", "sections"], "home"))
    } else if (k === "pages" && Array.isArray(v)) {
      v.forEach((pg: any, i) => {
        if (Array.isArray(pg?.sections) && pg.sections.length > l.home_sections_max) out.push({ pointer: toPointer(["pages", i, "sections"]), code: "too_many_items", message: `Recommended at most ${l.home_sections_max} items` })
        if (Array.isArray(pg?.sections)) pg.sections.forEach((s: unknown, j: number) => out.push(...limitIssues(l, s, ["pages", i, "sections", j], "page")))
      })
    } else if (k === "seo") out.push(...limitIssues(l, v, ["seo"], "seo"))
  }
  return out
}

/** Warnings for localized texts given in only one language (the app fills Arabic from templates or the merchant). */
export function translationWarnings(value: unknown, base: Array<string | number> = []): DraftIssue[] {
  const out: DraftIssue[] = []
  const go = (v: unknown, p: Array<string | number>) => {
    if (out.length >= 20) return
    if (isLocalized(v)) {
      const missing = !v.ar?.trim() && v.en?.trim() ? "ar" : !v.en?.trim() && v.ar?.trim() ? "en" : null
      if (missing) out.push({ pointer: toPointer([...base, ...p, missing]), code: "missing_translation", message: missing === "ar" ? "Arabic text is missing" : "English text is missing" })
      return
    }
    if (Array.isArray(v)) v.forEach((x, i) => go(x, [...p, i]))
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) go(x, [...p, k])
  }
  go(value, [])
  return out
}
