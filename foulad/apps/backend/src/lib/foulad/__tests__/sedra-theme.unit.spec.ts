const state: { modules: Set<string> } = { modules: new Set(["commerce.physical"]) }
jest.mock("../business-modules", () => {
  const over: Record<string, unknown> = { activeModules: async () => state.modules, entitlementsOf: async () => ({ features: { website_publishing: true }, limits: {} }) }
  return new Proxy({}, { get: (_t, k: string) => (k in over ? over[k] : jest.requireActual("../business-modules")[k]), has: () => true })
})

import { Section, SiteConfig, THEMES, themeOf, DEFAULT_THEME_ID } from "../website"
import { PRESET_IDS, PRESET_OF_INDUSTRY, SEDRA_PRESETS, SEDRA_BASE, manifestOf, presetOf, sedraBranding, sedraSections } from "../themes"
import { INDUSTRIES } from "../business-modules"
import { contrast } from "../themes/contrast"
import { TENANT_MODULE } from "../../../modules/tenant"

describe("the Sedra default theme in Core", () => {
  it("is a released manifest, the platform default, and kept after the earlier themes so their order is unchanged", () => {
    expect(DEFAULT_THEME_ID).toBe("sedra")
    expect(THEMES[THEMES.length - 1].id).toBe("sedra")
    expect(THEMES.slice(0, 7).map((t) => t.id)).toEqual(["retail", "services", "salon", "boutique", "cafe", "noir", "hybrid"])
    const m = manifestOf("sedra")!
    expect(m).toMatchObject({ version: 1, name: { en: "Sedra", ar: "سيدرا" }, defaults: { font_latin: "Inter", radius: "12px", spacing: "comfortable" } })
    expect(m.sections).toEqual(expect.arrayContaining(["hero", "service_list", "booking_cta", "product_collection", "category_grid"]))
    expect(themeOf("sedra")).toMatchObject({ id: "sedra", name: "Sedra", layout: "grid" })
  })
  it("every onboarding industry has a preset, and every preset is valid, readable and bilingual", () => {
    for (const i of INDUSTRIES) expect(PRESET_OF_INDUSTRY[i]).toBeDefined()
    expect(presetOf(null).id).toBe("retail")
    expect(presetOf("nonsense").id).toBe("retail")
    const accents = new Set<string>()
    for (const id of PRESET_IDS) {
      const p = SEDRA_PRESETS[id]
      accents.add(p.accent)
      expect(contrast(p.accent, SEDRA_BASE.background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(p.accent, SEDRA_BASE.surface)).toBeGreaterThanOrEqual(4.5)
      for (const l of [p.name, p.hero.subtitle, p.hero.cta, p.featured.title, p.categories.title]) { expect(l.en.length).toBeGreaterThan(0); expect(l.ar).toMatch(/[؀-ۿ]/) ; expect(l.ar).not.toMatch(/[A-Za-z]/) }
      // Branding validates against the website schema.
      expect(SiteConfig.shape.branding.safeParse({ store_name: { en: "x" }, ...sedraBranding(p) }).success).toBe(true)
    }
    expect(accents.size).toBe(PRESET_IDS.length)
  })
  it("preset sections validate against the section schema and never invent content", () => {
    const facts = { name: { en: "Shop", ar: "متجر" }, productCount: 5, categories: [{ id: "a", name: { en: "A" } }, { id: "b", name: { en: "B" } }], features: [{ icon: "delivery", title: { en: "Delivery", ar: "توصيل" } }], reservations: true, reachable: true }
    for (const id of PRESET_IDS) {
      const sections = sedraSections(SEDRA_PRESETS[id], facts)
      for (const s of sections) expect(Section.safeParse(s).success).toBe(true)
      const types = sections.map((s) => s.type)
      expect(types[0]).toBe("hero")
      expect(types).not.toEqual(expect.arrayContaining(["testimonials"]))
      expect(types).not.toEqual(expect.arrayContaining(["gallery"]))
      expect(JSON.stringify(sections)).not.toMatch(/sample|lorem|best.?seller|reviews?\b/i)
    }
    const bare = sedraSections(SEDRA_PRESETS.retail, { name: { en: "Shop" }, productCount: 0, categories: [], features: [], reservations: false })
    expect(bare.map((s) => s.type)).toEqual(["hero", "image_banner", "image_banner", "contact"])
    // Mood photographs need no data; without products they carry no link.
    for (const b of bare.filter((x) => x.type === "image_banner")) { expect(b.href).toBeUndefined(); expect(b.image_url).toMatch(/^https:\/\/media\.sedra\.one\/media\/platform\/sedra-theme\/retail-banner-[12]-d-w1600\.webp$/); expect(b.image_mobile_url).toMatch(/-m-w960\.webp$/) }
    expect(bare[0].image_url).toBe("https://media.sedra.one/media/platform/sedra-theme/retail-hero-d-w1600.webp")
    expect(bare[0].cta.href).toBe("/#contact")
  })
  it("a new website row starts on the Sedra theme with the industry's tokens", async () => {
    const created: any[] = []
    const web = { listWebsites: async () => [], createWebsites: async (d: any) => { created.push(d); return d } }
    const cc: any = { resolve: (k: string) => (k === "website" || k.includes("website") ? web : k === TENANT_MODULE ? { retrieveTenant: async () => ({ id: "ten_a", name: "Salon", industry: "beauty_salon", theme: null, content: null }) } : null) }
    await jest.requireActual("../website").getSite(cc, "ten_a")
    expect(created[0]).toMatchObject({ theme_id: "sedra", theme_version: 1 })
    expect(created[0].draft.branding).toMatchObject({ art: "beauty", colors: { accent: "#A1405F" } })
  })
  it("brand rule: Arabic copy of the theme says «سيدرا» and never the Latin name or the old spelling", () => {
    const m = manifestOf("sedra")!
    expect(m.name.ar).toBe("سيدرا")
    const arabic = JSON.stringify([m.description.ar, ...Object.values(SEDRA_PRESETS).map((p) => [p.name.ar, p.hero.subtitle.ar, p.hero.cta.ar, p.featured.title.ar])])
    expect(arabic).not.toMatch(/Sedra/i)
    expect(arabic.replace(/[ً-ٟـ]/g, "")).not.toMatch(/سدر[ةه]/)
  })
})
