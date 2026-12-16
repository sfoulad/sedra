import type { ThemeManifestT } from "./manifest"
type Loc = { en?: string; ar?: string }
export type StarterFacts = {
  name: Loc; subtitle?: Loc; story?: Loc; productCount: number
  categories: { id: string; name: Loc }[]
  /** Real product photos (https), in catalogue order. */
  images: { url: string; alt: Loc }[]
  /** True statements only (delivery options, pickup points, enabled payment methods). */
  features: any[]
  reservations: boolean
}

/**
 * A theme manifest's starter sections filled with real data (pure). Sections that need something the business does not
 * have are left out: product lists without products, categories with fewer than two, features without facts, image
 * sections without a product photo, the story without the merchant's own description. Starter placeholder copy is
 * replaced, never published.
 */
export function starterSections(m: ThemeManifestT, f: StarterFacts): any[] {
  const out: any[] = []
  let lists = 0
  for (const s0 of m.starter_sections) {
    const s: any = JSON.parse(JSON.stringify(s0))
    if (s.type === "hero") {
      s.title = f.name
      if (f.subtitle) s.subtitle = f.subtitle; else delete s.subtitle
      if (f.productCount) s.cta = { label: { en: "Shop now", ar: "تسوّق الآن" }, href: "/products" }
      if (m.variants.hero === "image_4x5" && f.images[0]) { s.image_url = f.images[0].url; s.image_alt = f.images[0].alt; s.layout = "split" }
      else { delete s.image_url; delete s.image_alt; if (s.layout === "split") s.layout = "center" }
    } else if (s.type === "product_collection") {
      if (!f.productCount) continue
      if (lists === 0) {
        s.title = { en: "Featured", ar: "مختارات" }
        s.cta = { label: { en: "View all", ar: "عرض الكل" }, href: "/products" }
      } else if (lists === 1 && f.categories[0]) {
        s.title = f.categories[0].name
        s.category_id = f.categories[0].id
        s.cta = { label: { en: "View all", ar: "عرض الكل" }, href: `/products?category=${encodeURIComponent(f.categories[0].id)}` }
      } else s.title = { en: "New arrivals", ar: "وصل حديثًا" }
      lists++
    } else if (s.type === "features") {
      if (!f.features.length) continue
      s.items = f.features.slice(0, 4)
    } else if (s.type === "category_grid") {
      if (f.categories.length < 2) continue
      s.title = { en: "Shop by category", ar: "تسوّق حسب الفئة" }
    } else if (s.type === "split") {
      const img = f.images[1] ?? f.images[0]
      if (!img || !f.story) continue
      s.image_url = img.url
      s.image_alt = img.alt
      s.text = f.story
      if (f.productCount) s.cta = { label: { en: "Shop the collection", ar: "تسوّق المجموعة" }, href: "/products" }
    } else if ((s.type === "service_list" || s.type === "booking_cta") && !f.reservations) continue
    out.push(s)
  }
  return out.slice(0, m.limits.default_sections_max)
}
