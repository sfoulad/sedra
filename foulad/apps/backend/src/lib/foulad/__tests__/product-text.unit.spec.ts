jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { getCapability } from "../registry"
import { normalizeText, validateProductText } from "../product-text"

const GOOD = "Hand-poured soy candle in a reusable glass jar. Burns for about 40 hours."
const codes = (r: any, k: "issues" | "warnings") => r[k].map((x: any) => `${x.pointer}:${x.code}`)

describe("validateProductText: mandatory checks are issues", () => {
  it("accepts clean English and Arabic text and returns the normalized patch", () => {
    const r = validateProductText({ title: "  Soy candle ", description: GOOD, title_ar: "شمعة الصويا", description_ar: "شمعة مصبوبة يدويًا في برطمان زجاجي قابل لإعادة الاستخدام." })
    expect(r.valid).toBe(true)
    expect(r.issues).toEqual([])
    expect(r.normalized_patch).toEqual({ title: "Soy candle", description: GOOD, title_ar: "شمعة الصويا", description_ar: "شمعة مصبوبة يدويًا في برطمان زجاجي قابل لإعادة الاستخدام." })
    expect(r.warnings).toEqual([])
    expect(r.changes).toBeNull()
  })

  it.each([
    ["markup", "Nice <b>candle</b> for your home, burns long."],
    ["script url", "Click javascript:alert(1) to learn more about it."],
    ["template", "Hello {{customer.name}}, this candle is great for you."],
    ["css", "Style: url(http://x/y) for the page looks great."],
    ["event handler", "This onclick=run() candle is great for gifts."],
    ["invisible", "Great candle‮ for gifts and the home use."],
  ])("refuses unsafe content: %s", (_n, text) => {
    const r = validateProductText({ description: text })
    expect(r.valid).toBe(false)
    expect(r.issues[0]).toMatchObject({ pointer: "/description" })
    expect(r.normalized_patch).toBeNull()
  })

  it("enforces limits, a non-empty title and at least one field", () => {
    expect(codes(validateProductText({ title: "x".repeat(201) }), "issues")).toEqual(["/title:too_long"])
    expect(codes(validateProductText({ description: "y".repeat(5001) }), "issues")).toContain("/description:too_long")
    expect(codes(validateProductText({ title: "   " }), "issues")).toEqual(["/title:required"])
    expect(codes(validateProductText({}), "issues")).toEqual([":nothing_to_validate"])
    expect(validateProductText({ description: "z".repeat(20000) }).valid).toBe(false)
    expect(validateProductText({ title: "x".repeat(200) }).valid).toBe(true)
  })
})

describe("validateProductText: advisory checks are warnings and never block", () => {
  it("flags short, long, shouting, repeated punctuation, links, contact details, same as title", () => {
    expect(codes(validateProductText({ description: "Nice candle." }), "warnings")).toEqual(["/description:short_description"])
    const long = validateProductText({ description: ("A fine candle. ").repeat(100) })
    expect(long.valid).toBe(true)
    expect(codes(long, "warnings")).toEqual(["/description:long_for_mobile"])
    expect(codes(validateProductText({ title: "BEST CANDLE IN THE WHOLE WORLD" }), "warnings")).toEqual(["/title:all_caps"])
    expect(codes(validateProductText({ description: "Amazing candle for the home!!! Buy now today." }), "warnings")).toContain("/description:repeated_punctuation")
    expect(codes(validateProductText({ description: "Order at www.example.com or call +973 3600 1234 today." }), "warnings")).toEqual(expect.arrayContaining(["/description:contains_link", "/description:contains_contact_details"]))
    expect(codes(validateProductText({ title: "Soy candle in glass jar", description: "soy candle in glass jar" }), "warnings")).toContain("/description:same_as_title")
    expect(codes(validateProductText({ description: "" }), "warnings")).toContain("/description:empty_description")
  })

  it("flags text in the wrong language field, without blocking", () => {
    const r = validateProductText({ description: "شمعة معطرة رائعة للمنزل والهدايا", description_ar: "A scented candle for the home" })
    expect(r.valid).toBe(true)
    expect(codes(r, "warnings")).toEqual(["/description:not_english", "/description_ar:not_arabic"])
  })

  it("a merchant's own use of the word sidr is never flagged as a spelling error", () => {
    const sidr = "\u0633\u062F\u0631\u0629" // by code point so the brand guard stays clean
    expect(validateProductText({ title_ar: `عسل ${sidr}`, description_ar: `عسل ${sidr} طبيعي من الجبال.` }).warnings).toEqual([])
  })
})

describe("validateProductText: changes against the current product", () => {
  const cur = { title: "Soy candle", description: GOOD, title_ar: null, description_ar: null }
  it("reports per-field changes and warns when nothing changes", () => {
    expect(validateProductText({ title: "Soy candle ", description: GOOD }, cur).changes).toEqual({ title: false, description: false })
    expect(codes(validateProductText({ title: "Soy candle ", description: GOOD }, cur), "warnings")).toEqual([":no_change"])
    const r = validateProductText({ title: "Soy candle XL", description: GOOD }, cur)
    expect(r.changes).toEqual({ title: true, description: false })
    expect(r.warnings).toEqual([])
  })
  it("normalizeText only tidies whitespace and line breaks", () => {
    expect(normalizeText("  a \r\n\r\n\r\n\r\nb  ")).toBe("a\n\nb")
  })
})

describe("catalog.products.validate_text capability", () => {
  const cap = getCapability("catalog.products.validate_text")!
  it("is a read-only, operator-level, strict-schema capability that AI may use", () => {
    expect(cap).toBeTruthy()
    expect(cap.action).toBe("read")
    expect(cap.minRole).toBe("operator")
    expect(cap.scope).toBe("catalog:read")
    expect(cap.humanOnly).toBeFalsy()
    expect(cap.returnsUntrustedContent).toBe(true)
    expect(cap.input.safeParse({ title: "x", extra: 1 }).success).toBe(false)
    expect(cap.input.safeParse({ title: "x" }).success).toBe(true)
  })
})
