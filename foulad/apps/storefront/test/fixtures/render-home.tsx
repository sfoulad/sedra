/**
 * Test-only render entry (bundled by esbuild in test/theme-golden.test.mjs): renders a storefront home page for a
 * theme with fixed data, through the same Layout and Sections the worker uses. No network, no clock (the footer
 * year is normalised by the test).
 */
import { Layout, type Ctx } from "../../src/views"
import { Sections } from "../../src/site"
import { t } from "../../src/i18n"
import { resolveRender } from "../../src/theme"

const img = (n: number) => `https://media.sedra.one/media/qa-shop/uploads/${String(n).padStart(16, "0")}-o.jpg`
export const PRODUCTS = Array.from({ length: 8 }, (_, i) => ({
  id: `prod_${i + 1}`, handle: `item-${i + 1}`, title: `Item ${i + 1}`, metadata: { title_ar: `منتج ${i + 1}` },
  thumbnail: i === 7 ? null : img(i + 1),
  variants: [{ calculated_price: { calculated_amount: 1.5 + i, currency_code: "bhd" }, manage_inventory: true, inventory_quantity: i === 2 ? 0 : i === 3 ? 4 : 50 }],
}))
export const CATEGORIES = [{ id: "pcat_1", name: "Tea", name_ar: "شاي" }, { id: "pcat_2", name: "Coffee", name_ar: "قهوة" }, { id: "pcat_3", name: "Gifts", name_ar: "هدايا" }]

/** Every section type the engine renders, with every style option somewhere, so the golden covers all CSS paths. */
export function homeSections() {
  return [
    { type: "hero", id: "sec_h", eyebrow: { en: "New season", ar: "موسم جديد" }, title: { en: "Welcome", ar: "أهلًا" }, subtitle: { en: "Fresh every day", ar: "طازج كل يوم" }, cta: { label: { en: "Shop now", ar: "تسوّق الآن" }, href: "/products" }, cta_secondary: { label: { en: "Contact", ar: "تواصل" }, href: "/#contact" }, layout: "center", style: { background: "gradient", align: "center", spacing: "spacious", animation: "rise" } },
    { type: "announcement", id: "sec_a", text: { en: "Free pickup today", ar: "استلام مجاني اليوم" } },
    { type: "features", id: "sec_f", items: [{ icon: "delivery", title: { en: "Delivery", ar: "توصيل" }, text: { en: "Across Bahrain", ar: "في البحرين" } }, { icon: "payment", title: { en: "Cash on delivery", ar: "الدفع عند التوصيل" } }], style: { animation: "stagger" } },
    { type: "category_grid", id: "sec_c", title: { en: "Shop by category", ar: "تسوّق حسب الفئة" }, limit: 8, style: { animation: "fade" } },
    { type: "product_collection", id: "sec_p1", title: { en: "Featured", ar: "مختارات" }, limit: 8, layout: "grid", cta: { label: { en: "View all", ar: "عرض الكل" }, href: "/products" }, style: { animation: "stagger" } },
    { type: "product_collection", id: "sec_p2", title: { en: "Tea", ar: "شاي" }, category_id: "pcat_1", limit: 8, layout: "carousel", style: { background: "surface", animation: "fade" } },
    { type: "split", id: "sec_s", title: { en: "Our story", ar: "قصتنا" }, text: { en: "Line one\n\nLine two", ar: "سطر\n\nسطر" }, image_url: img(20), image_side: "start", cta: { label: { en: "Read", ar: "اقرأ" }, href: "/pages/about" }, style: { background: "primary", width: "full", animation: "slide" } },
    { type: "image_banner", id: "sec_b", image_url: img(21), href: "/products", title: { en: "Gifts", ar: "هدايا" }, subtitle: { en: "For everyone", ar: "للجميع" }, style: { background: "accent", animation: "zoom" } },
    { type: "gallery", id: "sec_g", title: { en: "Gallery", ar: "معرض" }, images: [{ url: img(22) }, { url: img(23), alt: { en: "Cup", ar: "كوب" } }], layout: "masonry", style: { background: "dark" } },
    { type: "text", id: "sec_t", title: { en: "About", ar: "عنّا" }, body: { en: "We sell tea.\nAnd coffee.", ar: "نبيع الشاي." }, style: { align: "center", spacing: "compact" } },
    { type: "testimonials", id: "sec_q", items: [{ quote: { en: "Great", ar: "رائع" }, author: { en: "Sara", ar: "سارة" } }] },
    { type: "cta_band", id: "sec_cb", title: { en: "Visit us", ar: "زورونا" }, cta: { label: { en: "Directions", ar: "الاتجاهات" }, href: "/#contact" } },
    { type: "faq", id: "sec_q2", items: [{ q: { en: "Do you deliver?", ar: "هل توصلون؟" }, a: { en: "Yes.", ar: "نعم." } }] },
    { type: "booking_cta", id: "sec_bk", title: { en: "Book", ar: "احجز" }, text: { en: "Pick a time", ar: "اختر وقتًا" } },
    { type: "contact", id: "sec_ct", anchor: "contact", title: { en: "Visit or contact us", ar: "زورونا أو تواصلوا معنا" }, style: { background: "surface" } },
  ]
}

export type ThemeFixture = { id: string; layout: string; defaults: { colors: Record<string, string>; radius: string; font_latin: string; font_arabic: string } }

/** The published configuration a merchant gets from the theme's defaults (plus the professional-draft tokens). */
export function siteFor(theme: ThemeFixture, extra: Record<string, unknown> = {}) {
  const c = theme.defaults.colors
  return {
    branding: { store_name: { en: "QA Shop", ar: "متجر الاختبار" }, colors: c, radius: theme.defaults.radius, font_latin: theme.defaults.font_latin, font_arabic: theme.defaults.font_arabic, gradient: { from: c.primary, to: c.accent, angle: 135 }, button_style: theme.layout === "editorial" ? "square" : "pill", motion: "subtle", type_scale: "comfortable", header: { style: "solid", sticky: true } },
    announcement: { en: "Order by 2 pm for same-day delivery", ar: "اطلب قبل الثانية للتوصيل في نفس اليوم" },
    seo: {}, contact: { email: "hello@example.com", phone: "+973 1700 0000", address: { en: "Manama", ar: "المنامة" } }, social: [{ network: "instagram", url: "https://instagram.com/example" }],
    navigation: { header: [{ id: "nav_1", label: { en: "Contact", ar: "تواصل" }, href: "/#contact" }], footer: [] }, footer: { show_locations: true },
    home: { sections: homeSections() }, pages: [],
    ...extra,
  }
}

/** Renders the home page HTML for a theme (site response shape: { mode, theme, config }). */
export function renderHome(theme: ThemeFixture, locale: "en" | "ar", siteResponse?: any) {
  // Legacy manifests are all "classic" (what the backend sends since Theme Store v1).
  const classic = { version: 1, variants: { header: "classic", hero: "classic", product_card: "classic", product_collection: "classic", category_grid: "classic", features: "classic", announcement: "classic" }, limits: { banner_max_height_mobile_px: 140, announcement_max_chars: 90, featured_max_products: 8 }, min_storefront_variants: 1 }
  const site = siteResponse ?? { mode: "published", version: 3, theme: { id: theme.id, version: 1, layout: theme.layout, manifest: classic }, config: siteFor(theme) }
  const tenant = { id: "ten_qa", name: "QA Shop", name_ar: "متجر الاختبار", region_id: "reg_1", currency_code: "bhd", default_locale: "en", demo_data: false, theme: { colors: theme.defaults.colors, radius: theme.defaults.radius, font_latin: theme.defaults.font_latin, font_arabic: theme.defaults.font_arabic, layout: theme.layout, logo_text: { en: "QA Shop" } }, content: {} }
  const ctx: Ctx = { tenant, locale, t: t(locale), path: "/", cartCount: 2, loggedIn: false, origin: "https://sedra.one/qa-shop", site: site.config, preview: site.mode === "preview", render: resolveRender(tenant, site) }
  const sections = site.config.home.sections
  const products: Record<number, any[]> = {}
  sections.forEach((s: any, i: number) => { if (s.type === "product_collection") products[i] = s.category_id ? PRODUCTS.slice(0, 4) : PRODUCTS })
  return String(<Layout ctx={ctx} title="QA Shop"><Sections ctx={ctx} sections={sections} products={products} categories={CATEGORIES} /></Layout>)
}
export { themeTokens } from "../../src/views"
export { VARIANT_CSS } from "../../src/theme-css"

/** D5: the home page with a campaign in the resolver's slot (the bar, the accent and the after_hero slot). */
export { SectionsWithCampaign, CampaignSlot, liveCampaign, textOn, featuredQuery, inStock, campaignPreviewCookieStale } from "../../src/campaign"
import { CampaignSlot as Slot, SectionsWithCampaign as WithSlot } from "../../src/campaign"
export function renderCampaignHome(theme: ThemeFixture, locale: "en" | "ar", campaign: any, opts: { preview?: boolean; products?: any[] } = {}) {
  const site = { mode: "published", version: 3, theme: { id: theme.id, version: 1, layout: theme.layout }, config: siteFor(theme), campaign }
  const tenant = { id: "ten_qa", name: "QA Shop", name_ar: "متجر الاختبار", region_id: "reg_1", currency_code: "bhd", default_locale: "en", demo_data: false, theme: { colors: theme.defaults.colors, radius: theme.defaults.radius, font_latin: theme.defaults.font_latin, font_arabic: theme.defaults.font_arabic, layout: theme.layout, logo_text: { en: "QA Shop" } }, content: {} }
  const ctx: Ctx = { tenant, locale, t: t(locale), path: "/", cartCount: 2, loggedIn: false, origin: "https://sedra.one/qa-shop", site: site.config, preview: false, render: resolveRender(tenant, site as any), ...(opts.preview ? { campaignPreview: true } : {}) }
  const sections = site.config.home.sections
  const products: Record<number, any[]> = {}
  sections.forEach((s: any, i: number) => { if (s.type === "product_collection") products[i] = s.category_id ? PRODUCTS.slice(0, 4) : PRODUCTS })
  return String(<Layout ctx={ctx} title="QA Shop"><WithSlot ctx={ctx} sections={sections} products={products} categories={CATEGORIES} slot={<Slot ctx={ctx} c={campaign} products={opts.products ?? PRODUCTS.slice(0, 4)} />} /></Layout>)
}
