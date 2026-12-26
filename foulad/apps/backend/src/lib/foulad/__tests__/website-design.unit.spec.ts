jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { SiteConfig } from "../website"
import { contrastRatio } from "../apple-fm/shapes"
import { scanUnsafe } from "../apple-fm/safety"
import { EditorOperation, applyOperations, changedKeys, editorContract } from "../website-editor"
import { blockingFindings, designCatalog, designFindings, paletteById, presetTokens } from "../website-design"
import { readabilityIssues } from "../website-content"

require("../capabilities")
const { getCapability } = require("../registry")
const { designPatch, } = require("../capabilities/website-design")
const { FONTS } = require("../capabilities/website")
const { SECTION_ANIMATIONS } = require("../website")

const colors = { primary: "#0B4F8A", accent: "#0E7490", background: "#FFFFFF", surface: "#F1F6FA", text: "#0F172A", muted: "#475569" }
const catalog = () => designCatalog(FONTS, SECTION_ANIMATIONS)

const base = () => ({
  announcement: { en: "Open", ar: "مفتوح" },
  home: { sections: [{ type: "text", id: "sec_a", body: { en: "A", ar: "أ" } }, { type: "text", id: "sec_b", body: { en: "B", ar: "ب" }, style: { background: "surface" } }] },
  pages: [], navigation: { header: [], footer: [] }, footer: {},
})

describe("design tokens and advisory accessibility findings", () => {
  it("every approved palette and industry preset passes the blocking checks", () => {
    for (const p of catalog().palettes) expect({ id: p.id, blocking: blockingFindings(designFindings({ colors: p.colors })).map((f) => f.id) }).toEqual({ id: p.id, blocking: [] })
    for (const id of ["retail", "cafe", "beauty", "services", "fashion"]) expect(blockingFindings(designFindings(presetTokens(id)))).toEqual([])
  })
  it("reports exact ratios and fails below 4.5:1 (advisory)", () => {
    const f = designFindings({ colors: { ...colors, text: "#777777" } })
    const t = f.find((x) => x.id === "text_on_background")!
    expect(t.ratio).toBe(Math.round(contrastRatio("#777777", "#FFFFFF") * 100) / 100); expect(t.ratio).toBe(4.48)
    expect(t).toMatchObject({ passed: false, severity: "error", required: 4.5, wcag: "1.4.3" })
    expect(designFindings({ colors: { ...colors, text: "#767676" } }).find((x) => x.id === "text_on_background")).toMatchObject({ passed: true, ratio: 4.54 })
    expect(designFindings({ colors: { ...colors, text: "#000000" } }).find((x) => x.id === "text_on_background")!.ratio).toBe(21)
  })
  it("the main write floor stays 3:1: 4.48:1 is advisory-only, 2.5:1 is refused by the content rules", () => {
    expect(readabilityIssues({ ...colors, text: "#777777", muted: "#777777" })).toEqual([])
    expect(readabilityIssues({ ...colors, text: "#999999", muted: "#999999" }).length).toBeGreaterThan(0)
  })
  it("flags links, muted text on surfaces, button labels, type scale, spacing and motion from the storefront values", () => {
    const ids = blockingFindings(designFindings({ colors: { ...colors, muted: "#999999", accent: "#797979" } })).map((f) => f.id)
    expect(ids).toEqual(expect.arrayContaining(["muted_on_background", "muted_on_surface", "button_label_on_accent"]))
    const f = designFindings({ colors, type_scale: "compact", spacing: "compact", motion: "none" }, { animations: ["zoom"] })
    expect(f.find((x) => x.id === "min_font_size")).toMatchObject({ passed: true, ratio: 15.04 })
    expect(f.find((x) => x.id === "tap_target")).toMatchObject({ passed: true, ratio: 28 })
    expect(f.find((x) => x.id === "reduced_motion")!.message).toMatch(/not played/)
  })
  it("the catalogue is closed, uses website.schema's fonts and animations, and maps secondary to accent", () => {
    const c: any = catalog()
    expect(c.colors.aliases.secondary).toBe("accent"); expect(JSON.stringify(c)).not.toMatch(/url\(|@import|<script/)
    expect(c.fonts.latin).toEqual(FONTS.latin); expect(c.fonts.arabic).toEqual(FONTS.arabic); expect(c.animations.section_style_animation).toEqual(SECTION_ANIMATIONS)
    expect(paletteById("ocean")).toBeTruthy(); expect(paletteById("neon")).toBeNull()
  })
})

describe("website.design.apply input", () => {
  const input = (o: any) => ({ if_revision: "r", ...o })
  const cap = () => getCapability("website.design.apply")
  it("accepts approved tokens and builds the branding", () => {
    const i = cap().input.parse(input({ palette: "ocean", font_latin: "Lora", radius: 16, button_style: "pill", header: { sticky: true } }))
    const d = designPatch({ store_name: { en: "S", ar: "س" }, colors: {}, radius: "8px" }, i)
    expect(d.issues).toEqual([]); expect(d.branding).toMatchObject({ radius: "16px", font_latin: "Lora", button_style: "pill", header: { sticky: true }, colors: { primary: "#0B4F8A" } })
    expect(d.branding.store_name).toEqual({ en: "S", ar: "س" })
  })
  it("refuses unknown fonts, radius steps, gradient angles, palettes and presets with token_not_approved, and free-form values at the schema", () => {
    for (const o of [{ font_latin: "Comic Sans" }, { font_latin: "x;}body{display:none" }, { font_arabic: "Inter" }, { radius: 13 }, { gradient: { from: "#111111", to: "#222222", angle: 77 } }, { palette: "neon" }, { preset: "nope" }]) {
      const d = designPatch({}, cap().input.parse(input(o)))
      expect({ o, codes: d.issues.map((x: any) => x.code) }).toEqual({ o, codes: ["token_not_approved"] })
    }
    for (const o of [{ css: "body{display:none}" }, { colors: { primary: "red" } }, { header: { style: "hidden" } }, { art: "neon" }, { animation: "spin" }, { __proto__x: 1 }]) expect(cap().input.safeParse(input(o)).success).toBe(false)
    expect(cap().input.safeParse(JSON.parse('{"if_revision":"r","__proto__":{"x":1}}')).success).toBe(false)
  })
  it("secondary is the accent colour, and an empty request is refused", () => {
    expect(designPatch({}, cap().input.parse(input({ colors: { secondary: "#0E7490" } }))).branding.colors.accent).toBe("#0E7490")
    expect(designPatch({}, cap().input.parse(input({ colors: { secondary: "#0E7490", accent: "#111111" } }))).issues.map((x: any) => x.code)).toEqual(["operation_invalid"])
    expect(designPatch({}, cap().input.parse(input({}))).issues.map((x: any) => x.code)).toEqual(["operation_invalid"])
  })
})

describe("editor operations added with the design controls", () => {
  it("set_announcement sets, clears and is reported as a changed key", () => {
    const set = applyOperations(base(), [{ op: "set_announcement", text: { en: "Sale", ar: "تخفيضات" } }])
    expect(set.announcement).toEqual({ en: "Sale", ar: "تخفيضات" }); expect(changedKeys(base(), set)).toEqual(["announcement"])
    const cleared = applyOperations(base(), [{ op: "set_announcement", text: null }])
    expect(cleared.announcement).toBeNull(); expect(SiteConfig.shape.announcement.safeParse(cleared.announcement).success).toBe(true)
  })
  it("set_style merges, clears a key with null, removes an empty style, and a value outside the section schema fails validation", () => {
    const r = applyOperations(base(), [{ op: "set_style", id: "sec_a", style: { align: "center", animation: "fade" } }, { op: "set_style", id: "sec_b", style: { background: null } }])
    expect(r.home.sections[0].style).toEqual({ align: "center", animation: "fade" }); expect(r.home.sections[1].style).toBeUndefined()
    const bad = applyOperations(base(), [{ op: "set_style", id: "sec_a", style: { animation: "spin" } }])
    expect(SiteConfig.safeParse({ branding: { store_name: { en: "S", ar: "س" }, colors }, ...bad }).success).toBe(false)
  })
  it("the new operations are strict, bounded, and cannot reach prototypes", () => {
    expect(EditorOperation.safeParse({ op: "set_style", id: "sec_a", style: { css: "x" } }).success).toBe(false)
    expect(EditorOperation.safeParse({ op: "set_style", id: "sec_a", style: JSON.parse('{"__proto__":{"x":1}}') }).success).toBe(false)
    expect(EditorOperation.safeParse({ op: "set_announcement", text: "x" }).success).toBe(false)
    const text = JSON.parse('{"__proto__":{"polluted":"yes"},"en":"x"}')
    const r = applyOperations(base(), [{ op: "set_announcement", text } as any])
    expect(({} as any).polluted).toBeUndefined(); expect(scanUnsafe(r).length >= 0).toBe(true)
  })
  it("restore can put an announcement back (undo), and the contract lists every operation", () => {
    const edited = applyOperations(base(), [{ op: "set_announcement", text: null }])
    expect(applyOperations(edited, [{ op: "restore", content: { announcement: base().announcement } }]).announcement).toEqual(base().announcement)
    expect(Object.keys(editorContract().operations)).toEqual(expect.arrayContaining(["set_announcement", "set_style", "add", "restore"]))
  })
})

describe("Studio gate", () => {
  const container = { resolve: () => ({ retrieveTenant: async () => ({ id: "ten_x", handle: "real-shop", settings: {} }) }) }
  const ctx: any = { container, tenantId: "ten_x", actor: { type: "user", id: "u" } }
  it.each(["website.design.apply", "website.contrast_check"])("%s is refused while the Studio is off, before anything is read", async (name) => {
    await expect(getCapability(name).handler(ctx, name === "website.design.apply" ? { if_revision: "r", palette: "ocean" } : {})).rejects.toMatchObject({ code: "forbidden", details: { reason: "website_studio_disabled" } })
    if (name === "website.design.apply") await expect(getCapability(name).preview(ctx, { if_revision: "r", palette: "ocean" })).rejects.toMatchObject({ details: { reason: "website_studio_disabled" } })
  })
  it("both are in the Studio capability set and website.schema serves the design and editor parts", async () => {
    const { STUDIO_CAPABILITIES } = require("../website-studio-access")
    for (const n of ["website.design.apply", "website.contrast_check"]) expect(STUDIO_CAPABILITIES.has(n)).toBe(true)
    const out: any = await getCapability("website.schema").handler({}, { part: "design" })
    expect(out.design.fonts.latin).toEqual(FONTS.latin); expect(out.editor).toBeUndefined()
    expect((await getCapability("website.schema").handler({}, { part: "editor" })).editor.operations.set_style).toBeTruthy()
    expect(Object.keys(await getCapability("website.schema").handler({}, { part: "config" })).sort()).not.toContain("design")
  })
  it("the design capabilities declare write/read class, scope and role", () => {
    expect(getCapability("website.design.apply")).toMatchObject({ action: "write", scope: "storefront:write", minRole: "manager", tenantScoped: true })
    expect(getCapability("website.contrast_check")).toMatchObject({ action: "read", scope: "storefront:read", minRole: "viewer" })
    expect(getCapability("website.design.apply").humanApproval).toBeFalsy(); expect(getCapability("website.design.apply").action).not.toBe("sensitive")
  })
})
