/**
 * Sedra default theme: industry presets (pure data and functions, no I/O, so the storefront's evidence fixtures can
 * bundle this file). A preset chooses the artwork set, one accent colour, starter copy (English and Arabic) and the
 * order and layout variants of the home sections for an industry. It never invents facts: the only text it writes is
 * short, generic navigation copy ("Shop now", "Our menu"); products, categories, delivery and payment claims, contact
 * details and the business name always come from the business's own data (website-templates.ts). Fictional sample
 * content (sample products, sample reviews) is preview-only and lives in the storefront's test fixtures, never here.
 * Brand rule: Arabic copy never contains the Latin product name; the product is «سيدرا» everywhere.
 */
type Loc = { en: string; ar: string }
export const SEDRA_THEME_ID = "sedra"
/**
 * The Sedra theme's default photographs: platform-owned files on the media Worker (R2), one hero and two banners per
 * preset, each as a wide desktop crop (-d-w480|960|1600) and a portrait mobile crop (-m-w480|960), WebP. Sources and
 * licences: docs/evidence/sedra-theme/LICENSES.md; the manifest next to the files lists each photo. A default is an
 * ordinary media reference in the draft (image_url, image_mobile_url): the merchant or the Studio replaces it.
 */
export const PLATFORM_MEDIA_BASE = "https://media.sedra.one/media/platform/sedra-theme/"
export const platformImage = (name: string, crop: "d" | "m", width: number) => `${PLATFORM_MEDIA_BASE}${name}-${crop}-w${width}.webp`
export const PRESET_IDS = ["retail", "cafe", "beauty", "services", "fashion"] as const
export type PresetId = (typeof PRESET_IDS)[number]

export type SedraPreset = {
  id: PresetId
  name: Loc
  /** The artwork set (storefront art.tsx) used by the hero, product placeholders and empty states. */
  art: PresetId
  /** The one accent colour of the preset (contrast 4.5:1 or better on white and on the surface colour). */
  accent: string
  hero: { subtitle: Loc; cta: Loc }
  /** Default photographs (names of files under PLATFORM_MEDIA_BASE) and the minimal, editable banner text. */
  images: { hero: string; banners: { name: string; title: Loc; subtitle?: Loc }[] }
  featured: { title: Loc; layout: "grid" | "carousel" }
  categories: { title: Loc }
  /** Section order for the home page (types the draft builder fills from real data; missing data drops the section). */
  order: string[]
}

/** The neutral base shared by every preset (shadcn zinc scale): only the accent changes between industries. */
export const SEDRA_BASE = { primary: "#18181B", background: "#FFFFFF", surface: "#F4F4F5", text: "#09090B", muted: "#52525B" } as const

export const SEDRA_PRESETS: Record<PresetId, SedraPreset> = {
  retail: {
    id: "retail", name: { en: "Retail", ar: "تجزئة" }, art: "retail", accent: "#0F766E",
    hero: { subtitle: { en: "Browse the collection and order in a few taps.", ar: "تصفّح المجموعة واطلب بنقرات قليلة." }, cta: { en: "Shop now", ar: "تسوّق الآن" } },
    images: { hero: "retail-hero", banners: [{ name: "retail-banner-1", title: { en: "Browse the collection", ar: "تصفّح المجموعة" }, subtitle: { en: "Pieces for every room", ar: "قطع لكل غرفة" } }, { name: "retail-banner-2", title: { en: "Find a gift", ar: "ابحث عن هدية" } }] },
    featured: { title: { en: "Featured", ar: "مختارات" }, layout: "grid" },
    categories: { title: { en: "Shop by category", ar: "تسوّق حسب الفئة" } },
    order: ["hero", "features", "category_grid", "featured", "banner_1", "category_rail", "banner_2", "cta_band", "contact"],
  },
  cafe: {
    id: "cafe", name: { en: "Cafe and food", ar: "مقهى وأطعمة" }, art: "cafe", accent: "#8A4B2A",
    hero: { subtitle: { en: "Browse the menu and order your favourites.", ar: "تصفّح القائمة واطلب مشروباتك ووجباتك المفضلة." }, cta: { en: "Order now", ar: "اطلب الآن" } },
    images: { hero: "cafe-hero", banners: [{ name: "cafe-banner-1", title: { en: "Coffee and more", ar: "قهوة وأكثر" } }, { name: "cafe-banner-2", title: { en: "Something sweet", ar: "شيء حلو" } }] },
    featured: { title: { en: "Our menu", ar: "قائمتنا" }, layout: "grid" },
    categories: { title: { en: "Browse the menu", ar: "تصفّح القائمة" } },
    order: ["hero", "featured", "banner_1", "category_grid", "banner_2", "features", "contact"],
  },
  beauty: {
    id: "beauty", name: { en: "Beauty and salon", ar: "جمال وصالونات" }, art: "beauty", accent: "#A1405F",
    hero: { subtitle: { en: "Care and beauty, made simple.", ar: "العناية والجمال بكل بساطة." }, cta: { en: "Shop care", ar: "تسوّق العناية" } },
    images: { hero: "beauty-hero", banners: [{ name: "beauty-banner-1", title: { en: "Take a moment", ar: "خذ لحظة" } }, { name: "beauty-banner-2", title: { en: "Made by hand", ar: "صُنع يدويًا" } }] },
    featured: { title: { en: "Featured care", ar: "مختارات العناية" }, layout: "grid" },
    categories: { title: { en: "Shop by category", ar: "تسوّق حسب الفئة" } },
    order: ["hero", "service_list", "banner_1", "category_grid", "featured", "banner_2", "features", "contact"],
  },
  services: {
    id: "services", name: { en: "Services", ar: "خدمات" }, art: "services", accent: "#1E4E8C",
    hero: { subtitle: { en: "Choose a service and book your time.", ar: "اختر خدمتك واحجز موعدك." }, cta: { en: "Book now", ar: "احجز الآن" } },
    images: { hero: "services-hero", banners: [{ name: "services-banner-1", title: { en: "A calm place to start", ar: "مكان هادئ للبدء" } }, { name: "services-banner-2", title: { en: "Bright and welcoming", ar: "مكان مشرق ومرحّب" } }] },
    featured: { title: { en: "Products", ar: "منتجات" }, layout: "grid" },
    categories: { title: { en: "Browse", ar: "تصفّح" } },
    order: ["hero", "service_list", "banner_1", "featured", "banner_2", "features", "contact"],
  },
  fashion: {
    id: "fashion", name: { en: "Fashion", ar: "أزياء" }, art: "fashion", accent: "#44403C",
    hero: { subtitle: { en: "The latest pieces, ready to order.", ar: "أحدث القطع جاهزة للطلب." }, cta: { en: "Shop the collection", ar: "تسوّق المجموعة" } },
    images: { hero: "fashion-hero", banners: [{ name: "fashion-banner-1", title: { en: "Soft layers", ar: "طبقات ناعمة" } }, { name: "fashion-banner-2", title: { en: "Finishing touches", ar: "لمسات أخيرة" } }] },
    featured: { title: { en: "New in", ar: "وصل حديثًا" }, layout: "grid" },
    categories: { title: { en: "Shop by category", ar: "تسوّق حسب الفئة" } },
    order: ["hero", "banner_1", "category_grid", "featured", "category_rail", "banner_2", "features", "contact"],
  },
}

/** Which preset an onboarding industry (business-modules.ts INDUSTRIES) uses; anything unknown or unset is retail. */
export const PRESET_OF_INDUSTRY: Record<string, PresetId> = {
  electronics: "retail", bookstore: "retail", grocery: "retail", home_garden: "retail", arts_crafts: "retail", general_retail: "retail",
  restaurant: "cafe", cafe: "cafe",
  beauty_salon: "beauty", barber: "beauty", spa_wellness: "beauty",
  fashion: "fashion",
  fitness: "services", personal_training: "services", consulting: "services", clinic: "services", education: "services", services_other: "services",
}
export const presetOf = (industry?: string | null): SedraPreset => SEDRA_PRESETS[(industry && PRESET_OF_INDUSTRY[industry]) || "retail"]

/** The facts a draft is built from (all real: see website-templates.ts). Mirrors StarterFacts in starter.ts. */
export type SedraFacts = {
  name: Partial<Loc>
  subtitle?: Partial<Loc>
  productCount: number
  categories: { id: string; name: Partial<Loc> }[]
  images?: { url: string; alt: Partial<Loc> }[]
  /** True statements only (delivery options, pickup points, enabled payment methods). */
  features: any[]
  reservations: boolean
  /** The business has a phone, WhatsApp or email (a contact band is only offered then). */
  reachable?: boolean
}

/** The design tokens a preset sets on the branding (the neutral base, the preset accent, radius, type, motion, artwork). */
export function sedraBranding(p: SedraPreset) {
  return {
    colors: { ...SEDRA_BASE, accent: p.accent },
    radius: "12px", font_latin: "Inter", font_arabic: "IBM Plex Sans Arabic", heading_font: "Inter",
    button_style: "rounded" as const, type_scale: "comfortable" as const, motion: "subtle" as const,
    header: { style: "light" as const, sticky: true }, spacing: "comfortable" as const, art: p.art,
  }
}

/** The home sections of a preset, filled from real facts. Sections whose data does not exist are left out. */
export function sedraSections(p: SedraPreset, f: SedraFacts): any[] {
  const out: any[] = []
  const shop = { href: "/products" }
  for (const kind of p.order) {
    if (kind === "hero") {
      out.push({
        type: "hero", title: f.name, subtitle: f.subtitle && (f.subtitle.en || f.subtitle.ar) ? f.subtitle : p.hero.subtitle,
        // The preset's own photograph (replaceable media references): wide crop for desktop, portrait crop for phones.
        image_url: platformImage(p.images.hero, "d", 1600), image_mobile_url: platformImage(p.images.hero, "m", 960),
        cta: p.id === "services" && f.reservations ? { label: p.hero.cta, href: "/#book" } : f.productCount ? { label: p.hero.cta, ...shop } : { label: { en: "Contact us", ar: "تواصل معنا" }, href: "/#contact" },
      })
    } else if (kind === "banner_1" || kind === "banner_2") {
      const b = p.images.banners[kind === "banner_1" ? 0 : 1]
      if (b) out.push({ type: "image_banner", image_url: platformImage(b.name, "d", 1600), image_mobile_url: platformImage(b.name, "m", 960), ...(f.productCount ? { href: "/products" } : {}), title: b.title, ...(b.subtitle ? { subtitle: b.subtitle } : {}) })
    } else if (kind === "features") {
      if (f.features.length) out.push({ type: "features", items: f.features.slice(0, 4) })
    } else if (kind === "category_grid") {
      if (f.categories.length >= 2) out.push({ type: "category_grid", title: p.categories.title, limit: 8 })
    } else if (kind === "featured") {
      if (f.productCount) out.push({ type: "product_collection", title: p.featured.title, limit: 8, layout: p.featured.layout, cta: { label: { en: "View all", ar: "عرض الكل" }, ...shop } })
    } else if (kind === "category_rail") {
      const c = f.categories[0]
      if (f.productCount && c) out.push({ type: "product_collection", title: c.name, category_id: c.id, limit: 8, layout: "carousel", cta: { label: { en: "View all", ar: "عرض الكل" }, href: `/products?category=${encodeURIComponent(c.id)}` } })
    } else if (kind === "service_list") {
      // The list carries its own booking action; the anchor is the hero button's target.
      if (f.reservations) out.push({ type: "service_list", anchor: "book", limit: 8 })
    } else if (kind === "cta_band") {
      if (f.reachable) out.push({ type: "cta_band", title: { en: "Questions before you order?", ar: "لديك سؤال قبل الطلب؟" }, text: { en: "Message us and we will help.", ar: "راسلنا وسنساعدك." }, cta: { label: { en: "Contact us", ar: "تواصل معنا" }, href: "/#contact" } })
    } else if (kind === "contact") {
      out.push({ type: "contact", anchor: "contact", title: { en: "Visit or contact us", ar: "زورونا أو تواصلوا معنا" } })
    }
  }
  return out
}
