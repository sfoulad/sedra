import { contentView, storefrontContentPatch } from "../storefront-content"

describe("storefront.content.update maps onto the website draft", () => {
  const draft = { announcement: null, seo: { title: { en: "T" } }, branding: { colors: { primary: "#111111", text: "#1D1D1F" } }, home: { sections: [{ type: "text", body: { en: "x" } }, { id: "h", type: "hero", title: { en: "Old" } }] } }
  it("announcement, seo description and colours become draft keys; other draft values are kept", () => {
    const p: any = storefrontContentPatch(draft, { announcement: { en: "Sale" }, seo_description: { en: "D" }, theme_tokens: { accent: "#8A5A00" } })
    expect(p.announcement).toEqual({ en: "Sale" })
    expect(p.seo).toEqual({ title: { en: "T" }, description: { en: "D" } })
    expect(p.branding.colors).toEqual({ primary: "#111111", text: "#1D1D1F", accent: "#8A5A00" })
    expect(Object.keys(p)).toEqual(["announcement", "seo", "branding"])
  })
  it("hero texts edit the existing hero in place; a missing hero is added only with a title", () => {
    const p: any = storefrontContentPatch(draft, { hero_title: { en: "New" }, hero_subtitle: { en: "Sub" } })
    expect(p.home.sections[1]).toMatchObject({ id: "h", title: { en: "New" }, subtitle: { en: "Sub" } })
    expect(p.home.sections).toHaveLength(2)
    const none: any = { home: { sections: [] } }
    expect((storefrontContentPatch(none, { hero_title: { en: "Hi" } }) as any).home.sections[0]).toMatchObject({ type: "hero", title: { en: "Hi" } })
    expect(() => storefrontContentPatch(none, { hero_subtitle: { en: "x" } })).toThrow(/no hero/)
  })
  it("the input draft is never mutated and contentView mirrors storefront.content.get", () => {
    storefrontContentPatch(draft, { hero_title: { en: "New" } })
    expect((draft.home.sections[1] as any).title).toEqual({ en: "Old" })
    expect(contentView(draft)).toEqual({ announcement: null, hero_title: { en: "Old" }, hero_subtitle: null, seo_description: null })
  })
})
