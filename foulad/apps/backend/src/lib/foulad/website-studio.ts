import { FEATURE_ICONS, SECTION_ANIMATIONS, Section } from "./website"
import { PLATFORM_MEDIA_BASE, PRESET_IDS, SEDRA_PRESETS, SEDRA_THEME_ID, platformImage } from "./themes"
import { PROFILE_OWNED_BRANDING_KEYS, PROFILE_OWNED_SITE_KEYS } from "./apple-fm/shapes"

/**
 * Website Studio contract (docs/contracts/website-studio.md, proposed for Apple Build 17, TRACKER D17). One additive
 * description of how an editor addresses the website: stable ids, schema paths, design tokens, section operations,
 * pages, media, navigation and theme switching. Everything here is derived from the live schemas (nothing is stated
 * twice), and it only describes; the editing endpoints are the existing ones (website.update_draft with if_revision).
 */
export const STUDIO_VERSION = 1

const sectionTypes = () => (Section.options as any[]).map((o) => String(o.shape.type.value))

/** Themes whose storefront renders data-sedra-id / data-sedra-path (one list, read by website.themes.list and here). */
export const STUDIO_THEME_IDS: readonly string[] = [SEDRA_THEME_ID]
export const isStudioTheme = (id: string) => STUDIO_THEME_IDS.includes(id)

/** Website paths that belong to the business profile: the same lists that produce profile_owned_key on a draft write. */
export const profileOwnedPaths = () => [...PROFILE_OWNED_BRANDING_KEYS.map((k) => `/branding/${k}`), ...PROFILE_OWNED_SITE_KEYS.map((k) => `/${k}`)]

type FieldDesc = { type: string; localized: boolean; optional: boolean; values?: string[]; item?: FieldDesc | Record<string, FieldDesc> }
const defOf = (s: any) => s?._zod?.def ?? s?.def ?? {}
/** A localized text is the strict object {en, ar} built by L() in website.ts. */
const isLocalized = (s: any) => defOf(s).type === "object" && Object.keys(defOf(s).shape ?? {}).sort().join(",") === "ar,en"

/** Describes one field of a section schema from its zod definition (never restated by hand, so it cannot drift). */
export function describeField(schema: any): FieldDesc {
  let s = schema
  let optional = false
  for (;;) {
    const d = defOf(s)
    if (d.type === "optional" || d.type === "nullable" || d.type === "default" || d.type === "prefault") { optional = true; s = d.innerType; continue }
    if (d.type === "pipe") { s = d.in; continue }
    break
  }
  const d = defOf(s)
  if (isLocalized(s)) return { type: "text", localized: true, optional }
  if (d.type === "enum") return { type: "enum", localized: false, optional, values: Object.values(d.entries ?? {}).map(String) }
  if (d.type === "literal") return { type: "literal", localized: false, optional, values: (d.values ?? []).map(String) }
  if (d.type === "array") {
    const el = d.element
    const item = defOf(el).type === "object" && !isLocalized(el) ? describeObject(el) : describeField(el)
    return { type: "array", localized: false, optional, item }
  }
  if (d.type === "object") return { type: "object", localized: false, optional, item: describeObject(s) }
  return { type: String(d.type ?? "unknown"), localized: false, optional }
}

function describeObject(schema: any): Record<string, FieldDesc> {
  const shape = defOf(schema).shape ?? {}
  return Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, describeField(v)]))
}

/** Element fields of every section type, keyed by type: { field: { type, localized, optional, values?, item? } }. */
export const sectionFields = () =>
  Object.fromEntries((Section.options as any[]).map((o) => {
    const { type: _t, ...rest } = describeObject(o)
    return [String(o.shape.type.value), rest]
  }))

export function studioContract() {
  return {
    studio_version: STUDIO_VERSION,
    status: "proposed",
    proposed_for: "Sedra Apple Build 17 (Website Studio, TRACKER D17)",
    addressing: {
      id_attribute: "data-sedra-id",
      path_attribute: "data-sedra-path",
      rendered_by: `The storefront renders both attributes on every editable region of the "${SEDRA_THEME_ID}" theme (preview and published pages). Other themes do not render them.`,
      studio_themes: [...STUDIO_THEME_IDS],
      studio_themes_note: "website.themes.list and website.themes.get carry studio: true for these themes.",
      path_syntax: "JSON pointer into the website configuration (website.get draft). A segment starting with @ selects the array item whose id equals the rest of the segment, so a path survives reordering; a numeric segment is a plain index.",
      id_syntax: { section: "<section id>", element: "<section id>:<field or item-N>", global: ["header", "header.logo", "announcement", "footer"] },
      examples: [
        { id: "sec_ab12", path: "/home/sections/@sec_ab12" },
        { id: "sec_ab12:title", path: "/home/sections/@sec_ab12/title" },
        { id: "sec_cd34:item-0", path: "/home/sections/@sec_cd34/items/0" },
        { id: "header", path: "/navigation/header" },
        { id: "announcement", path: "/announcement" },
      ],
      stability: "Section and navigation ids are assigned by Core on the first save (withIds) and never change; element ids are derived from them. Duplicating a section yields a new id.",
    },
    tokens: {
      path: "/branding",
      colors: { path: "/branding/colors", keys: ["primary", "accent", "background", "surface", "text", "muted"], note: "Contrast is enforced when the page renders; the stored palette is never altered." },
      type: { font_latin: "/branding/font_latin", font_arabic: "/branding/font_arabic", heading_font: "/branding/heading_font", type_scale: { path: "/branding/type_scale", values: ["compact", "comfortable", "large"] } },
      radius: { path: "/branding/radius", format: "<n>px, 0 to 99", note: "The Sedra theme derives its radius scale (sm, md, lg, xl, 2xl) from this one value." },
      spacing: { path: "/branding/spacing", values: ["compact", "comfortable", "spacious"], note: "Gap between sections (Sedra theme)." },
      motion: { path: "/branding/motion", values: ["none", "subtle", "expressive"], note: "Visitors who prefer reduced motion never see animation." },
      buttons: { path: "/branding/button_style", values: ["rounded", "pill", "square"] },
      header: { path: "/branding/header", keys: { style: ["solid", "light", "transparent"], sticky: "boolean" } },
      numerals: { source: "tenant settings (business.profile.update, owner)", key: "numerals", values: ["latin", "arab"], default: "latin", note: "Digits on Arabic pages: Western 0-9 (default, also in English) or Arabic-Indic. BHD keeps three decimals and the decimal point stays ASCII in both. Sent to storefronts as tenant.numerals; not part of the website configuration, so a theme switch never changes it." },
      appearance: { path: "/branding/appearance", values: ["light", "dark", "system"], default: "light", note: "Colour appearance of the storefront. Absent means light. system follows the shopper's device setting; dark is always dark. The storefront has no shopper-facing toggle." },
      logo_dark: { path: "/branding/logo_dark", format: "media library URL, same shape as /branding/logo_url (https)", note: "Optional logo for dark surfaces. When the storefront is dark (appearance dark, or system on a dark device) it is used when set; otherwise the regular logo is shown on a light plate so it stays visible." },
      artwork: { path: "/branding/art", values: [...PRESET_IDS], note: "In-house artwork set (hero illustration, product placeholders, empty states). Sedra theme." },
    },
    sections: {
      home_path: "/home/sections",
      page_path: "/pages/@<slug>/sections",
      types: sectionTypes(),
      fields: sectionFields(),
      fields_note: "Per section type, every field with its type (text, enum, string, number, boolean, array, object, ...), localized (true means {en, ar}), optional, and values for enums. Derived from the live section schemas.",
      common_fields: { id: "string, assigned by Core", anchor: "string, link target (#anchor)", hidden: "boolean, true hides the section without deleting it", style: { background: ["default", "surface", "primary", "accent", "gradient", "dark"], align: ["start", "center"], spacing: ["compact", "normal", "spacious"], width: ["contained", "full"], animation: [...SECTION_ANIMATIONS] } },
      layout_variants: { hero: ["center", "split", "overlay"], product_collection: ["grid", "carousel"], gallery: ["grid", "masonry", "carousel"], note: "A hero without an image on the Sedra theme shows the artwork set; layout center opts out of the artwork." },
      feature_icons: [...FEATURE_ICONS],
      operations: {
        reorder: "Send the whole /home/sections (or page sections) array in the new order.",
        duplicate: "Insert a copy of the section object (without its id) after the original; Core assigns the new id on save.",
        hide_show: "Set or clear hidden on the section.",
        delete: "Remove the item from the array.",
        add: "Insert a section object of an allowed type; get the allowed types for a theme from website.generation_schema (allowed_sections).",
        allowed_sections_source: "website.generation_schema (target site), allowed_sections. The studio contract does not repeat it.",
        save: "website.update_draft with the whole top-level key (home, pages, branding, navigation) and if_revision; 409 revision_conflict when the draft changed.",
      },
    },
    catalog: { path: "/catalog", unavailable_products: { path: "/catalog/unavailable_products", values: ["hide", "end", "show"], default: "show", note: "Products that cannot be bought now. hide: left out of listings, search, rails and recommendations. end: listed after available ones everywhere. show (absent): the earlier behaviour. A direct product URL always works and shows the sold-out state; checkout always refuses unavailable stock; real stock is never changed." } },
    pages: { path: "/pages", item: { slug: "a-z, 0-9, hyphen, unique", title: "localized", sections: "same section types as home", seo: "optional" }, limits: { pages: 30, sections_per_page: 30 } },
    media: { fields: ["branding.logo_url", "branding.logo_dark", "branding.favicon_url", "seo.image_url", "hero.image_url", "hero.image_mobile_url", "image_banner.image_url", "image_banner.image_mobile_url", "split.image_url", "gallery.images[].url"], rule: "https URLs from the media library (media.search, media.import_url, media.upload_url_create); use media.replace_in_draft to swap an image everywhere it is used.", default_images: {
      note: "The Sedra theme's default photographs are ordinary media references: replace the value at the path with a media library URL (or restore a default). Each is a wide desktop crop (image_url) and a portrait mobile crop (image_mobile_url).",
      base: PLATFORM_MEDIA_BASE,
      fields: { hero: ["/home/sections/@<id>/image_url", "/home/sections/@<id>/image_mobile_url"], image_banner: ["/home/sections/@<id>/image_url", "/home/sections/@<id>/image_mobile_url"] },
      crops: { desktop: { ratio: "16:7", widths: [480, 960, 1600], format: "webp", suffix: "-d-w<width>.webp" }, mobile: { ratio: "4:5 (banners 1:1 on phones)", widths: [480, 960], format: "webp", suffix: "-m-w<width>.webp" } },
      presets: Object.fromEntries(PRESET_IDS.map((id) => [id, { hero: { desktop: platformImage(SEDRA_PRESETS[id].images.hero, "d", 1600), mobile: platformImage(SEDRA_PRESETS[id].images.hero, "m", 960) }, banners: SEDRA_PRESETS[id].images.banners.map((b) => ({ desktop: platformImage(b.name, "d", 1600), mobile: platformImage(b.name, "m", 960), title: b.title })) }])),
      licences: "docs/evidence/sedra-theme/LICENSES.md",
    },
    product_photos: "Products show the merchant's own photos from the catalogue; without one the theme shows its artwork placeholder." },
    navigation: { header: "/navigation/header", footer: "/navigation/footer", item: { id: "assigned by Core", label: "localized", href: "relative path, https URL, mailto: or tel:" }, limits: { header: 12, footer: 20 } },
    theme_switching: {
      capability: "website.apply_template",
      input: { theme_id: "target theme", mode: "switch", keep_colors: "boolean", motion: "optional" },
      guarantee: "mode=switch keeps every section, page, navigation item, text, SEO, contact and media value exactly, changes only the design tokens (colours, type, radius, spacing, artwork) to the target theme's, and returns warnings for any section the target theme does not support (kept, never dropped). The default mode (replace) rebuilds the home page from the theme's preset and is for first setup.",
      preview: "website.preview_link with theme_id shows another theme without changing the draft.",
    },
    presets: PRESET_IDS.map((id) => ({ id, name: SEDRA_PRESETS[id].name, art: SEDRA_PRESETS[id].art, accent: SEDRA_PRESETS[id].accent, home_order: SEDRA_PRESETS[id].order })),
    profile_owned: { paths: profileOwnedPaths(), code: "profile_owned_key", note: "These values belong to the business profile (business.profile.update). A draft write that changes them is refused for AI with profile_owned_key; editors should send people to the business profile." },
    sample_content: "Starter copy is generic navigation text only. Sample products, reviews or prices never enter a draft or a published site; they exist only in preview fixtures.",
  }
}
