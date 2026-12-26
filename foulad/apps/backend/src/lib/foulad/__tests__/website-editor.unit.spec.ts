import { readFileSync } from "fs"
import path from "path"
import { POLICY, POLICY_AR, EditorOperation, applyOperations, changedKeys, essentialViolations, newProtocolRelativeLinks } from "../website-editor"

const draft = () => ({
  home: { sections: [
    { type: "hero", id: "sec_a", title: { en: "Hello" }, anchor: "top" },
    { type: "faq", id: "sec_b", items: [] },
    { type: "text", id: "sec_c", title: { en: "Privacy notice" }, body: { en: "x" } },
  ] },
  pages: [{ slug: "returns-policy", title: { en: "Returns" }, sections: [{ type: "text", id: "sec_p", body: { en: "y" } }] }],
  navigation: { header: [{ id: "nav_h", label: { en: "About" }, href: "/pages/about" }], footer: [{ id: "nav_t", label: { en: "Terms" }, href: "/pages/terms" }, { id: "nav_c", label: { ar: "سياسة الخصوصية" }, href: "/pages/p1" }, { id: "nav_x", label: { en: "Blog" }, href: "/pages/blog" }] },
  footer: { show_locations: true },
})
const run = (...ops: any[]) => applyOperations(draft(), ops.map((o) => EditorOperation.parse(o)))
const ids = (cfg: any) => cfg.home.sections.map((s: any) => s.id)

describe("website editor operations", () => {
  it("adds, moves, duplicates, hides, updates and removes by id, without touching the input", () => {
    const before = draft()
    const added = applyOperations(before, [{ op: "add", section: { type: "announcement", id: "sec_a", text: { en: "n" } }, index: 1 }])
    expect(added.home.sections[1].type).toBe("announcement")
    expect(added.home.sections[1].id).not.toBe("sec_a")
    expect(before).toEqual(draft())
    expect(ids(run({ op: "move", id: "sec_c", index: 0 }))).toEqual(["sec_c", "sec_a", "sec_b"])
    const dup = run({ op: "duplicate", id: "sec_a" })
    expect(dup.home.sections[1]).toMatchObject({ type: "hero", title: { en: "Hello" } })
    expect(dup.home.sections[1].id).not.toBe("sec_a")
    expect(dup.home.sections[1].anchor).toBeUndefined()
    expect(run({ op: "set_hidden", id: "sec_a", hidden: true }).home.sections[0].hidden).toBe(true)
    expect(run({ op: "set_hidden", id: "sec_a", hidden: false }).home.sections[0].hidden).toBeUndefined()
    const up = run({ op: "update", id: "sec_a", set: { title: { en: "New" }, anchor: null } }).home.sections[0]
    expect(up).toMatchObject({ title: { en: "New" } })
    expect(up.anchor).toBeUndefined()
    expect(ids(run({ op: "remove", id: "sec_b" }))).toEqual(["sec_a", "sec_c"])
    expect(changedKeys(draft(), run({ op: "remove", id: "sec_b" }))).toEqual(["home"])
    expect(changedKeys(draft(), run({ op: "update", id: "sec_p", set: { body: { en: "z" } } }))).toEqual(["pages"])
  })

  it("addresses a section without an id by its position and refuses unknown ids, pages and fixed fields", () => {
    const old = draft() as any
    delete old.home.sections[1].id
    expect(applyOperations(old, [{ op: "remove", id: "home-1" }]).home.sections).toHaveLength(2)
    expect(() => run({ op: "remove", id: "sec_zz" })).toThrow(/no section/)
    expect(() => run({ op: "add", page: "nope", section: { type: "contact" } })).toThrow(/no page/)
    for (const set of [{ id: "x" }, { type: "text" }, { hidden: true }, JSON.parse('{"__proto__":{}}')]) expect(() => applyOperations(draft(), [{ op: "update", id: "sec_a", set }])).toThrow(/cannot be set/)
  })

  it("has no operation that publishes or reaches sign in, cart, checkout or the theme", () => {
    for (const op of ["publish", "set_theme", "set_checkout", "set_branding"]) expect(EditorOperation.safeParse({ op }).success).toBe(false)
    expect(EditorOperation.safeParse({ op: "restore", content: { checkout: {} } }).success).toBe(false)
  })

  it("refuses to remove or hide legal notices, and allows other edits and rewording", () => {
    const violations = (...ops: any[]) => essentialViolations(draft(), run(...ops)).map((v) => v.code)
    expect(violations({ op: "set_navigation", footer: draft().navigation.footer.slice(1) })).toEqual(["essential_link"])
    expect(violations({ op: "set_navigation", footer: [draft().navigation.footer[0]] })).toEqual(["essential_link"])
    expect(violations({ op: "restore", content: { pages: [] } })).toContain("essential_page")
    expect(violations({ op: "set_hidden", id: "sec_p", hidden: true })).toEqual(["essential_page"])
    expect(violations({ op: "set_hidden", id: "sec_c", hidden: true })).toEqual(["essential_section"])
    expect(violations({ op: "remove", id: "sec_c" })).toEqual(["essential_section"])
    expect(violations({ op: "update", id: "sec_c", set: { title: { en: "News" } } })).toEqual(["essential_section"])
    expect(violations({ op: "remove", id: "sec_b" })).toEqual([])
    expect(violations({ op: "move", id: "sec_c", index: 0 })).toEqual([])
    expect(violations({ op: "set_navigation", header: [], footer: draft().navigation.footer.filter((n) => n.id !== "nav_x") })).toEqual([])
  })

  it("refuses to rewrite or shadow a legal link or rename a legal page, and allows reordering and a missing language", () => {
    const [terms, privacy, blog] = draft().navigation.footer
    const codes = (...ops: any[]) => essentialViolations(draft(), run(...ops)).map((v) => v.code)
    const footer = (...f: any[]) => ({ op: "set_navigation", footer: f })
    expect(codes(footer({ ...terms, label: { en: "Click here" } }, privacy, blog))).toEqual(["essential_link"])
    expect(codes(footer({ ...terms, href: "https://elsewhere.example/terms" }, privacy, blog))).toEqual(["essential_link"])
    expect(codes(footer({ label: { en: "Offers" }, href: terms.href }, terms, privacy, blog))).toEqual(["essential_link"])
    expect(codes(footer(blog, privacy, { ...terms, label: { en: "Terms", ar: "الشروط" } }))).toEqual([])
    expect(codes({ op: "restore", content: { pages: [{ ...draft().pages[0], title: { en: "Offers" } }] } })).toEqual(["essential_page"])
  })

  it("flags only newly introduced protocol-relative and backslash links", () => {
    const before = { navigation: { footer: [{ href: "//old.example" }] } }
    const after = { navigation: { footer: [{ href: "//old.example" }, { href: "//evil.example" }, { href: "/\\evil.example" }, { href: "/products" }, { href: "https://ok.example" }] } }
    expect(newProtocolRelativeLinks(before, after)).toEqual(["//evil.example", "/\\evil.example"])
  })

  it("uses the storefront's own policy link test", () => {
    const nav = readFileSync(path.join(__dirname, "../../../../../storefront/src/nav.ts"), "utf8")
    expect(nav).toContain(`const POLICY = ${POLICY.toString()}`)
    expect(nav).toContain(`const POLICY_AR = ${POLICY_AR.toString()}`)
  })
})
