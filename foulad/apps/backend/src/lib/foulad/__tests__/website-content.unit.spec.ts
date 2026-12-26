import { legalIssues, readabilityIssues } from "../website-content"
import { scanUnsafe } from "../apple-fm/safety"
import { LATEST, legacyTheme } from "../themes"

const page = (slug: string) => ({ slug, title: { en: slug }, sections: [{ type: "text", body: { en: "x" } }] })
const link = (href: string) => ({ label: { en: "Policy" }, href })
const published = { navigation: { footer: [link("/pages/privacy")] }, pages: [page("privacy"), page("refund-policy")] }

describe("published legal notices", () => {
  it("cannot be removed or emptied by anyone", () => {
    for (const next of [{ navigation: { footer: [] }, pages: [] }, { ...published, pages: [page("privacy"), { ...page("refund-policy"), sections: [] }] }]) {
      expect(legalIssues(next, published).map((x) => x.code)).toContain("protected_content")
    }
  })
  it("cannot be hidden or left without text", () => {
    const only = (section: any) => ({ ...published, pages: [page("privacy"), { ...page("refund-policy"), sections: [section] }] })
    for (const s of [{ type: "text", hidden: true, body: { en: "x" } }, { type: "text", title: { en: "Refunds" }, body: { en: " " } }, { type: "faq", items: [] }]) {
      expect(legalIssues(only(s), published).map((x) => x.code)).toEqual(["protected_content"])
    }
    expect(legalIssues(only({ type: "faq", items: [{ q: { en: "Q" }, a: { en: "A" } }] }), published)).toEqual([])
  })
  it("may be moved by a person, not by an AI-assisted change", () => {
    const moved = { navigation: { footer: [link("/pages/privacy-notice")] }, pages: [page("privacy-notice"), page("returns")] }
    expect(legalIssues(moved, published)).toEqual([])
    expect(legalIssues(moved, published, { automated: true })).not.toEqual([])
  })
  it("does not block editing a draft that already lacked them", () => {
    const older = { navigation: { footer: [] }, pages: [] }
    expect(legalIssues(older, published, { current: older })).toEqual([])
    expect(legalIssues(older, published)).not.toEqual([])
  })
})

describe("readable colours", () => {
  const black = { text: "#000000", muted: "#000000", background: "#000000", surface: "#000000" }
  it("refuses text that cannot be read, on the page or on panels", () => {
    expect(readabilityIssues(black).length).toBeGreaterThan(0)
    expect(readabilityIssues({ ...black, background: "#ffffff" }).map((x) => x.code)).toContain("contrast_insufficient")
  })
  it("accepts every theme's own colours and leaves an already published palette", () => {
    for (const t of LATEST.map(legacyTheme)) expect({ theme: t.id, issues: readabilityIssues(t.defaults.colors) }).toEqual({ theme: t.id, issues: [] })
    // The database returns keys in another order than the request sends them.
    expect(readabilityIssues(black, [{ branding: { colors: Object.fromEntries(Object.entries(black).reverse()) } }])).toEqual([])
  })
})

describe("ordinary joiners", () => {
  it("are accepted in emoji and Arabic text, and refused elsewhere", () => {
    expect(scanUnsafe({ t: "\u{1F468}\u200D\u{1F469} مي\u200Cشود" })).toEqual([])
    expect(scanUnsafe({ t: "a\u200Db" }).map((x) => x.code)).toEqual(["unsafe_character"])
  })
})
