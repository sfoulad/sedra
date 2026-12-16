import { z } from "zod"

/**
 * Theme manifests (Theme Store, D4): repo data at themes/manifests/<id>/<version>.json, immutable once released.
 * A manifest supplies the structural layer of a website (layout, variants, limits, starter sections, default tokens).
 * The merchant's SiteConfig (colours, fonts, sections) sits on top of it, and a campaign overlay on top of that
 * (see resolver.ts). Manifests are validated when this module loads (boot) and in CI (themes.unit.spec.ts).
 */

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const L = z.object({ en: z.string().min(1).max(120), ar: z.string().min(1).max(120) }).strict()
const LD = z.object({ en: z.string().min(1).max(300), ar: z.string().min(1).max(300) }).strict()

/**
 * The storefront variant vocabulary. Each value maps to CSS classes in the storefront (no per-theme code).
 * "classic" is the rendering every legacy theme had before manifests existed.
 */
export const VARIANTS = {
  header: ["classic", "minimal", "centered", "search"],
  hero: ["classic", "none", "image_4x5", "compact"],
  product_card: ["classic", "compact", "editorial", "dense"],
  product_collection: ["classic", "grid_2", "rail_peek", "dense_grid"],
  category_grid: ["classic", "chips", "rail"],
  features: ["classic", "inline", "list"],
  announcement: ["classic", "slim"],
} as const
export type VariantSlot = keyof typeof VARIANTS
/** Highest variant vocabulary the storefront in this repository renders (manifests declare what they need). */
export const STOREFRONT_VARIANTS_VERSION = 2

const Variants = z.object({
  header: z.enum(VARIANTS.header), hero: z.enum(VARIANTS.hero), product_card: z.enum(VARIANTS.product_card),
  product_collection: z.enum(VARIANTS.product_collection), category_grid: z.enum(VARIANTS.category_grid),
  features: z.enum(VARIANTS.features), announcement: z.enum(VARIANTS.announcement),
}).strict()

export const ThemeManifest = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{1,39}$/),
  version: z.number().int().min(1),
  name: L,
  description: LD,
  layout: z.enum(["grid", "editorial"]),
  modules: z.array(z.string().max(40)).max(10),
  sections: z.array(z.string().max(40)).min(1).max(40),
  defaults: z.object({
    colors: z.object({ primary: hex, accent: hex, background: hex, surface: hex, text: hex, muted: hex }).strict(),
    radius: z.string().regex(/^\d{1,2}px$/),
    font_latin: z.string().max(40),
    font_arabic: z.string().max(40),
    heading_font: z.string().max(40).optional(),
    /** Arabic heading face (render-only; the merchant's branding has one Arabic font for body text). */
    heading_font_arabic: z.string().max(40).optional(),
    button_style: z.enum(["rounded", "pill", "square"]).optional(),
    type_scale: z.enum(["compact", "comfortable", "large"]).optional(),
    motion: z.enum(["none", "subtle", "expressive"]).optional(),
    /** Section rhythm token (Website Studio): the gap between sections. Added with the Sedra theme; optional. */
    spacing: z.enum(["compact", "comfortable", "spacious"]).optional(),
    /** Artwork set of the Sedra theme (storefront art.tsx). Optional; other themes leave it out. */
    art: z.enum(["retail", "cafe", "beauty", "services", "fashion"]).optional(),
  }).strict(),
  variants: Variants,
  limits: z.object({
    default_sections_max: z.number().int().min(1).max(30),
    banner_max_height_mobile_px: z.number().int().min(60).max(400),
    announcement_max_chars: z.number().int().min(20).max(200),
    featured_max_products: z.number().int().min(1).max(48),
    home_sections_max: z.number().int().min(1).max(30),
  }).strict(),
  /** Validated against the website Section schema by validateStarterSections() (website.ts owns that schema). */
  starter_sections: z.array(z.record(z.string(), z.unknown())).max(30),
  tags: z.object({ industries: z.array(z.string().max(40)).max(20), collections: z.array(z.string().max(40)).max(10) }).strict(),
  min_storefront_variants: z.number().int().min(1),
  released_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict()
export type ThemeManifestT = z.infer<typeof ThemeManifest>

/** The legacy theme shape (Sedra-Apple Builds 12-15 decode it strictly: same names, same types, same order). */
export type LegacyTheme = { id: string; version: number; name: string; description: string; layout: "grid" | "editorial"; modules: string[]; sections: string[]; defaults: { colors: Record<string, string>; radius: string; font_latin: string; font_arabic: string } }

/** Projects a manifest onto the legacy theme object, key for key as the code-defined themes were. */
export function legacyTheme(m: ThemeManifestT): LegacyTheme {
  const d = m.defaults
  return { id: m.id, version: m.version, name: m.name.en, description: m.description.en, layout: m.layout, modules: [...m.modules], sections: [...m.sections], defaults: { colors: { ...d.colors }, radius: d.radius, font_latin: d.font_latin, font_arabic: d.font_arabic } }
}

/**
 * The render subset the store route sends with the site (`site.theme.manifest`): what the storefront needs to map
 * variants to CSS and apply limits. No starter sections, tags or copy.
 */
export function manifestRender(m: ThemeManifestT) {
  return {
    version: m.version,
    variants: { ...m.variants },
    limits: { banner_max_height_mobile_px: m.limits.banner_max_height_mobile_px, announcement_max_chars: m.limits.announcement_max_chars, featured_max_products: m.limits.featured_max_products },
    ...(m.defaults.heading_font_arabic ? { fonts: { heading_arabic: m.defaults.heading_font_arabic } } : {}),
    min_storefront_variants: m.min_storefront_variants,
  }
}

/** Parses every manifest; throws (fails boot and CI) on any invalid, duplicate or mis-filed manifest. */
export function loadManifests(raw: { file: string; data: unknown }[]): ThemeManifestT[] {
  const out: ThemeManifestT[] = []
  const seen = new Set<string>()
  for (const { file, data } of raw) {
    const p = ThemeManifest.safeParse(data)
    if (!p.success) throw new Error(`Invalid theme manifest ${file}: ${p.error.issues.slice(0, 5).map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`)
    const m = p.data
    if (file !== `${m.id}/${m.version}.json`) throw new Error(`Theme manifest ${file} must be filed as ${m.id}/${m.version}.json`)
    const key = `${m.id}@${m.version}`
    if (seen.has(key)) throw new Error(`Duplicate theme manifest ${key}`)
    seen.add(key)
    if (m.starter_sections.length > m.limits.default_sections_max) throw new Error(`Theme manifest ${key}: more starter sections than default_sections_max`)
    for (const s of m.starter_sections) if (!m.sections.includes(String(s.type))) throw new Error(`Theme manifest ${key}: starter section "${String(s.type)}" is not a supported section`)
    out.push(m)
  }
  return out
}

/** Validates starter sections with the website Section schema (passed in to avoid an import cycle with website.ts). */
export function validateStarterSections(manifests: ThemeManifestT[], section: z.ZodTypeAny) {
  for (const m of manifests) m.starter_sections.forEach((s, i) => {
    const p = section.safeParse(s)
    if (!p.success) throw new Error(`Theme manifest ${m.id}@${m.version}: starter_sections[${i}] is invalid: ${p.error.issues.slice(0, 3).map((x) => `${x.path.join(".")} ${x.message}`).join("; ")}`)
  })
}

/** Latest version of each theme, in catalogue order (the order of the input list's first appearance). */
export function latestOf(manifests: ThemeManifestT[]): ThemeManifestT[] {
  const byId = new Map<string, ThemeManifestT>()
  for (const m of manifests) { const cur = byId.get(m.id); if (!cur || m.version > cur.version) byId.set(m.id, m) }
  return [...byId.values()]
}
