jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { draftRevision, sameScheduledDraft, writeSiteJson } from "../website"
import { compareSites, revertChange, type SiteSnapshot } from "../website-compare"

const colors = { primary: "#111111", accent: "#222222", background: "#ffffff", surface: "#eeeeee", text: "#000000", muted: "#555555" }
const hero = { id: "sec_hero", type: "hero", title: { en: "Welcome", ar: "أهلًا" } }
const text = { id: "sec_text", type: "text", body: { en: "About us" } }
const faq = { id: "sec_faq", type: "faq", items: [] }
const published = (): SiteSnapshot => ({
  theme_id: "sedra",
  config: {
    branding: { store_name: { en: "Shop" }, colors: { ...colors }, font_latin: "Figtree" },
    announcement: null,
    home: { sections: [hero, text, faq] },
    pages: [{ slug: "about", title: { en: "About" }, sections: [{ id: "sec_p", type: "text", body: { en: "p" } }] }],
  },
})
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const ids = (d: SiteSnapshot, p = published()) => compareSites(p, d).map((c) => c.id)

describe("website compare", () => {
  it("reports nothing for equal sites, whatever the object key order", () => {
    const d = published()
    d.config.branding = { font_latin: "Figtree", colors: { ...colors }, store_name: { en: "Shop" } }
    expect(compareSites(published(), d)).toEqual([])
  })

  it("lists design tokens with before and after and a plain summary in both languages", () => {
    const d = published()
    d.config.branding.colors.primary = "#ff0000"
    d.config.branding.button_style = "pill"
    const changes = compareSites(published(), d)
    expect(changes.map((c) => [c.id, c.kind])).toEqual([["token:colors.primary", "changed"], ["token:button_style", "added"]])
    expect(changes[0]).toMatchObject({ area: "token", before: "#111111", after: "#ff0000" })
    expect(changes[0].summary.en).toBe("Primary colour changed from #111111 to #ff0000.")
    expect(changes[0].summary.ar).toContain("#ff0000")
  })

  it("lists added, removed, changed and reordered sections on the home page and on pages", () => {
    const d = published()
    d.config.home.sections = [faq, { ...hero, title: { en: "Hello", ar: "أهلًا" } }, { id: "sec_new", type: "gallery", images: [] }]
    d.config.pages[0].sections = []
    const changes = compareSites(published(), d)
    expect(changes.map((c) => c.id)).toEqual([
      "section:home:sec_hero", "section:home:sec_new", "section:home:sec_text", "section_order:home", "section:page/about:sec_p",
    ])
    expect(changes[0]).toMatchObject({ kind: "changed", page: null, section_id: "sec_hero", section_type: "hero", fields: ["title"] })
    expect(changes[0].summary.en).toBe('Hero section "Hello" on the home page: title changed.')
    expect(changes[1].kind).toBe("added")
    expect(changes[2].kind).toBe("removed")
    expect(changes[3]).toMatchObject({ kind: "reordered", moved: ["sec_faq", "sec_hero"] })
    expect(changes[4]).toMatchObject({ kind: "removed", page: "about" })
  })

  it("lists theme, settings and whole pages", () => {
    const d = published()
    d.theme_id = "retail"
    d.config.announcement = { en: "Sale" }
    d.config.branding.store_name = { en: "New shop" }
    d.config.pages = [{ slug: "help", title: { en: "Help" }, sections: [] }]
    expect(ids(d)).toEqual(["theme", "setting:branding.store_name", "setting:announcement", "page:help", "page:about"])
  })

  it("undoes exactly one change and leaves every other change in the draft", () => {
    const d = published()
    d.theme_id = "retail"
    d.config.branding.colors.primary = "#ff0000"
    d.config.branding.button_style = "pill"
    d.config.announcement = { en: "Sale" }
    d.config.home.sections = [faq, { ...hero, hidden: true }, { id: "sec_new", type: "gallery", images: [] }]
    d.config.pages = [{ slug: "help", title: { en: "Help" }, sections: [] }]
    const all = ids(d)
    const frozen = copy(d)
    for (const id of all) {
      const next = revertChange(d, published(), id)!
      expect(ids(next)).toEqual(all.filter((x) => x !== id))
    }
    expect(d).toEqual(frozen)
  })

  it("undoing every change one by one arrives at the published site", () => {
    let d = published()
    d.config.branding.colors.accent = "#00ff00"
    d.config.branding.header = { sticky: true }
    d.config.home.sections = [faq, hero]
    d.config.pages = []
    for (let i = 0; i < 20 && compareSites(published(), d).length; i++) d = revertChange(d, published(), compareSites(published(), d)[0].id)!
    expect(d).toEqual(published())
  })

  it("puts a removed section back after its published neighbour", () => {
    const d = published()
    d.config.home.sections = [hero, faq]
    expect(revertChange(d, published(), "section:home:sec_text")!.config.home.sections.map((s: any) => s.id)).toEqual(["sec_hero", "sec_text", "sec_faq"])
  })

  it("returns null for a change that does not exist", () => {
    expect(revertChange(published(), published(), "section:home:sec_none")).toBeNull()
  })
})

describe("draft revision and writes", () => {
  it("changes with the theme alone, and still recognises a schedule frozen before the theme was included", () => {
    const draft = { announcement: { en: "x" } }
    expect(draftRevision(draft, "retail")).not.toBe(draftRevision(draft, "sedra"))
    const legacy = require("crypto").createHash("sha256").update(JSON.stringify(draft)).digest("hex").slice(0, 16)
    expect(sameScheduledDraft(legacy, draft, "sedra")).toBe(true)
    expect(sameScheduledDraft(draftRevision(draft, "sedra"), draft, "sedra")).toBe(true)
    expect(sameScheduledDraft(draftRevision(draft, "retail"), draft, "sedra")).toBe(false)
  })

  it("writes the draft and its theme in one compare-and-swap statement", async () => {
    const statements: string[] = [], updates: unknown[] = []
    const c = {
      resolve: (name: string) => (name === ContainerRegistrationKeys.PG_CONNECTION
        ? { raw: async (sql: string) => { statements.push(sql); return { rows: [] } } }
        : { updateWebsites: async (x: unknown) => updates.push(x) }),
    }
    expect(await writeSiteJson(c, "site_1", { draft: { a: 1 } }, { theme_id: "retail", theme_version: 1, draft_changed_by: null }, { draft: { a: 2 }, theme_id: "sedra" })).toBeNull()
    expect(statements).toHaveLength(1)
    expect(statements[0]).toMatch(/set "draft" = .*"theme_id" = \?, "theme_version" = \?.* and draft = \?::jsonb and theme_id = \?/)
    expect(updates).toEqual([])
  })
})
