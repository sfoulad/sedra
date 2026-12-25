jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { EditOp, applyOperations, compareConfigs, revertUnit, unitValue, editorContract } from "../website-editor"
import { APPROVED_FONTS, blockingFindings, designCatalog, designFindings, designTokenIssues, findingIssues, presetTokens } from "../website-design"
import { HISTORY_MAX_ENTRIES, emptyHistory, hashOf, publicChangedBy, readHistory, recordEdit, restorable, diffKeys } from "../website-history"
import { mandatoryContinuityIssues, mandatoryReport, publishSafeguardIssues, MANDATORY_STOREFRONT } from "../website-mandatory"
import { scanUnsafe } from "../apple-fm/safety"
import { contrastRatio } from "../apple-fm/shapes"
import { SiteConfig } from "../website"

const colors = { primary: "#111111", accent: "#0E7490", background: "#FFFFFF", surface: "#F6F6F4", text: "#111111", muted: "#555555" }
const base = () => ({
  branding: { store_name: { en: "Shop" }, colors: { ...colors }, radius: "8px", font_latin: "Inter", font_arabic: "Tajawal" },
  announcement: null, seo: {}, contact: {}, social: [], navigation: { header: [], footer: [{ id: "nav_t", label: { en: "Terms" }, href: "/pages/terms" }] }, footer: { show_locations: true },
  home: { sections: [
    { id: "sec_a", type: "hero", title: { en: "Hello", ar: "مرحبا" } },
    { id: "sec_b", type: "text", title: { en: "About" }, body: { en: "Body", ar: "نص" } },
    { id: "sec_c", type: "faq", items: [{ q: { en: "Q" }, a: { en: "A" } }] },
  ] },
  pages: [{ slug: "terms", title: { en: "Terms", ar: "الشروط" }, sections: [{ id: "sec_t", type: "text", body: { en: "Terms text" } }] }],
})
const ops = (...o: any[]) => o.map((x) => EditOp.parse(x))
const ids = (cfg: any) => cfg.home.sections.map((s: any) => s.id)

describe("editor operations", () => {
  it("adds after a section, at an index, and returns the new id", () => {
    const r = applyOperations(base(), ops({ op: "section.add", type: "cta_band", fields: { title: { en: "Sale" }, cta: { label: { en: "Go" }, href: "/products" } }, after_id: "sec_a" }))
    expect(r.issues).toEqual([])
    const list = (r.patch.home as any).sections
    expect(list.map((s: any) => s.type)).toEqual(["hero", "cta_band", "text", "faq"])
    expect(list[1].id).toMatch(/^sec_[0-9a-f]{10}$/)
    expect(r.results[0]).toMatchObject({ op: "section.add", id: list[1].id, to_index: 1 })
    expect(Object.keys(r.patch)).toEqual(["home"])
  })
  it("never accepts id or type through fields", () => {
    expect(applyOperations(base(), ops({ op: "section.add", type: "text", fields: { id: "x" } })).issues[0].code).toBe("operation_invalid")
    expect(applyOperations(base(), ops({ op: "section.update", id: "sec_a", fields: { type: "text" } })).issues[0].code).toBe("section_type_immutable")
    expect(applyOperations(base(), ops({ op: "section.update", id: "sec_a", fields: { id: "other" } })).issues[0].code).toBe("section_type_immutable")
  })
  it("moves by index, by direction and after another section; boundaries are refused", () => {
    const m = (o: any) => applyOperations(base(), ops(o))
    expect(ids({ home: { sections: (m({ op: "section.move", id: "sec_c", to_index: 0 }).patch.home as any).sections } })).toEqual(["sec_c", "sec_a", "sec_b"])
    expect(ids({ home: { sections: (m({ op: "section.move", id: "sec_a", direction: "down" }).patch.home as any).sections } })).toEqual(["sec_b", "sec_a", "sec_c"])
    expect(ids({ home: { sections: (m({ op: "section.move", id: "sec_c", direction: "up", steps: 2 }).patch.home as any).sections } })).toEqual(["sec_c", "sec_a", "sec_b"])
    expect(ids({ home: { sections: (m({ op: "section.move", id: "sec_a", after_id: "sec_c" }).patch.home as any).sections } })).toEqual(["sec_b", "sec_c", "sec_a"])
    expect(m({ op: "section.move", id: "sec_a", direction: "up" }).issues[0].code).toBe("invalid_move")
    expect(m({ op: "section.move", id: "sec_c", direction: "down" }).issues[0].code).toBe("invalid_move")
    expect(m({ op: "section.move", id: "sec_a" }).issues[0].code).toBe("operation_invalid")
    expect(m({ op: "section.move", id: "nope", to_index: 0 }).issues[0].code).toBe("section_not_found")
    const r = m({ op: "section.move", id: "sec_a", direction: "down" })
    expect(r.results[0]).toMatchObject({ from_index: 0, to_index: 1 })
  })
  it("duplicates after the original with a new id and without the anchor; the original is unchanged", () => {
    const b: any = base(); b.home.sections[1].anchor = "about"
    const r = applyOperations(b, ops({ op: "section.duplicate", id: "sec_b" }))
    const list = (r.patch.home as any).sections
    expect(list.map((s: any) => s.type)).toEqual(["hero", "text", "text", "faq"])
    expect(list[2].id).not.toBe("sec_b"); expect(list[2].anchor).toBeUndefined(); expect(list[1].anchor).toBe("about")
    expect(list[2].body).toEqual(list[1].body)
    list[2].body.en = "changed"; expect(list[1].body.en).toBe("Body")
    expect(b.home.sections).toHaveLength(3)
  })
  it("updates fields, clears with null, merges style, toggles visibility, removes", () => {
    const r = applyOperations(base(), ops({ op: "section.update", id: "sec_b", fields: { title: { en: "New", ar: "جديد" }, body: null } }, { op: "section.style", id: "sec_b", style: { animation: "fade", background: "surface" } }, { op: "section.visibility", id: "sec_c", hidden: true }, { op: "section.remove", id: "sec_a" }))
    expect(r.issues).toEqual([])
    const list = (r.patch.home as any).sections
    expect(list.map((s: any) => s.id)).toEqual(["sec_b", "sec_c"])
    expect(list[0].title).toEqual({ en: "New", ar: "جديد" }); expect(list[0].body).toBeUndefined(); expect(list[0].style).toEqual({ animation: "fade", background: "surface" })
    expect(list[1].hidden).toBe(true)
    const show = applyOperations({ ...base(), home: { sections: list } }, ops({ op: "section.visibility", id: "sec_c", hidden: false }))
    expect((show.patch.home as any).sections[1].hidden).toBeUndefined()
  })
  it("addresses sections on pages and keeps the input draft untouched", () => {
    const b = base(); const before = JSON.stringify(b)
    const r = applyOperations(b, ops({ op: "section.visibility", id: "sec_t", hidden: true }, { op: "section.add", page: "terms", type: "text", fields: { body: { en: "More" } } }))
    expect(Object.keys(r.patch)).toEqual(["pages"])
    expect((r.patch.pages as any)[0].sections).toHaveLength(2)
    expect(JSON.stringify(b)).toBe(before)
    expect(applyOperations(b, ops({ op: "section.add", page: "ghost", type: "text" })).issues[0].code).toBe("scope_not_found")
  })
  it("a failing operation applies nothing", () => {
    const r = applyOperations(base(), ops({ op: "section.remove", id: "sec_a" }, { op: "section.remove", id: "ghost" }))
    expect(r.patch).toEqual({}); expect(r.issues[0]).toMatchObject({ pointer: "/operations/1", code: "section_not_found" })
  })
  it("navigation, footer and announcement operations touch only their keys", () => {
    const r = applyOperations(base(), ops({ op: "navigation.set", which: "header", items: [{ label: { en: "Shop" }, href: "/products" }] }, { op: "footer.update", fields: { show_locations: false } }, { op: "announcement.set", text: { en: "Sale", ar: "تخفيض" } }))
    expect(Object.keys(r.patch).sort()).toEqual(["announcement", "footer", "navigation"])
    expect((r.patch.navigation as any).footer).toHaveLength(1)
  })
  it("prototype-pollution keys are inert and caught by the validator scan", () => {
    const fields = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"p2":1}}}')
    const r = applyOperations(base(), [{ op: "section.update", id: "sec_a", fields } as any])
    expect(({} as any).polluted).toBeUndefined(); expect(({} as any).p2).toBeUndefined()
    expect(scanUnsafe(r.patch).map((i) => i.code)).toContain("forbidden_key")
    expect(SiteConfig.safeParse({ ...base(), ...r.patch }).success).toBe(false)
  })
  it("the operation schema is strict and bounded", () => {
    expect(EditOp.safeParse({ op: "section.remove", id: "a", extra: 1 }).success).toBe(false)
    expect(EditOp.safeParse({ op: "run_script", code: "x" }).success).toBe(false)
    expect(EditOp.safeParse({ op: "section.remove", id: "../etc" }).success).toBe(false)
    expect(editorContract().section_types).toContain("image_banner")
  })
})

describe("design tokens and accessibility", () => {
  it("every approved palette and industry preset passes the blocking checks", () => {
    for (const p of designCatalog().palettes) expect({ id: p.id, blocking: blockingFindings(designFindings({ colors: p.colors })).map((f) => f.id) }).toEqual({ id: p.id, blocking: [] })
    for (const id of ["retail", "cafe", "beauty", "services", "fashion"]) expect(blockingFindings(designFindings(presetTokens(id)))).toEqual([])
  })
  it("reports exact ratios and fails below 4.5:1", () => {
    const f = designFindings({ colors: { ...colors, text: "#777777" } })
    const t = f.find((x) => x.id === "text_on_background")!
    expect(t.ratio).toBe(Math.round(contrastRatio("#777777", "#FFFFFF") * 100) / 100); expect(t.ratio).toBe(4.48)
    expect(t).toMatchObject({ passed: false, severity: "error", required: 4.5, wcag: "1.4.3" })
    expect(designFindings({ colors: { ...colors, text: "#767676" } }).find((x) => x.id === "text_on_background")).toMatchObject({ passed: true, ratio: 4.54 })
    expect(findingIssues(f).map((i) => i.code)).toContain("contrast_insufficient")
    expect(designFindings({ colors: { ...colors, text: "#000000" } }).find((x) => x.id === "text_on_background")!.ratio).toBe(21)
  })
  it("flags links, muted text on surfaces and button labels", () => {
    const ids = blockingFindings(designFindings({ colors: { ...colors, muted: "#999999", accent: "#797979" } })).map((f) => f.id)
    expect(ids).toEqual(expect.arrayContaining(["muted_on_background", "muted_on_surface", "button_label_on_accent"]))
  })
  it("type scale, spacing and reduced motion findings come from the storefront values", () => {
    const f = designFindings({ colors, type_scale: "compact", spacing: "compact", motion: "none" }, { animations: ["zoom"] })
    expect(f.find((x) => x.id === "min_font_size")).toMatchObject({ passed: true, ratio: 15.04 })
    expect(f.find((x) => x.id === "tap_target")).toMatchObject({ passed: true, ratio: 28 })
    expect(f.find((x) => x.id === "reduced_motion")!.message).toMatch(/not played/)
  })
  it("rejects fonts, radius steps, artwork and gradient angles outside the catalogue, but only when changed", () => {
    const prev = { font_latin: "Inter", radius: "8px", font_arabic: "Tajawal" }
    expect(designTokenIssues(prev, { ...prev, font_latin: "Comic Sans" }).map((i) => i.code)).toEqual(["token_not_approved"])
    expect(designTokenIssues(prev, { ...prev, font_latin: "x;}body{display:none" })).toHaveLength(1)
    expect(designTokenIssues(prev, { ...prev, radius: "13px" })).toHaveLength(1)
    expect(designTokenIssues(prev, { ...prev, art: "neon" })).toHaveLength(1)
    expect(designTokenIssues(prev, { ...prev, gradient: { from: "#111111", to: "#222222", angle: 77 } })).toHaveLength(1)
    expect(designTokenIssues({ ...prev, font_latin: "Legacy Font" }, { ...prev, font_latin: "Legacy Font" })).toEqual([])
    expect(designTokenIssues(prev, { ...prev, font_latin: APPROVED_FONTS.latin[3], radius: "16px" })).toEqual([])
  })
  it("the catalogue is closed: no css, no free fonts, secondary maps to accent", () => {
    const c: any = designCatalog()
    expect(c.colors.aliases.secondary).toBe("accent"); expect(JSON.stringify(c)).not.toMatch(/url\(|@import|<script/)
    expect(c.animations.section_style_animation).toContain("fade"); expect(c.fonts.latin).toContain("Inter")
  })
})

describe("mandatory components", () => {
  it("a legal page and footer policy link cannot be removed or have all sections hidden", () => {
    const b: any = base()
    const gone = { ...b, pages: [], navigation: { header: [], footer: [] } }
    expect(mandatoryContinuityIssues(b, gone).map((i) => i.code)).toEqual(["mandatory_component_removed", "mandatory_component_removed"])
    const hidden = { ...b, pages: [{ ...b.pages[0], sections: [{ ...b.pages[0].sections[0], hidden: true }] }] }
    expect(mandatoryContinuityIssues(b, hidden).map((i) => i.code)).toEqual(["mandatory_component_hidden"])
    expect(mandatoryContinuityIssues(b, b)).toEqual([])
    expect(mandatoryContinuityIssues(null, gone)).toEqual([])
    expect(mandatoryContinuityIssues({ ...b, pages: [{ slug: "about", title: {}, sections: [] }] }, { ...b, pages: [] })).toEqual([])
  })
  it("the intrinsic set is not configurable and the report lists it", () => {
    expect(MANDATORY_STOREFRONT.intrinsic.map((x) => x.id)).toEqual(["authentication", "cart", "checkout", "customer_consent"])
    const r = mandatoryReport(base())
    expect(r.intrinsic.every((x) => x.controlled_by_website_configuration === false)).toBe(true)
    expect(r.legal_pages).toEqual([{ slug: "terms", visible: true }]); expect(r.ok).toBe(true)
  })
  it("publish safeguards block lost legal pages and newly unreadable text, not old failures", () => {
    const b: any = base()
    expect(publishSafeguardIssues(b, { ...b, pages: [] }).map((i) => i.code)).toContain("mandatory_component_removed")
    const bad = { ...b, branding: { ...b.branding, colors: { ...colors, text: "#BBBBBB" } } }
    expect(publishSafeguardIssues(b, bad).map((i) => i.code)).toContain("contrast_insufficient")
    expect(publishSafeguardIssues(bad, bad)).toEqual([])
    expect(publishSafeguardIssues(null, b)).toEqual([])
  })
})

describe("comparison", () => {
  it("lists added, removed, edited, reordered, visibility, token, navigation and page changes with plain-language summaries (en, ar)", () => {
    const from: any = base(); const to: any = base()
    to.home.sections = [to.home.sections[2], { ...to.home.sections[0], title: { en: "Hello!", ar: "أهلا" } }, { id: "sec_n", type: "cta_band", title: { en: "عرض خاص", ar: "عرض خاص" }, cta: { label: { en: "Go" }, href: "/products" } }]
    to.home.sections[0] = { ...to.home.sections[0], hidden: true }
    to.branding.colors.primary = "#0B4F8A"; to.branding.radius = "16px"; to.navigation.header = [{ id: "n1", label: { en: "Shop" }, href: "/products" }]
    to.pages.push({ slug: "faq", title: { en: "FAQ" }, sections: [] })
    const r = compareConfigs(from, to, { fromTheme: "sedra", toTheme: "sedra" })
    const by = Object.fromEntries(r.changes.map((c) => [c.id, c]))
    expect(by["section:sec_n"]).toMatchObject({ change: "added", kind: "section" })
    expect(by["section:sec_b"]).toMatchObject({ change: "removed" })
    expect(by["section:sec_a"]).toMatchObject({ change: "edited", fields: ["title"] })
    expect(by["visibility:sec_c"]).toMatchObject({ change: "visibility" }); expect(by["visibility:sec_c"].summary.en).toMatch(/hidden/)
    expect(by["order:home"]).toMatchObject({ change: "reordered" })
    expect(by["tokens:colors"].keys).toEqual([{ key: "colors", from: from.branding.colors, to: to.branding.colors }])
    expect(by["tokens:shape"].keys).toEqual([{ key: "radius", from: "8px", to: "16px" }])
    expect(by["navigation:header"]).toBeDefined(); expect(by["page:faq"]).toMatchObject({ change: "added" })
    expect(by["section:sec_n"].summary.ar).toContain("عرض خاص")
    for (const c of r.changes) { expect(c.summary.en.length).toBeGreaterThan(5); expect(c.summary.ar.length).toBeGreaterThan(5) }
    expect(r.summary.en).toMatch(/change\(s\)/); expect(r.has_changes).toBe(true)
  })
  it("identical configurations have no changes; a missing base compares as empty", () => {
    expect(compareConfigs(base(), base()).has_changes).toBe(false)
    expect(compareConfigs({ home: { sections: [] }, pages: [] }, base()).changes.some((c) => c.id === "section:sec_a" && c.change === "added")).toBe(true)
  })
  it("a theme change is reported but not actionable", () => {
    const t = compareConfigs(base(), base(), { fromTheme: "classic", toTheme: "sedra" }).changes[0]
    expect(t).toMatchObject({ id: "theme", actionable: false })
  })
  it("handles large drafts (30 pages of 30 sections) quickly and truncates the list", () => {
    const big = (n: number) => { const b: any = base(); b.pages = Array.from({ length: 30 }, (_, p) => ({ slug: `p${p}`, title: { en: `P${p}` }, sections: Array.from({ length: 30 }, (_, i) => ({ id: `s${p}_${i}`, type: "text", body: { en: `t${n}${i}` } })) })); return b }
    const t0 = Date.now(); const r = compareConfigs(big(1), big(2), { max: 100 })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(r.total).toBe(900); expect(r.truncated).toBe(true); expect(r.changes).toHaveLength(100)
  })
  it("accepted flags follow the content: an edit after accepting un-accepts", () => {
    const to: any = base(); to.home.sections[0].title = { en: "Changed" }
    const accepted = { "section:sec_a": hashOf(unitValue(to, "section:sec_a")) }
    expect(compareConfigs(base(), to, { accepted, hashOf }).changes.find((c) => c.id === "section:sec_a")!.accepted).toBe(true)
    to.home.sections[0].title = { en: "Changed again" }
    expect(compareConfigs(base(), to, { accepted, hashOf }).changes.find((c) => c.id === "section:sec_a")!.accepted).toBe(false)
  })
  it("discarding every actionable change restores the base", () => {
    const from: any = base(); const to: any = base()
    to.home.sections = [to.home.sections[2], { ...to.home.sections[0], title: { en: "X" }, hidden: true }, { id: "sec_n", type: "text", body: { en: "n" } }]
    to.branding.colors.primary = "#0B4F8A"; to.branding.font_latin = "Lora"; to.navigation.header = [{ id: "n1", label: { en: "S" }, href: "/p" }]
    to.pages = [{ slug: "faq", title: { en: "FAQ" }, sections: [] }]; to.announcement = { en: "hi" }; to.footer = { show_locations: false }
    const d: any = JSON.parse(JSON.stringify(to))
    for (const c of compareConfigs(from, d).changes.filter((x) => x.actionable)) expect({ id: c.id, ok: revertUnit(d, from, c.id) }).toEqual({ id: c.id, ok: true })
    expect(compareConfigs(from, d).changes.filter((c) => c.actionable)).toEqual([])
    expect(JSON.stringify(d.home)).toBe(JSON.stringify(from.home)); expect(d.pages).toEqual(from.pages)
    expect(revertUnit(d, from, "bogus:1")).toBe(false)
  })
})

describe("draft history", () => {
  const entry = (n: number, from?: number) => ({ op: "edit", label: `e${n}`, rev_before: `r${from ?? n - 1}`, rev_after: `r${n}`, before: { announcement: null }, after: { announcement: { en: `${n}` } }, keys: ["announcement"] })
  it("records, drops redo entries on a new edit, and is bounded", () => {
    let h = emptyHistory()
    for (let i = 1; i <= HISTORY_MAX_ENTRIES + 5; i++) h = recordEdit(h, entry(i))
    expect(h.entries).toHaveLength(HISTORY_MAX_ENTRIES); expect(h.cursor).toBe(HISTORY_MAX_ENTRIES); expect(h.entries[0].label).toBe("e6")
    const undone = { ...h, cursor: h.cursor - 2 }
    const after = recordEdit(undone, entry(99, undone.entries[undone.cursor - 1].rev_after.slice(1) as any))
    expect(after.entries).toHaveLength(undone.cursor + 1); expect(after.entries.at(-1)!.label).toBe("e99")
  })
  it("a broken chain starts over; huge entries are not stored", () => {
    let h = recordEdit(emptyHistory(), entry(1)); h = recordEdit(h, entry(2))
    expect(recordEdit(h, { ...entry(3), rev_before: "other" }).entries).toHaveLength(1)
    const huge = recordEdit(emptyHistory(), { ...entry(1), after: { announcement: "x".repeat(500_000) } })
    expect(huge.entries).toHaveLength(0)
  })
  it("keeps accepted marks, hides itself from clients and restores absent keys neutrally", () => {
    const cb = { type: "user", id: "u", edit_history: { v: 1, cursor: 1, entries: [], accepted: { "section:a": "h" } } }
    expect(publicChangedBy(cb)).toEqual({ type: "user", id: "u" }); expect(readHistory(cb).accepted).toEqual({ "section:a": "h" })
    expect(publicChangedBy({ edit_history: {} })).toBeNull(); expect(readHistory(null).cursor).toBe(0)
    expect(restorable("catalog", null)).toEqual({}); expect(restorable("announcement", null)).toBeNull()
    expect(diffKeys({ a: 1, announcement: null }, { announcement: { en: "x" } }).keys).toEqual(["announcement"])
  })
})
