/**
 * Website Studio contract additions requested by Sedra Apple (2026-12-03, additive): which themes render the editing
 * attributes, each section field's type and whether it is localized, and the profile-owned paths. All derived from the
 * live schemas and lists, so the app's copies cannot drift from Core's.
 */
import { studioContract, describeField, isStudioTheme, profileOwnedPaths, sectionFields } from "../website-studio"
import { Section } from "../website"
import { PROFILE_OWNED_BRANDING_KEYS, PROFILE_OWNED_SITE_KEYS } from "../apple-fm/shapes"
import { z } from "zod"

describe("website studio contract additions", () => {
  it("names the themes that render data-sedra-id (the Sedra theme only)", () => {
    expect(isStudioTheme("sedra")).toBe(true)
    expect(isStudioTheme("classic")).toBe(false)
    expect(studioContract().addressing.studio_themes).toEqual(["sedra"])
  })

  it("describes every section type's fields, with localized texts as {en, ar}", () => {
    const f: any = sectionFields()
    const types = (Section.options as any[]).map((o) => String(o.shape.type.value))
    expect(Object.keys(f).sort()).toEqual([...types].sort())
    expect(f.hero.title).toMatchObject({ type: "text", localized: true })
    expect(f.hero.image_url).toMatchObject({ localized: false })
    expect(f.hero.type).toBeUndefined()
    expect(studioContract().sections.fields).toEqual(f)
  })

  it("reads enums, arrays and wrappers from the zod definition", () => {
    const L = z.object({ en: z.string().optional(), ar: z.string().optional() }).strict()
    expect(describeField(L.optional())).toEqual({ type: "text", localized: true, optional: true })
    expect(describeField(z.enum(["a", "b"]).default("a"))).toEqual({ type: "enum", localized: false, optional: true, values: ["a", "b"] })
    expect(describeField(z.array(z.object({ label: L, url: z.string() })))).toEqual({
      type: "array", localized: false, optional: false,
      item: { label: { type: "text", localized: true, optional: false }, url: { type: "string", localized: false, optional: false } },
    })
  })

  it("lists the profile-owned paths from the lists that produce profile_owned_key", () => {
    const paths = profileOwnedPaths()
    for (const k of PROFILE_OWNED_BRANDING_KEYS) expect(paths).toContain(`/branding/${k}`)
    for (const k of PROFILE_OWNED_SITE_KEYS) expect(paths).toContain(`/${k}`)
    expect(studioContract().profile_owned.paths).toEqual(paths)
  })
})
