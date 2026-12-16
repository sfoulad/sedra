import fs from "fs"
import path from "path"

/**
 * D15 criterion 6 (platform-wide): the default legal templates say what the code does and carry no guest wording. Sign-in is required
 * (mobile number, Apple or Google), accounts are never merged automatically, the session is 30 days rolling and 90 days at most, an
 * inactive account closes after 24 months with 30 days notice, sign-in security records are kept 12 months, transaction records are kept.
 */
const DIR = path.resolve(__dirname, "../../../../../../docs/merchant/legal-templates")
const read = (f: string) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"))
const all = (node: any, out: string[] = []): string[] => { if (typeof node === "string") out.push(node); else if (node && typeof node === "object") Object.values(node).forEach((v) => all(v, out)); return out }
const page = (slug: string) => { const p = read("pages-bundle.json").pages.find((x: any) => x.slug === slug); return p }
const section = (slug: string, en: string) => page(slug).sections.find((s: any) => s.title?.en === en)

describe("default legal templates (D15)", () => {
  it("no guest wording anywhere, in any file or language", () => {
    for (const f of ["terms.json", "privacy.json", "returns-refunds.json", "delivery.json", "pages-bundle.json", "README.md"]) {
      const text = f.endsWith(".md") ? fs.readFileSync(path.join(DIR, f), "utf8") : all(read(f)).join("\n")
      // The README may say "no guest checkout"; the pages never mention guests at all.
      const scrubbed = f === "README.md" ? text.replace(/no guest checkout/g, "") : text
      // A standalone "guest" (ضيف) is caught too; "تستضيف" (hosts) is not a guest word.
      expect(scrubbed).not.toMatch(/guest|(^|[^\u0600-\u06FF])ضيف|كضيف|الضيف/i)
    }
  })
  it("the bundle and the single files agree on the changed pages", () => {
    for (const slug of ["terms", "privacy"]) expect(page(slug)).toEqual(read(`${slug}.json`))
  })
  it("terms: sign-in required, no automatic merge, session 30 and 90 days (EN and AR)", () => {
    const s = section("terms", "Your account and signing in")
    expect(s.body.en).toMatch(/sign in to place an order/)
    expect(s.body.en).toMatch(/never merge accounts automatically/)
    expect(s.body.en).toMatch(/30 days/); expect(s.body.en).toMatch(/90 days/)
    expect(s.body.ar).toMatch(/30 يومًا/); expect(s.body.ar).toMatch(/90 يومًا/); expect(s.body.ar).toMatch(/ولا ندمج الحسابات تلقائيًا/)
  })
  it("privacy: sign-in data, Apple and Google, retention (24 months, 30 days notice, 12 months), cookies lifetime", () => {
    const body = (en: string) => section("privacy", en).body
    expect(body("What we collect").en).toMatch(/mobile number/)
    expect(body("Who we share it with").en).toMatch(/Apple or Google/)
    expect(body("How long we keep it").en).toMatch(/24 months/); expect(body("How long we keep it").en).toMatch(/30 days/); expect(body("How long we keep it").en).toMatch(/12 months/)
    expect(body("How long we keep it").ar).toMatch(/24 شهرًا/); expect(body("How long we keep it").ar).toMatch(/12 شهرًا/)
    expect(body("Cookies").en).toMatch(/90 days/)
    expect(body("Cookies").en).not.toMatch(/advertising cookies\. It/) // still states no advertising cookies
    expect(body("Cookies").en).toMatch(/does not use advertising cookies/)
  })
})
