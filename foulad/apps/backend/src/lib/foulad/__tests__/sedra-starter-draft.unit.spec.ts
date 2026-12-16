jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(async () => ["pc1", "pc2", "pc3"]), scopedProductIds: jest.fn(async () => ["p1", "p2", "p3"]), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
jest.mock("../capabilities/delivery", () => ({ listOptions: jest.fn(async () => [{ enabled: true, kind: "delivery", amount: 1.5, name: "Standard" }, { enabled: true, kind: "pickup", amount: 0, name: "Pickup", pickup: { name: "Shop" } }]) }))
const state: { modules: Set<string>; industry: string | null } = { modules: new Set(["commerce.physical"]), industry: "cafe" }
jest.mock("../business-modules", () => {
  const over: Record<string, unknown> = { activeModules: async () => state.modules, entitlementsOf: async () => ({ features: { website_publishing: true }, limits: {} }) }
  return new Proxy({}, { get: (_t, k: string) => (k in over ? over[k] : jest.requireActual("../business-modules")[k]), has: () => true })
})
const site: any = { id: "site_1", tenant_id: "ten_a", theme_id: "sedra", theme_version: 1, draft: null, published: null, published_version: null, draft_changed_by: null }
const updateDraftMock = jest.fn(async (..._a: any[]) => ({ warnings: [], revision: "rev1" }))
const publishMock = jest.fn()
jest.mock("../website", () => ({ ...jest.requireActual("../website"), getSite: jest.fn(async () => site), updateDraft: (...a: any[]) => (updateDraftMock as any)(...a), publish: (...a: any[]) => publishMock(...a) }))

import { Section, SiteConfig, withIds } from "../website"
import { PRESET_IDS } from "../themes"
import { professionalDraft, createStarterDraft } from "../website-templates"
import { getCapability } from "../capabilities"
import { appleDecodeSchema } from "./apple-website-schema-decoder"
import { studioContract } from "../website-studio"
import { TENANT_MODULE } from "../../../modules/tenant"
import { Modules } from "@medusajs/framework/utils"

const tenants = { retrieveTenant: async () => ({ id: "ten_a", name: "Shop", industry: state.industry, default_currency_code: "bhd", settings: {} }) }
const product = { listProductCategories: async () => [{ id: "pc1", name: "Tea", metadata: { name_ar: "شاي" } }, { id: "pc2", name: "Coffee", metadata: {} }, { id: "pc3", name: "Cakes", metadata: {} }], listProducts: async () => [] }
const c: any = { resolve: (k: string) => (k === TENANT_MODULE ? tenants : k === Modules.PRODUCT ? product : k === "logger" ? { warn: jest.fn() } : null) }

beforeEach(() => { state.modules = new Set(["commerce.physical"]); state.industry = "cafe"; site.theme_id = "sedra"; site.draft = null; site.published_version = null; site.draft_changed_by = null; updateDraftMock.mockClear(); publishMock.mockClear() })

describe("professional draft from the Sedra theme", () => {
  it("builds the cafe preset from real data: artwork, accent, menu first, true features only, footer without repeated contact", async () => {
    const p = await professionalDraft(c, "ten_a", { theme_id: "sedra" })
    expect(p.theme_id).toBe("sedra")
    expect(p.draft.branding).toMatchObject({ art: "cafe", spacing: "comfortable", radius: "12px", font_latin: "Inter", colors: { accent: "#8A4B2A", primary: "#18181B" } })
    const types = p.draft.home.sections.map((s) => s.type)
    expect(types).toEqual(["hero", "product_collection", "image_banner", "category_grid", "image_banner", "features", "contact"])
    expect((p.draft.home.sections[1] as any).title.en).toBe("Our menu")
    const feats = (p.draft.home.sections.find((x) => x.type === "features") as any).items
    expect(feats.map((f: any) => f.icon)).toEqual(["delivery", "pickup"])
    expect(p.draft.footer.show_locations).toBe(false)
    // The industry photographs: hero and two banners, desktop and mobile crops, platform-owned files.
    const hero = p.draft.home.sections[0] as any
    expect(hero.image_url).toBe("https://media.sedra.one/media/platform/sedra-theme/cafe-hero-d-w1600.webp")
    expect(hero.image_mobile_url).toBe("https://media.sedra.one/media/platform/sedra-theme/cafe-hero-m-w960.webp")
    expect(p.draft.home.sections.filter((x) => x.type === "image_banner")).toHaveLength(2)
    expect(p.facts_used).toEqual(expect.arrayContaining(["industry preset: cafe", "products (3)", "categories (3)"]))
    withIds(p.draft)
    expect(SiteConfig.safeParse(p.draft).success).toBe(true)
  })
  it("uses the services preset with bookings only when the reservations module is active", async () => {
    state.industry = "clinic"
    expect((await professionalDraft(c, "ten_a", { theme_id: "sedra" })).draft.home.sections.map((s) => s.type)).not.toContain("service_list")
    state.modules = new Set(["commerce.physical", "reservations"])
    const p = await professionalDraft(c, "ten_a", { theme_id: "sedra" })
    const types = p.draft.home.sections.map((s) => s.type)
    expect(types.slice(0, 2)).toEqual(["hero", "service_list"])
    expect(types).not.toContain("booking_cta")
    expect(types).toContain("image_banner")
    expect((p.draft.home.sections[0] as any).cta).toEqual({ label: { en: "Book now", ar: "احجز الآن" }, href: "/#book" })
    expect(p.draft.branding.art).toBe("services")
  })
  it("the industry option overrides the business industry; keep_colors keeps the merchant's palette", async () => {
    site.draft = SiteConfig.parse({ branding: { store_name: { en: "Shop" }, colors: { primary: "#000000", accent: "#FF0000", background: "#FFFFFF", surface: "#EEEEEE", text: "#000000", muted: "#555555" } }, home: { sections: [] } })
    const p = await professionalDraft(c, "ten_a", { theme_id: "sedra", industry: "fashion", keep_colors: true })
    expect(p.draft.branding).toMatchObject({ art: "fashion", colors: { accent: "#FF0000" } })
  })
  it("theme switching preserves content: only design tokens change, nothing is dropped", async () => {
    site.theme_id = "sedra"
    site.draft = SiteConfig.parse({
      branding: { store_name: { en: "Shop", ar: "متجر" }, logo_url: "https://media.sedra.one/l.png", colors: { primary: "#111111", accent: "#C9A227", background: "#FFFFFF", surface: "#F5F5F7", text: "#1D1D1F", muted: "#6E6E73" }, art: "cafe", spacing: "spacious" },
      announcement: { en: "Open late" }, seo: { title: { en: "Shop" }, description: { en: "A shop" } }, contact: { phone: "+97317000000", address: { en: "Manama" } },
      social: [{ network: "instagram", url: "https://instagram.com/x" }], navigation: { header: [{ id: "nav_a", label: { en: "About" }, href: "/pages/about" }], footer: [] },
      home: { sections: [{ type: "hero", id: "sec_1", title: { en: "Hi" } }, { type: "text", id: "sec_2", body: { en: "Our story" }, hidden: true }, { type: "testimonials", id: "sec_3", items: [{ quote: { en: "Great" }, author: { en: "A" } }] }] },
      pages: [{ slug: "about", title: { en: "About" }, sections: [{ type: "text", id: "sec_4", body: { en: "More" } }] }],
    })
    const before = JSON.parse(JSON.stringify(site.draft))
    // ADR 0020: another theme can only be applied by a site already on it (the mechanics are the same); sedra always.
    for (const target of ["retail", "boutique", "noir", "editorial", "sedra"]) {
      site.theme_id = target
      const p = await professionalDraft(c, "ten_a", { theme_id: target, mode: "switch" })
      expect(p.theme_id).toBe(target)
      for (const k of ["home", "pages", "navigation", "seo", "contact", "social", "announcement", "footer"] as const) expect(p.draft[k]).toEqual(before[k])
      expect(p.draft.branding.store_name).toEqual(before.branding.store_name)
      expect(p.draft.branding.logo_url).toBe(before.branding.logo_url)
      if (target !== "sedra") { expect(p.draft.branding.art).toBeUndefined(); expect(p.draft.branding.spacing).toBeUndefined() }
      else expect(p.draft.branding.art).toBe("cafe")
    }
    // The tokens really change.
    site.theme_id = "noir"
    expect((await professionalDraft(c, "ten_a", { theme_id: "noir", mode: "switch" })).draft.branding.colors).not.toEqual(before.branding.colors)
    expect((await professionalDraft(c, "ten_a", { theme_id: "noir", mode: "switch", keep_colors: true })).draft.branding.colors).toEqual(before.branding.colors)
  })
})

describe("starter draft for a new business", () => {
  it("saves a Sedra draft marked as a template, with the industry preset, and never publishes", async () => {
    const r = await createStarterDraft(c, "ten_a", "cafe")
    expect(r).toMatchObject({ created: true, theme_id: "sedra", sections: ["hero", "product_collection", "image_banner", "category_grid", "image_banner", "features", "contact"] })
    expect(updateDraftMock).toHaveBeenCalledTimes(1)
    const [, tenantId, patch, themeId, rev, by] = updateDraftMock.mock.calls[0]
    expect(tenantId).toBe("ten_a"); expect(themeId).toBe("sedra"); expect(rev).toBe(require("../website").draftRevision(site.draft))
    expect(patch.branding.art).toBe("cafe")
    expect(by).toMatchObject({ type: "system", id: "onboarding", assisted_by: "template" })
    expect(publishMock).not.toHaveBeenCalled()
  })
  it("a concurrent edit is never lost: a revision conflict fails the starter draft and writes nothing", async () => {
    updateDraftMock.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "conflict", details: { reason: "revision_conflict" } }))
    expect(await createStarterDraft(c, "ten_a", "cafe")).toEqual({ created: false, reason: "failed" })
  })
  it("leaves published sites and already edited drafts alone, and never throws", async () => {
    site.published_version = 2
    expect(await createStarterDraft(c, "ten_a", "cafe")).toEqual({ created: false, reason: "already_published" })
    site.published_version = null; site.draft_changed_by = { type: "user", id: "usr_1" }
    expect(await createStarterDraft(c, "ten_a", "cafe")).toEqual({ created: false, reason: "draft_already_edited" })
    expect(updateDraftMock).not.toHaveBeenCalled()
    site.draft_changed_by = null
    updateDraftMock.mockRejectedValueOnce(new Error("db down"))
    expect(await createStarterDraft(c, "ten_a", "cafe")).toEqual({ created: false, reason: "failed" })
  })
})

describe("Website Studio contract (additive, proposed for Apple Build 17)", () => {
  it("website.schema returns the studio part and still decodes under the Apple Builds 12-15 contract", async () => {
    const out: any = await getCapability("website.schema")!.handler({} as any, { part: "all" } as any)
    expect(appleDecodeSchema(out).themes.map((t) => t.id)).toContain("sedra")
    expect(out.studio).toMatchObject({ studio_version: 1, status: "proposed", addressing: { id_attribute: "data-sedra-id", path_attribute: "data-sedra-path" } })
    const only: any = await getCapability("website.schema")!.handler({} as any, { part: "studio" } as any)
    expect(Object.keys(only).sort()).toEqual(["animations", "feature_icons", "fonts", "format_version", "notes", "studio"].sort())
  })
  it("covers tokens, sections, pages, media, navigation and theme switching from the live schemas", () => {
    const s = studioContract()
    expect(Object.keys(s.tokens)).toEqual(expect.arrayContaining(["colors", "type", "radius", "spacing", "motion", "artwork"]))
    expect(s.sections.types).toEqual(expect.arrayContaining(["hero", "product_collection", "service_list", "cta_band"]))
    expect(s.sections.common_fields.hidden).toBeDefined()
    expect(Object.keys(s.sections.operations)).toEqual(expect.arrayContaining(["reorder", "duplicate", "hide_show", "delete", "add", "save"]))
    expect(s.theme_switching.guarantee).toMatch(/keeps every section/)
    expect(s.presets.map((p) => p.id)).toEqual([...PRESET_IDS])
    expect(s.pages.path).toBe("/pages")
    expect(s.navigation.header).toBe("/navigation/header")
    // Every token path names a real branding key.
    const branding = Object.keys((SiteConfig.shape.branding as any).shape)
    for (const t of Object.values(s.tokens) as any[]) if (typeof t === "object" && typeof t.path === "string") expect(branding).toContain(t.path.replace("/branding/", ""))
  })
  it("website.generation_schema adds the industry preset for the Sedra theme and leaves other themes unchanged", async () => {
    const g: any = await getCapability("website.generation_schema")!.handler({} as any, { target: "site", theme_id: "sedra", industry: "fashion" } as any)
    expect(g.preset).toMatchObject({ id: "fashion", art: "fashion", accent: "#44403C" })
    expect(g.studio).toMatchObject({ version: 1, id_attribute: "data-sedra-id" })
    const old: any = await getCapability("website.generation_schema")!.handler({} as any, { target: "site", theme_id: "retail" } as any)
    expect(old.preset).toBeUndefined(); expect(old.studio).toBeUndefined()
  })
  it("a hidden section is valid on every section type, and unknown keys are still refused", () => {
    expect(Section.safeParse({ type: "text", body: { en: "x" }, hidden: true }).success).toBe(true)
    expect(Section.safeParse({ type: "text", body: { en: "x" }, hidden: "yes" }).success).toBe(false)
    expect(Section.safeParse({ type: "text", body: { en: "x" }, nope: 1 }).success).toBe(false)
  })

})

describe("onboarding wiring", () => {
  it("provisioning creates the starter draft after the modules are enabled and before the subscription, and never publishes", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../onboarding/provisioning.ts"), "utf8")
    const at = src.indexOf("createStarterDraft")
    expect(at).toBeGreaterThan(src.indexOf("invalidateModuleGate(tenant.id)"))
    expect(at).toBeLessThan(src.indexOf("await ensureAccount(c, tenant.id)"))
    expect(src.slice(at - 400, at + 200)).not.toMatch(/publish\(/)
  })
})
