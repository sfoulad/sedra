import fs from "fs"
import path from "path"
import { SiteConfig, THEMES } from "../website"
import { PROFILE_TOKENS } from "../business-profile"

/**
 * The merchant legal page templates (docs/merchant/legal-templates) must stay valid website pages: each file is a
 * pages[] entry, the bundle is { pages }, and every placeholder appears in both English and Arabic.
 */
const DIR = path.resolve(__dirname, "../../../../../../docs/merchant/legal-templates")
const FILES = { terms: "terms.json", privacy: "privacy.json", "returns-refunds": "returns-refunds.json", delivery: "delivery.json" } as const
const PLACEHOLDER = /\[[A-Z][A-Z0-9 ]*(?:, [a-z ]+)?\]/g

const read = (f: string) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"))
const minimal = (pages: unknown[]) => ({
  branding: { store_name: { en: "Store" }, colors: { primary: "#000000", accent: "#000000", background: "#FFFFFF", surface: "#FFFFFF", text: "#000000", muted: "#666666" } },
  home: { sections: [] },
  pages,
})

/** Every localized string of a page, per language (titles, bodies, SEO, call-to-action texts). */
function strings(node: any, lang: "en" | "ar", out: string[] = []): string[] {
  if (node && typeof node === "object") {
    if (Array.isArray(node)) node.forEach((x) => strings(x, lang, out))
    else for (const [k, v] of Object.entries(node)) {
      if (k === lang && typeof v === "string") out.push(v)
      else strings(v, lang, out)
    }
  }
  return out
}
const placeholders = (texts: string[]) => new Set(texts.flatMap((t) => t.match(PLACEHOLDER) ?? []))

describe("merchant legal page templates", () => {
  const pages = Object.entries(FILES).map(([slug, file]) => ({ slug, file, page: read(file) }))

  it.each(Object.entries(FILES))("%s is a valid website page", (slug, file) => {
    const page = read(file)
    expect(page.slug).toBe(slug)
    const parsed = SiteConfig.safeParse(minimal([page]))
    if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues.slice(0, 5)))
    // sec() types each literal as string, so the union does not narrow on type: read the text body explicitly.
    const texts = parsed.data.pages[0].sections.filter((s) => s.type === "text") as unknown as { body: { en?: string; ar?: string } }[]
    expect(texts.length).toBeGreaterThan(0)
    for (const s of texts) {
      expect(s.body.en?.length).toBeGreaterThan(0)
      expect(s.body.ar?.length).toBeGreaterThan(0)
    }
  })

  it("uses only sections every theme supports", () => {
    const types = new Set(pages.flatMap((p) => p.page.sections.map((s: any) => s.type)))
    for (const theme of THEMES) for (const t of types) expect(theme.sections).toContain(t)
  })

  it.each(Object.entries(FILES))("%s has the same placeholders in English and Arabic", (_slug, file) => {
    const page = read(file)
    const en = [...placeholders(strings(page, "en"))].sort()
    const ar = [...placeholders(strings(page, "ar"))].sort()
    expect(en.length).toBeGreaterThan(0)
    expect(ar).toEqual(en)
  })

  it("the bundle holds the four pages exactly and validates as a whole", () => {
    const bundle = read("pages-bundle.json")
    expect(Object.keys(bundle)).toEqual(["pages"])
    expect(bundle.pages).toEqual(pages.map((p) => p.page))
    expect(SiteConfig.safeParse(minimal(bundle.pages)).success).toBe(true)
  })

  it("the README lists every placeholder used", () => {
    const readme = fs.readFileSync(path.join(DIR, "README.md"), "utf8")
    const used = placeholders(pages.flatMap((p) => [...strings(p.page, "en"), ...strings(p.page, "ar")]))
    for (const p of used) expect(readme).toContain("`" + p + "`")
  })

  it("uses only business profile tokens that exist, the same in English and Arabic, and documented in the README", () => {
    const readme = fs.readFileSync(path.join(DIR, "README.md"), "utf8")
    for (const { file, page } of pages) {
      const tokens = (lang: "en" | "ar") => [...new Set(strings(page, lang).flatMap((t) => t.match(/\{\{\s*[a-z_]+\s*\}\}/g) ?? []))].sort()
      expect(tokens("en").length).toBeGreaterThan(0)
      expect(tokens("ar")).toEqual(tokens("en"))
      for (const t of tokens("en")) {
        expect(PROFILE_TOKENS).toContain(t.replace(/[{}\s]/g, "") as any)
        expect(readme).toContain("`" + t + "`")
      }
      expect(file).toBeTruthy()
    }
  })

  it("names only Sedra and carries no review note", () => {
    for (const { page } of pages) {
      const text = JSON.stringify(page)
      expect(text).not.toMatch(/medusa|foulad/i)
      expect(text).not.toMatch(/legal advice/i)
    }
  })
})
