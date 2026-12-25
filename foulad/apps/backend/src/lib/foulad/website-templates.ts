import { Modules } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { WEBSITE_MODULE } from "../../modules/website"
import { assertThemeSelectable, DEFAULT_THEME_ID, draftRevision, getSite, SiteConfig, themeOf, THEMES, updateDraft, type SiteConfigT } from "./website"
import { tenantCategoryIds, scopedProductIds } from "./scope"
import { listOptions } from "./capabilities/delivery"
import { offlineConfig } from "./offline-payments"
import { FouladError } from "./errors"
import { numeralsOfTenant } from "./numerals"
import { deliveryFeature, pickupFeature } from "./website-claims"
import { activeModules } from "./business-modules"
import { manifestOf, presetOf, sedraBranding, sedraSections, starterSections, SEDRA_THEME_ID } from "./themes"

/**
 * Professional starting websites built from the business's REAL data: its name, logo, categories, products,
 * delivery options, pickup points and enabled payment methods. Nothing is invented: a feature appears only
 * when it is true for the business (for example "Cash on delivery" only when that method is enabled). The result
 * is an ordinary draft in the one website configuration format, editable in the Sedra app and by AI.
 */
type C = any

/**
 * `industry` picks the Sedra preset (default: the business's own industry). `mode: "switch"` is a theme switch that
 * preserves content: the draft's sections, pages, navigation, texts, SEO, contact and media are kept exactly and only
 * the design tokens (colours, type, radius, spacing, artwork) change to the target theme's. Sections the target theme
 * does not support are kept and reported as warnings by updateDraft (never dropped silently).
 */
export type DraftOptions = { theme_id?: string; keep_colors?: boolean; motion?: "none" | "subtle" | "expressive"; industry?: string; mode?: "replace" | "switch" }

/** The design tokens of a theme (what a theme switch changes; never content). */
export function themeTokensOf(theme: any, industry: string | null | undefined) {
  if (theme.id === SEDRA_THEME_ID) return sedraBranding(presetOf(industry))
  const d: any = manifestOf(theme.id)?.defaults ?? theme.defaults
  return { colors: d.colors, radius: d.radius, font_latin: d.font_latin, font_arabic: d.font_arabic, ...(d.heading_font ? { heading_font: d.heading_font } : {}), ...(d.button_style ? { button_style: d.button_style } : {}), ...(d.type_scale ? { type_scale: d.type_scale } : {}), ...(d.motion ? { motion: d.motion } : {}) }
}

export async function professionalDraft(c: C, tenantId: string, o: DraftOptions = {}): Promise<{ theme_id: string; draft: SiteConfigT; facts_used: string[] }> {
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const site = await getSite(c, tenantId)
  const theme = themeOf(o.theme_id ?? site.theme_id) ?? THEMES[0]
  if (!theme) throw new FouladError("invalid_input", "Unknown theme")
  if (o.theme_id) assertThemeSelectable(site, o.theme_id)
  const cur = String(t.default_currency_code ?? "bhd")
  const prev: any = site.draft ?? {}
  const facts: string[] = []
  const industry = o.industry ?? (t.industry as string | null) ?? null
  if (o.mode === "switch") {
    const tokens: any = themeTokensOf(theme, industry)
    if (o.keep_colors || !tokens.colors) delete tokens.colors
    const keep = { ...(prev.branding ?? {}) }
    // Tokens that belong to another theme's design system are cleared so they cannot leak into this one.
    for (const k of ["gradient", "art", "spacing", "heading_font", "button_style", "type_scale", "header"]) if (!(k in tokens)) delete keep[k]
    const draft = SiteConfig.parse({ ...prev, branding: { ...keep, ...tokens, ...(o.motion ? { motion: o.motion } : {}) } })
    return { theme_id: theme.id, draft, facts_used: ["content preserved", "design tokens of the new theme applied"] }
  }
  const name = prev.branding?.store_name ?? { en: t.name, ...(t.settings?.name_ar ? { ar: t.settings.name_ar } : {}) }

  const ctx = { container: c, tenantId, actor: { type: "user", id: "system", platformAdmin: false, scopes: "*", memberships: {} }, vendorId: null }
  const catIds = await tenantCategoryIds(c, tenantId)
  const cats = catIds.length ? await c.resolve(Modules.PRODUCT).listProductCategories({ id: catIds, is_active: true }, { take: 50 }) : []
  const productIds = await scopedProductIds(ctx as any)
  const options = await listOptions(ctx, undefined, { shopper: true }).catch(() => [] as any[])
  const delivery = options.filter((x: any) => x.enabled && x.kind === "delivery")
  const pickup = options.filter((x: any) => x.enabled && x.kind === "pickup")
  const pay = offlineConfig(t)

  const features: any[] = []
  if (delivery.length) {
    features.push(deliveryFeature(delivery, cur, numeralsOfTenant(t)))
    facts.push(`delivery options (${delivery.length})`)
  }
  if (pickup.length) {
    features.push(pickupFeature(pickup[0]))
    facts.push(`pickup points (${pickup.length})`)
  }
  if (pay.cash_on_delivery?.enabled) { features.push({ icon: "payment", title: { en: "Cash on delivery", ar: "الدفع عند التوصيل" } }); facts.push("cash on delivery enabled") }
  else if (pay.bank_transfer?.enabled) { features.push({ icon: "payment", title: { en: "Bank transfer", ar: "تحويل بنكي" } }); facts.push("bank transfer enabled") }

  if (theme.id === SEDRA_THEME_ID) {
    // The Sedra default theme: the industry preset's sections and tokens, filled with the business's real data only.
    const preset = presetOf(industry)
    const mods = await activeModules(c, tenantId)
    const categories = cats.map((k: any) => ({ id: k.id, name: { en: k.name, ...(k.metadata?.name_ar ? { ar: k.metadata.name_ar } : {}) } }))
    if (cats.length >= 2) facts.push(`categories (${cats.length})`)
    if (productIds.length) facts.push(`products (${productIds.length})`)
    const reservations = mods.has("reservations")
    if (reservations) facts.push("reservations module active")
    const contact = prev.contact ?? {}
    facts.push(`industry preset: ${preset.id}`)
    const home = sedraSections(preset, {
      name, subtitle: prev.home?.sections?.find((x: any) => x.type === "hero")?.subtitle ?? prev.seo?.description,
      productCount: productIds.length, categories, features, reservations, reachable: !!(contact.whatsapp || contact.phone || contact.email),
    })
    const b: any = sedraBranding(preset)
    const draft = SiteConfig.parse({
      ...prev,
      branding: { ...(prev.branding ?? {}), store_name: name, ...b, colors: o.keep_colors && prev.branding?.colors ? prev.branding.colors : b.colors, gradient: undefined, motion: o.motion ?? b.motion },
      home: { sections: home },
      // The contact section carries the details, so the footer does not repeat them.
      footer: { ...(prev.footer ?? {}), show_locations: false },
      navigation: prev.navigation?.header?.length ? prev.navigation : { header: [{ label: { en: "Contact", ar: "تواصل" }, href: "/#contact" }], footer: prev.navigation?.footer ?? [] },
    })
    return { theme_id: theme.id, draft, facts_used: facts }
  }

  const manifest = manifestOf(theme.id)
  if (manifest?.starter_sections.length) {
    // Theme Store themes: the manifest's starter sections, filled with the business's real data.
    const rawImages = productIds.length ? (await c.resolve(Modules.PRODUCT).listProducts({ id: productIds.slice(0, 48), status: "published" }, { select: ["id", "title", "thumbnail", "metadata", "status"], take: 24 })).filter((p: any) => p.status === "published" && typeof p.thumbnail === "string" && p.thumbnail.startsWith("https://")).map((p: any) => ({ url: p.thumbnail, alt: { en: p.title, ...(p.metadata?.title_ar ? { ar: p.metadata.title_ar } : {}) } })) : []
    // Product pictures are used only when they are in the business's media library (the one rule for every image URL on a website).
    const libUrls = rawImages.length ? new Set<string>((await c.resolve(WEBSITE_MODULE).listMediaAssets({ tenant_id: tenantId, url: rawImages.map((x: any) => x.url) }, { take: 100, select: ["url"] })).map((a: any) => a.url)) : new Set<string>()
    const images = rawImages.filter((x: any) => libUrls.has(x.url))
    if (cats.length >= 2) facts.push(`categories (${cats.length})`)
    if (productIds.length) facts.push(`products (${productIds.length})`)
    const subtitle = prev.home?.sections?.find((x: any) => x.type === "hero")?.subtitle ?? prev.seo?.description
    const home = starterSections(manifest, { name, subtitle, story: prev.seo?.description, productCount: productIds.length, categories: cats.map((k: any) => ({ id: k.id, name: { en: k.name, ...(k.metadata?.name_ar ? { ar: k.metadata.name_ar } : {}) } })), images, features, reservations: false })
    const d = manifest.defaults
    const colors = o.keep_colors && prev.branding?.colors ? prev.branding.colors : d.colors
    const draft = SiteConfig.parse({
      ...prev,
      branding: { ...(prev.branding ?? {}), store_name: name, colors, radius: d.radius, font_latin: d.font_latin, font_arabic: d.font_arabic, heading_font: d.heading_font, gradient: undefined, button_style: d.button_style, motion: o.motion ?? d.motion ?? "none", type_scale: d.type_scale, header: { style: "light", sticky: true } },
      home: { sections: home },
      navigation: prev.navigation?.header?.length ? prev.navigation : { header: [{ label: { en: "Contact", ar: "تواصل" }, href: "/#contact" }], footer: prev.navigation?.footer ?? [] },
    })
    return { theme_id: theme.id, draft, facts_used: facts }
  }

  const sections: any[] = [{
    type: "hero",
    title: name,
    ...(prev.home?.sections?.find((s: any) => s.type === "hero")?.subtitle ? { subtitle: prev.home.sections.find((s: any) => s.type === "hero").subtitle } : prev.seo?.description ? { subtitle: prev.seo.description } : {}),
    ...(productIds.length ? { cta: { label: { en: "Shop now", ar: "تسوّق الآن" }, href: "/products" } } : {}),
    layout: "center",
    style: { background: "gradient", align: "center", spacing: "spacious", animation: "rise" },
  }]
  if (features.length) sections.push({ type: "features", items: features.slice(0, 4), style: { animation: "stagger", spacing: "normal" } })
  if (cats.length >= 2) { sections.push({ type: "category_grid", title: { en: "Shop by category", ar: "تسوّق حسب الفئة" }, limit: 8, style: { animation: "fade" } }); facts.push(`categories (${cats.length})`) }
  if (productIds.length) {
    sections.push({ type: "product_collection", title: { en: "Featured", ar: "مختارات" }, limit: 8, layout: "grid", cta: { label: { en: "View all", ar: "عرض الكل" }, href: "/products" }, style: { animation: "stagger" } })
    facts.push(`products (${productIds.length})`)
    for (const cat of cats.slice(0, 2)) sections.push({ type: "product_collection", title: { en: cat.name, ...(cat.metadata?.name_ar ? { ar: cat.metadata.name_ar } : {}) }, category_id: cat.id, limit: 8, layout: "carousel", style: { background: "surface", animation: "fade" } })
  }
  if (theme.modules.includes("reservations")) sections.push({ type: "service_list", limit: 8 }, { type: "booking_cta", title: { en: "Book an appointment", ar: "احجز موعدًا" }, style: { background: "gradient" } })
  sections.push({ type: "contact", anchor: "contact", title: { en: "Visit or contact us", ar: "زورونا أو تواصلوا معنا" }, style: { background: "surface" } })

  const colors = o.keep_colors && prev.branding?.colors ? prev.branding.colors : theme.defaults.colors
  const draft = SiteConfig.parse({
    ...prev,
    branding: {
      ...(prev.branding ?? {}),
      store_name: name, colors, radius: theme.defaults.radius, font_latin: theme.defaults.font_latin, font_arabic: theme.defaults.font_arabic,
      gradient: { from: colors.primary, to: colors.accent, angle: 135 }, button_style: theme.layout === "editorial" ? "square" : "pill",
      motion: o.motion ?? "subtle", type_scale: "comfortable", header: { style: "solid", sticky: true },
    },
    home: { sections },
    navigation: prev.navigation?.header?.length ? prev.navigation : { header: [{ label: { en: "Contact", ar: "تواصل" }, href: "/#contact" }], footer: prev.navigation?.footer ?? [] },
  })
  return { theme_id: theme.id, draft, facts_used: facts }
}


/**
 * A newly created business gets a professional website DRAFT from the Sedra default theme and its industry preset
 * (onboarding step). Built with the same machinery as website.apply_template (professionalDraft + updateDraft), from the
 * business's real data only. It is never published: publishing stays a person's decision (website.publish).
 * Idempotent and safe: a website that already has a published version or a recorded draft change (a person's, an
 * assistant's or an earlier run's) is left alone, and any failure is reported but never blocks creating the business.
 */
export async function createStarterDraft(c: C, tenantId: string, industry?: string | null): Promise<{ created: boolean; reason?: string; theme_id?: string; sections?: string[] }> {
  try {
    const site = await getSite(c, tenantId)
    if (site.published_version) return { created: false, reason: "already_published" }
    if (site.draft_changed_by) return { created: false, reason: "draft_already_edited" }
    const p = await professionalDraft(c, tenantId, { theme_id: DEFAULT_THEME_ID, industry: industry ?? undefined })
    // if_revision: the revision read above, so an edit that lands while the draft is being built is never lost (409, reported as a failure).
    await updateDraft(c, tenantId, p.draft as any, p.theme_id, draftRevision(site.draft), { type: "system", id: "onboarding", name: null, channel: "onboarding", assisted_by: "template" })
    return { created: true, theme_id: p.theme_id, sections: p.draft.home.sections.map((x: any) => x.type) }
  } catch (e: any) {
    try { c.resolve("logger")?.warn?.(`[sedra] starter website draft failed for ${tenantId}: ${e?.message ?? e}`) } catch { /* logging is best effort */ }
    return { created: false, reason: "failed" }
  }
}
