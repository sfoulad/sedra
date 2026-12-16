/**
 * Storefront side of the layered site resolver (backend: lib/foulad/themes/resolver.ts). The render model is built in
 * this order: the tenant's legacy theme fields, then the theme manifest's render subset (site.theme.manifest), then the
 * merchant's published (or previewed) configuration, then the campaign overlay (site.campaign). Pure; no I/O.
 */

/** Variant slots a manifest may set; each value maps to CSS classes (no per-theme code). */
export const VARIANT_SLOTS = ["header", "hero", "product_card", "product_collection", "category_grid", "features", "announcement"] as const
export type VariantSlot = (typeof VARIANT_SLOTS)[number]
export type Variants = Partial<Record<VariantSlot, string>>

/** The store route's site payload (GET /store/sedra/site). Fields after `config` are optional and additive. */
export type SiteResponse = {
  mode: "preview" | "published" | "unpublished"
  theme?: { id: string; version: number; layout?: string; manifest?: { variants?: Variants; limits?: Record<string, number>; fonts?: { heading_arabic?: string } } }
  config: any
  campaign?: { id: string; overlay: any; starts_at: string; ends_at: string } | null
  /** Present only while the business has taken its website offline ("unpublished"); see offline.tsx. */
  published_state?: "unpublished"
  unavailable?: { since?: string; branding?: any; contact?: any }
} | null

export type RenderModel = {
  /** Design tokens for the page (what Layout used to compute inline). */
  theme: any
  /** Non-classic variants only; empty for every legacy theme. */
  variants: Variants
  /** Arabic heading face from the manifest (Theme Store themes), else null. */
  headingArabic: string | null
  /** The design system being rendered: "sedra" for the Sedra default theme (theme-sedra.ts), else null (every other theme). */
  design: "sedra" | null
  /** The live campaign overlay, or null (rendered by the Commerce Calendar deliverable). */
  campaign: NonNullable<NonNullable<SiteResponse>["campaign"]> | null
}

/** Design tokens: the website configuration being shown (published, or the draft in a preview) over the tenant record. */
export function themeTokens(tenant: any, config: any) {
  const b = config?.branding
  return b ? { ...(tenant.theme ?? {}), colors: b.colors, radius: b.radius, font_latin: b.font_latin, font_arabic: b.font_arabic, heading_font: b.heading_font, gradient: b.gradient, button_style: b.button_style, type_scale: b.type_scale, motion: b.motion, header: b.header, spacing: b.spacing, art: b.art } : tenant.theme ?? {}
}

export function resolveRender(tenant: any, site: SiteResponse): RenderModel {
  const variants: Variants = {}
  const declared = site?.theme?.manifest?.variants ?? {}
  for (const k of VARIANT_SLOTS) { const v = declared[k]; if (typeof v === "string" && v !== "classic" && /^[a-z0-9_]{1,20}$/.test(v)) variants[k] = v }
  const ha = site?.theme?.manifest?.fonts?.heading_arabic
  let theme = themeTokens(tenant, site?.config ?? null)
  // Manifest-aware payloads carry the theme being shown (the published version's, or the previewed one): its layout
  // wins over the tenant record, which is only synced at publish time.
  const layout = site?.theme?.manifest ? site.theme.layout : undefined
  if ((layout === "grid" || layout === "editorial") && layout !== theme.layout) theme = { ...theme, layout }
  return { theme, variants, design: site?.theme?.id === "sedra" ? "sedra" : null, headingArabic: typeof ha === "string" && /^[A-Za-z0-9 ]{1,40}$/.test(ha) ? ha : null, campaign: site?.campaign ?? null }
}

/** Body classes for the variants (` tsv v-<slot>-<value>`; tsv marks a Theme Store theme); empty for legacy themes. */
export const variantClasses = (v: Variants) => {
  const c = VARIANT_SLOTS.filter((k) => v[k]).map((k) => ` v-${k.replace(/_/g, "-")}-${v[k]!.replace(/_/g, "-")}`).join("")
  return c ? ` tsv${c}` : ""
}
