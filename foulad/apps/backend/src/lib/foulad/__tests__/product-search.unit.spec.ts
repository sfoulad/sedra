/**
 * D16 criterion 1: Arabic normalisation and Arabic/English product search, on a 60-product fixture; the route reads only
 * the publishable key's business.
 */
import { normalizeSearchText, searchProducts } from "../search"

let tenantProducts: string[] = []
jest.mock("../scope", () => ({ TenantScope: { productIds: async (_c: any, tenantId: string) => (tenantId === "ten_1" ? tenantProducts : ["must-not-be-read"]) } }))
jest.mock("../../../api/store/foulad/_tenant", () => ({ storeTenant: async () => ({ tenant: { id: "ten_1", status: "active" }, salesChannelIds: ["sc_1"] }) }))
import { GET } from "../../../api/store/foulad/search/route"

describe("normalizeSearchText", () => {
  it.each([
    ["أحمد", "احمد"], ["إبراهيم", "ابراهيم"], ["آمنة", "امنه"], ["ٱلله", "الله"], // alef forms, ta marbuta
    ["مستشفى", "مستشفي"], ["علی", "علي"], ["ياسمين", "ياسمين"], // alef maqsura, Persian ya
    ["مُحَمَّد", "محمد"], ["كِتَابٌ", "كتاب"], ["مـــحمد", "محمد"], // diacritics, tatweel
    ["قهوة", "قهوه"], ["قهوه", "قهوه"], ["كتاب", "كتاب"], ["کتاب", "كتاب"],
    ["شاي ٢٥٠ جم", "شاي 250 جم"], ["Tea-Mug, 2PK", "tea mug 2pk"], ["  Green   Tea ", "green tea"],
  ])("%s -> %s", (input, expected) => expect(normalizeSearchText(input)).toBe(expected))
  it("returns an empty string for non-text", () => {
    for (const v of [null, undefined, 3, {}]) expect(normalizeSearchText(v)).toBe("")
  })
})

/** 60 products: 20 items x 3 variants of wording, each with an English title and an Arabic title in metadata. */
const ITEMS: [string, string][] = [
  ["Tea", "شاي"], ["Coffee", "قهوة"], ["Honey", "عسل"], ["Dates", "تمر"], ["Rice", "أرز"], ["Olive Oil", "زيت زيتون"], ["Saffron", "زعفران"], ["Cardamom", "هيل"],
  ["Incense", "بخور"], ["Perfume", "عطر"], ["Oud", "عود"], ["Soap", "صابون"], ["Candle", "شمعة"], ["Mug", "كوب"], ["Bag", "حقيبة"], ["Scarf", "وشاح"],
  ["Notebook", "دفتر"], ["Pen", "قلم"], ["Book", "كتاب"], ["Umbrella", "مظلة"],
]
const PRODUCTS = Array.from({ length: 60 }, (_, i) => {
  const [en, ar] = ITEMS[i % ITEMS.length]
  const kind = ["Classic", "Premium", "Gift"][Math.floor(i / ITEMS.length)]
  const kindAr = ["كلاسيك", "فاخر", "هدية"][Math.floor(i / ITEMS.length)]
  return {
    id: `prod_${String(i).padStart(2, "0")}`, title: `${kind} ${en}`, handle: `${kind}-${en}`.toLowerCase().replace(/\s+/g, "-"),
    description: `${en} for every day`, metadata: { title_ar: `${ar} ${kindAr}`, description_ar: `${ar} لكل يوم` },
    created_at: new Date(2026, 0, 1 + i).toISOString(), categories: [{ id: i % 2 ? "pcat_a" : "pcat_b" }], variants: [{ sku: `SKU-${i}` }],
  }
})

describe("searchProducts on a 60-product fixture", () => {
  // Ten fixed query pairs: the Arabic query must return exactly the set the English one does.
  const PAIRS: [string, string][] = [
    ["tea", "شاي"], ["coffee", "قهوة"], ["honey", "عسل"], ["dates", "تمر"], ["rice", "ارز"], // أرز typed without the hamza matches too
    ["oud", "عود"], ["candle", "شمعه"], ["mug", "كوب"], ["scarf", "وشاح"], ["umbrella", "مظلة"], // شمعه: ta marbuta typed as ha
  ]
  it.each(PAIRS)("%s and %s return the same products", (en, ar) => {
    const e = searchProducts(PRODUCTS, en).map((p) => p.id)
    const a = searchProducts(PRODUCTS, ar).map((p) => p.id)
    expect(e.length).toBeGreaterThan(0)
    expect(new Set(a)).toEqual(new Set(e))
  })

  it("the fixed 10 pairs cover 10 distinct sets", () => {
    expect(new Set(PAIRS.map(([en]) => searchProducts(PRODUCTS, en).map((p) => p.id).join())).size).toBe(10)
  })

  it("an Arabic query with diacritics, hamza and tatweel finds the same product", () => {
    const base = searchProducts(PRODUCTS, "ارز").map((p) => p.id)
    for (const q of ["أرز", "اَرْز", "أرز", "ـأرز"]) expect(searchProducts(PRODUCTS, q).map((p) => p.id)).toEqual(base)
  })

  it("every word must match; the title ranks above description, newest first inside a group", () => {
    const r = searchProducts(PRODUCTS, "premium tea")
    expect(r.map((p) => p.title)).toEqual(["Premium Tea"])
    const tea = searchProducts(PRODUCTS, "tea")
    expect(tea.map((p) => p.title.endsWith("Tea"))).toEqual([true, true, true])
    expect(tea.map((p) => p.id)).toEqual(["prod_40", "prod_20", "prod_00"])
  })

  it("matches the handle, a SKU and the Arabic description, and finds nothing for an unknown word", () => {
    expect(searchProducts(PRODUCTS, "sku-7").map((p) => p.id)).toContain("prod_07")
    expect(searchProducts(PRODUCTS, "لكل يوم")).toHaveLength(60)
    expect(searchProducts(PRODUCTS, "zzzz")).toHaveLength(0)
  })

  it("an empty query returns all 60, newest first; a category narrows it", () => {
    const all = searchProducts(PRODUCTS, "")
    expect(all).toHaveLength(60)
    expect(all[0].id).toBe("prod_59")
    expect(searchProducts(PRODUCTS, "", { categoryId: "pcat_a" })).toHaveLength(30)
    expect(searchProducts(PRODUCTS, "tea", { categoryId: "pcat_a" })).toHaveLength(0)
  })
})

describe("GET /store/sedra/search", () => {
  const run = async (query: Record<string, string>, opts: { tenantProducts?: string[] } = {}) => {
    tenantProducts = opts.tenantProducts ?? PRODUCTS.map((p) => p.id)
    const seen: any = {}
    const graph = jest.fn(async (arg: any) => {
      seen.filters = arg.filters
      return { data: PRODUCTS.filter((p) => arg.filters.id.includes(p.id)) }
    })
    const headers: Record<string, string> = {}
    let body: any
    const res: any = { setHeader: (k: string, v: string) => (headers[k] = v), json: (b: any) => (body = b), status: () => res }
    await GET({ scope: { resolve: () => ({ graph }) }, query, headers: {} } as any, res)
    return { body, headers, seen, graph }
  }

  it("returns only ids of the business's own published products, in Arabic or English", async () => {
    const own = PRODUCTS.slice(0, 30).map((p) => p.id)
    const ar = await run({ q: "شاي" }, { tenantProducts: own })
    const en = await run({ q: "tea" }, { tenantProducts: own })
    expect(ar.body.product_ids).toEqual(en.body.product_ids)
    expect(ar.body.product_ids.every((id: string) => own.includes(id))).toBe(true)
    expect(ar.seen.filters).toEqual({ id: own, status: "published" })
    expect(ar.body.truncated).toBe(false)
    expect(ar.headers["Vary"]).toBe("x-publishable-api-key")
    expect(ar.headers["Sedra-Edge-Cache-Control"]).toBeUndefined()
  })

  it("a business with no products gets an empty answer, not another business's", async () => {
    const r = await run({ q: "tea" }, { tenantProducts: [] })
    expect(r.body).toEqual({ product_ids: [], count: 0, limit: 100, offset: 0, has_more: false, truncated: false })
    expect(r.graph).not.toHaveBeenCalled()
  })

  it("pages the ids: limit and offset are bounded, count is the total, has_more says whether another page exists", async () => {
    const first = await run({ q: "", limit: "25" })
    expect(first.body.product_ids).toHaveLength(25)
    expect(first.body).toMatchObject({ count: 60, limit: 25, offset: 0, has_more: true })
    const last = await run({ q: "", limit: "25", offset: "50" })
    expect(last.body.product_ids).toHaveLength(10)
    expect(last.body).toMatchObject({ offset: 50, has_more: false })
    const pages = [...first.body.product_ids, ...(await run({ q: "", limit: "25", offset: "25" })).body.product_ids, ...last.body.product_ids]
    expect(new Set(pages).size).toBe(60)
    expect((await run({ q: "", limit: "100000" })).body.limit).toBe(200)
    expect((await run({ q: "", limit: "-4", offset: "-9" })).body).toMatchObject({ limit: 1, offset: 0 })
    expect((await run({ q: "", limit: "abc" })).body.limit).toBe(100)
  })

  it("is rate limited per business and address: 429 rate_limited with Retry-After after 120 requests a minute", async () => {
    const send = async (ip: string) => {
      tenantProducts = []
      const headers: Record<string, string> = {}
      let body: any, status = 200
      const res: any = { setHeader: (k: string, v: string) => (headers[k] = v), json: (b: any) => (body = b), status: (s: number) => { status = s; return res } }
      await GET({ scope: { resolve: () => ({ graph: jest.fn() }) }, query: {}, ip: "10.0.0.1", headers: { "x-forwarded-for": ip } } as any, res)
      return { status, headers, body }
    }
    for (let i = 0; i < 120; i++) expect((await send("203.0.113.9")).status).toBe(200)
    const refused = await send("203.0.113.9")
    expect(refused.status).toBe(429)
    expect(refused.body.error.code).toBe("rate_limited")
    expect(Number(refused.headers["Retry-After"])).toBeGreaterThanOrEqual(1)
    expect((await send("203.0.113.10")).status).toBe(200)
  })
})

describe("store search route rate limit", () => {
  it("keys on the signed client address (clientIp), never the proxy's req.ip", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../../../api/store/foulad/search/route.ts"), "utf8")
    expect(src).toMatch(/rateLimit\(`store-search:\$\{tenant\.id\}:\$\{clientIp\(req as any\)\}`/)
    expect(src).not.toMatch(/req\.ip\b/)
  })
})
