/**
 * Website settings added 2026-12-02 (additive, optional): branding.appearance, branding.logo_dark, catalog.unavailable_products.
 * Absent = the earlier behaviour of the storefront; an existing configuration parses and re-serialises unchanged.
 */
import { SiteConfig } from "../website"
import { AI_SITE_KEYS } from "../apple-fm/shapes"

const colors = { primary: "#111827", accent: "#2563eb", background: "#ffffff", surface: "#f9fafb", text: "#111827", muted: "#6b7280" }
const base = (branding: object = {}, extra: object = {}) => ({ branding: { store_name: { en: "Shop" }, colors, ...branding }, home: { sections: [] }, ...extra })

describe("website settings: appearance, logo_dark, catalog.unavailable_products", () => {
  it("an existing configuration (none of the new keys) still parses, and nothing is added to it", () => {
    const r = SiteConfig.parse(base())
    expect(r.branding).not.toHaveProperty("appearance")
    expect(r.branding).not.toHaveProperty("logo_dark")
    expect(r).not.toHaveProperty("catalog")
  })

  it("accepts light, dark and system, and refuses anything else", () => {
    for (const v of ["light", "dark", "system"]) expect(SiteConfig.parse(base({ appearance: v })).branding.appearance).toBe(v)
    expect(SiteConfig.safeParse(base({ appearance: "auto" })).success).toBe(false)
  })

  it("logo_dark is an https URL (the same shape as logo_url), nullable and optional", () => {
    expect(SiteConfig.parse(base({ logo_url: "https://media.sedra.one/a-o.png", logo_dark: "https://media.sedra.one/b-o.png" })).branding.logo_dark).toBe("https://media.sedra.one/b-o.png")
    expect(SiteConfig.parse(base({ logo_dark: null })).branding.logo_dark).toBeNull()
    expect(SiteConfig.safeParse(base({ logo_dark: "http://insecure.test/x.png" })).success).toBe(false)
    expect(SiteConfig.safeParse(base({ logo_dark: "javascript:alert(1)" })).success).toBe(false)
  })

  it("catalog.unavailable_products is hide | end | show; the object and the key are optional", () => {
    for (const v of ["hide", "end", "show"]) expect(SiteConfig.parse(base({}, { catalog: { unavailable_products: v } })).catalog).toEqual({ unavailable_products: v })
    expect(SiteConfig.parse(base({}, { catalog: {} })).catalog).toEqual({})
    expect(SiteConfig.safeParse(base({}, { catalog: { unavailable_products: "remove" } })).success).toBe(false)
    expect(SiteConfig.safeParse(base({}, { catalog: { unavailable_products: "hide", stock: 0 } })).success).toBe(false)
  })

  it("an AI-assisted patch may set catalog in the draft (a presentation key, never live until published)", () => {
    expect(AI_SITE_KEYS).toContain("catalog")
  })
})
