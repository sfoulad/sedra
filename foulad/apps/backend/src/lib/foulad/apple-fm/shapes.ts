import { z } from "zod"

/**
 * Shapes of the Apple Foundation Models contract that are not website configuration (docs/contracts/apple-fm.md).
 * Leaf module (no imports from the website engine) so website.ts can use it without an import cycle.
 */

/** Languages the device model is asked to write. Arabic is not supported by Apple Foundation Models (spec D7). */
export const ON_DEVICE_LOCALES = ["en"] as const

export const GENERATION_TARGETS = ["site", "section", "campaign_overlay", "copy"] as const
export type GenerationTarget = (typeof GENERATION_TARGETS)[number]

/** Who helped produce a draft change; stored additively in draft_changed_by.assisted_by. */
export const ASSISTED_BY = ["on_device", "cloud", "template", "manual"] as const
export type AssistedBy = (typeof ASSISTED_BY)[number]
/** AI-assisted changes get the mobile-first generation limits as errors (people get them as warnings). */
export const isAiAssisted = (a?: string | null) => a === "on_device" || a === "cloud"

/** Media library asset id (foulad_media_asset): images in generated content are referenced only by id. */
export const MEDIA_ID_PATTERN = "^med_[0-9A-Za-z]{8,40}$"
export const MediaId = z.string().regex(new RegExp(MEDIA_ID_PATTERN))

const L = (max: number) => z.object({ en: z.string().max(max).optional(), ar: z.string().max(max).optional() }).strict()
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const httpsUrl = z.string().url().max(2000).refine((u) => u.startsWith("https://"), "Only https URLs")
const id = z.string().max(60)
/** Campaign links stay inside the store: product, category and search pages only. */
const storeHref = z.string().max(300).regex(/^\/(products|categories|collections|search)(\/[^\s]*)?(\?[^\s]*)?$/, "Use a link to /products, /categories, /collections or /search")

/**
 * A campaign overlay as an AI draft (D5 owns the stored campaign record and re-validates it when the draft campaign
 * is created). Two fixed slots: `announcement` (top) and `banner` + `featured` (after the hero). `accent` must pass
 * text contrast. No prices, discounts or claims: offers are a separate, approved promotion.
 */
export const CampaignOverlayDraft = z.object({
  announcement: L(90).optional(),
  banner: z.object({ title: L(60), subtitle: L(140).optional(), image_url: httpsUrl.optional(), image_alt: L(120).optional(), cta: z.object({ label: L(24), href: storeHref }).strict().optional() }).strict().optional(),
  featured: z.object({ title: L(60).optional(), source: z.enum(["merchant_pick", "newest_in_stock", "category"]), product_ids: z.array(id).max(8).optional(), category_id: id.optional() }).strict().optional(),
  accent: hex.optional(),
}).strict()
export type CampaignOverlayDraftT = z.infer<typeof CampaignOverlayDraft>

/**
 * Copy suggestions, kept small for the 4,096-token on-device context: the hero texts and the announcement only.
 * The app applies them to the merchant's hero section and announcement (website/validate target "copy").
 */
export const CopyDraft = z.object({
  announcement: L(90).optional(),
  hero: z.object({ eyebrow: L(60).optional(), title: L(120).optional(), subtitle: L(300).optional(), cta_label: L(40).optional() }).strict().optional(),
}).strict().refine((x) => Object.keys(x).length > 0, "Give at least one text")

/**
 * Top-level website keys an AI-assisted site patch may change directly in the DRAFT (owner decision 2026-12-02): the
 * content keys and the presentation keys. The draft is never live; publishing stays an approval.
 */
export const AI_SITE_KEYS = ["announcement", "seo", "home", "pages", "branding", "navigation", "footer", "catalog"] as const

/**
 * Public identity that belongs to the central business profile (docs/contracts/business-profile.md), not to the website
 * draft: contact details and social links (top-level keys) and the brand name, logo and favicon (inside `branding`).
 * The profile is the source of truth and wins when the site is rendered; the draft values stay only as a fallback for
 * compatibility. AI-assisted changes to them go through `business.profile.update` (its access rules and approvals apply).
 */
export const PROFILE_OWNED_SITE_KEYS = ["contact", "social"] as const
export const PROFILE_OWNED_BRANDING_KEYS = ["store_name", "logo_url", "favicon_url"] as const

/** WCAG relative luminance contrast between two #RRGGBB colours. */
export function contrastRatio(a: string, b: string): number {
  const lum = (h: string) => {
    const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m)
  return (x + 0.05) / (y + 0.05)
}
/** An accent is usable when white or near-black text on it reaches 4.5:1 (WCAG 2.2 AA body text). */
export const accentReadable = (accent: string) => Math.max(contrastRatio(accent, "#FFFFFF"), contrastRatio(accent, "#111111")) >= 4.5
