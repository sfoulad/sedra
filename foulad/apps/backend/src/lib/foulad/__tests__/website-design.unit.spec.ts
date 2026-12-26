import { SiteConfig } from "../website"
import { PRESET_IDS, SEDRA_PRESETS, sedraBranding } from "../themes/presets"
import { brandingContrastIssues } from "../apple-fm/contract"
import { APPROVED_FONTS, DESIGN_VALUES, PALETTES, designCatalogue, designInput, designIssues, designPatch, templateIssues } from "../website-design"

const base = () => SiteConfig.parse({ branding: { store_name: { en: "Shop" }, ...sedraBranding(SEDRA_PRESETS.retail) }, home: { sections: [] }, footer: { text: { en: "Hello" } } }) as any
const codes = (before: any, after: any) => designIssues(before, after).map((x) => `${x.code} ${x.pointer}`)

describe("website design controls: approved tokens only", () => {
  const schema = () => designInput

  it("refuses CSS, unknown keys, unapproved fonts and out-of-list values; needs a revision", () => {
    const ok = (x: object) => schema().safeParse({ if_revision: "abc", ...x }).success
    expect(ok({ primary: "#112233", radius: "8px", font_latin: "Lora" })).toBe(true)
    for (const bad of [{ css: "button{display:none}" }, { primary: "red" }, { primary: "#fff;}" }, { radius: "99px" }, { font_latin: "Comic Sans MS" }, { button_style: "hidden" }, { motion: "wild" }, { custom_css: "x" }]) expect(ok(bad)).toBe(false)
    expect(schema().safeParse({ primary: "#112233" }).success).toBe(false)
  })

  it("every palette and industry preset is readable and keeps buttons visible", () => {
    for (const colors of Object.values(PALETTES)) {
      expect(brandingContrastIssues({ colors })).toEqual([])
      expect(designIssues({}, { colors })).toEqual([])
    }
    for (const id of PRESET_IDS) {
      const b = designPatch(base(), { industry_preset: id }).branding
      expect(designIssues(base().branding, b)).toEqual([])
      expect(SiteConfig.safeParse({ ...base(), branding: b }).success).toBe(true)
    }
    for (const f of [...APPROVED_FONTS.latin, ...APPROVED_FONTS.arabic]) expect(typeof f).toBe("string")
    expect(designCatalogue().values).toBe(DESIGN_VALUES)
  })

  it("keeps the business name and footer text, and changes only what was asked", () => {
    const p = designPatch(base(), { secondary: "#8A4B2A", header_sticky: false, footer_show_locations: false })
    expect(p.branding.store_name).toEqual({ en: "Shop" })
    expect(p.branding.colors.primary).toBe(base().branding.colors.primary)
    expect(p.branding.colors.accent).toBe("#8A4B2A")
    expect(p.branding.header).toEqual({ style: "light", sticky: false })
    expect(p.footer).toEqual({ text: { en: "Hello" }, show_locations: false })
    expect(designPatch(base(), { radius: "4px" })).not.toHaveProperty("footer")
  })

  it("refuses colours that hide buttons on the page or on panels", () => {
    const b = base().branding
    expect(codes(b, designPatch(base(), { primary: "#FFFFFF" }).branding)).toEqual(["control_not_visible /branding/colors/primary"])
    expect(codes(b, designPatch(base(), { secondary: "#F4F4F5" }).branding)).toEqual(["control_not_visible /branding/colors/accent"])
    // Moving the background under an unchanged button colour is caught too.
    expect(codes(b, { ...b, colors: { ...b.colors, background: b.colors.primary, text: "#FFFFFF" } })).toContain("control_not_visible /branding/colors/primary")
  })

  it("refuses a dark appearance that would draw dark buttons on a dark page, and allows a light button colour there", () => {
    const b = base().branding
    for (const appearance of ["dark", "system"]) expect(codes(b, { ...b, appearance })).toContain("control_not_visible /branding/colors/primary")
    const bright = { ...b.colors, primary: "#3B82F6" }
    expect(codes({ ...b, appearance: "dark" }, { ...b, appearance: "dark", colors: { ...bright, accent: "#22D3EE", background: "#000000", surface: "#111111" } })).toEqual([])
  })

  it("refuses unreadable text on the page, on cards and panels, and in dark mode (black on black)", () => {
    const b = base().branding
    const colours = (x: object) => ({ ...b, colors: { ...b.colors, ...x } })
    expect(codes(b, colours({ text: "#000000", background: "#000000" }))).toContain("contrast_insufficient /branding/colors/text")
    expect(codes(b, colours({ surface: "#000000" }))).toEqual(expect.arrayContaining(["contrast_insufficient /branding/colors/text", "contrast_insufficient /branding/colors/muted"]))
    // Secondary text that passes on the page but not on a card is refused too.
    expect(codes(b, colours({ muted: "#767676" }))).toEqual(["contrast_insufficient /branding/colors/muted"])
    // A very light primary tints the dark-mode cards until the fixed secondary text is unreadable on them.
    expect(codes({ ...b, appearance: "dark" }, { ...colours({ primary: "#FFFFFF" }), appearance: "dark" })).toContain("contrast_insufficient /branding/colors/muted")
  })

  it("judges a template result as a whole when the appearance can be dark", () => {
    for (const id of PRESET_IDS) {
      expect(templateIssues(sedraBranding(SEDRA_PRESETS[id]))).toEqual([])
      for (const appearance of ["dark", "system"]) expect(templateIssues({ ...sedraBranding(SEDRA_PRESETS[id]), appearance }).map((x) => x.code)).toContain("control_not_visible")
    }
  })

  it("does not block an unrelated edit because of an earlier choice, and refuses a newly chosen unknown font", () => {
    const old = { ...base().branding, appearance: "dark", font_latin: "Papyrus" }
    expect(codes(old, { ...old, radius: "4px" })).toEqual([])
    expect(codes(old, { ...old, font_latin: "Wingdings" })).toEqual(["unapproved_font /branding/font_latin"])
  })
})
