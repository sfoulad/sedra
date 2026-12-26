const mockStore = jest.fn(async (_c: any, key: string, body: Buffer) => { (global as any).__stored.set(key, body); return `https://media.test/${key}` })
jest.mock("../profile", () => ({ storeObject: jest.fn() }))
const mockRead = jest.fn()
jest.mock("../media-store", () => ({ readStoredImage: (...a: any[]) => mockRead(...a), storeImage: (...a: any[]) => (mockStore as any)(...a) }))
jest.mock("../business-modules", () => ({ entitlementsOf: jest.fn(async () => ({ limits: { media_storage_mb: null } })) }))
jest.mock("../website", () => ({ writeSiteJson: jest.fn() }))
jest.mock("../scope", () => ({ TenantScope: {} }))
import sharp from "sharp"
import { TENANT_MODULE } from "../../../modules/tenant"
import { WEBSITE_MODULE } from "../../../modules/website"
import { assetView, deriveCrop, responsiveImage, VARIANT_WIDTHS } from "../media-library"
import { stagingView, cropToString, isCandidate, cleanTags, assertNoReservedTags } from "../media-staging"
import { resolveImageSlot } from "../media-assignment"

/** Crops are non-destructive copies on the existing sharp pipeline; responsive sizes come from one set of widths. */
const rows: any[] = []
function fake() {
  ;(global as any).__stored = new Map<string, Buffer>()
  rows.length = 0
  const web = {
    listMediaAssets: jest.fn(async (f: any) => rows.filter((r) => r.tenant_id === f.tenant_id && (!f.sha256 || r.sha256 === f.sha256))),
    createMediaAssets: jest.fn(async (row: any) => { const r = { id: `med_${rows.length + 1}`, created_at: new Date(0), ...row }; rows.push(r); return r }),
  }
  return { web, c: { resolve: (k: string) => (k === WEBSITE_MODULE ? web : k === TENANT_MODULE ? { retrieveTenant: async () => ({ id: "ten_1", handle: "Shop" }) } : undefined) } }
}
const parent = { id: "med_p", sha256: "a".repeat(64), url: "https://media.test/media/shop/uploads/aaaa-o.jpg", alt: { en: "A", ar: "ا" }, tenant_id: "ten_1" }

describe("crop is a copy, not an edit", () => {
  beforeEach(() => mockRead.mockReset())
  it("cuts the rectangle with sharp, stores the usual -o and 480/960/1600 files under a new hash, and leaves the original alone", async () => {
    const { c } = fake()
    mockRead.mockResolvedValue(await sharp({ create: { width: 1000, height: 500, channels: 3, background: "#369" } }).png().toBuffer())
    const copy = await deriveCrop(c, "ten_1", { type: "user", id: "u1" }, parent, { x: 0.25, y: 0, w: 0.5, h: 1 })
    expect([copy.width, copy.height]).toEqual([500, 500])
    expect(copy.sha256).not.toBe(parent.sha256)
    expect(copy.tags).toEqual(expect.arrayContaining(["sedra:derived=med_p", "sedra:crop=0.25,0,0.5,1", "sedra:selected"]))
    const keys = [...(global as any).__stored.keys()] as string[]
    expect(keys.filter((k) => /-o\.(jpg|png)$/.test(k))).toHaveLength(1)
    expect(keys.filter((k) => /-w(480|960|1600)\.webp$/.test(k))).toHaveLength(3)
    for (const k of keys) expect(k).toMatch(/^media\/shop\/uploads\/[a-f0-9]{40}-(o\.(png|jpg)|w(480|960|1600)\.webp)$/)
    expect(keys.some((k) => k.includes("aaaa"))).toBe(false)
    expect(copy.variants.map((v: any) => v.width)).toEqual([...VARIANT_WIDTHS])
    // The same crop again is the same row (no new files).
    const n = keys.length
    expect((await deriveCrop(c, "ten_1", null, parent, { x: 0.25, y: 0, w: 0.5, h: 1 })).id).toBe(copy.id)
    expect((global as any).__stored.size).toBe(n)
    expect(rows).toHaveLength(1)
  })
  it("refuses tiny crops and a stored original that is not a valid image", async () => {
    const { c } = fake()
    mockRead.mockResolvedValue(await sharp({ create: { width: 300, height: 300, channels: 3, background: "#999" } }).png().toBuffer())
    await expect(deriveCrop(c, "ten_1", null, parent, { x: 0, y: 0, w: 0.02, h: 0.02 })).rejects.toMatchObject({ details: { reason: "crop_too_small" } })
    mockRead.mockResolvedValue(Buffer.from("<svg onload=alert(1)/>"))
    await expect(deriveCrop(c, "ten_1", null, parent, { x: 0, y: 0, w: 0.5, h: 0.5 })).rejects.toMatchObject({ details: { reason: "svg_not_allowed" } })
    expect(rows).toHaveLength(0)
  })
})

describe("responsive sizes", () => {
  it("one width set feeds the srcset, which names the same -w<width>.webp files the storefront derives from -o", () => {
    const a = { url: "https://m/x-o.jpg", width: 1600, height: 800, variants: VARIANT_WIDTHS.map((w) => ({ width: w, format: "webp", bytes: 1, url: `https://m/x-w${w}.webp` })) }
    expect(responsiveImage(a)).toMatchObject({ widths: [480, 960, 1600], srcset: "https://m/x-w480.webp 480w, https://m/x-w960.webp 960w, https://m/x-w1600.webp 1600w", width: 1600 })
    expect(assetView({ ...a, id: "m", alt: null, tags: [], source: "upload" }).responsive.widths).toEqual([480, 960, 1600])
  })
})

describe("staging state", () => {
  it("is derived from the reserved tags and never shows them as user tags", () => {
    const cand = { id: "m1", source: "ai", uploaded_by: "api_client:c1", tags: ["summer", "sedra:assistant", "sedra:purpose=hero", `sedra:crop=${cropToString({ x: 0, y: 0, w: 1, h: 0.5 })}`] }
    expect(isCandidate(cand)).toBe(true)
    expect(stagingView(cand)).toEqual({ state: "candidate", source: "assistant_upload", purpose: "hero", crop_hint: { x: 0, y: 0, w: 1, h: 0.5 }, derived_from: null, created_by: "api_client:c1" })
    expect(assetView({ ...cand, url: "u", variants: [] }).tags).toEqual(["summer"])
    expect(isCandidate({ ...cand, tags: [...cand.tags, "sedra:selected"] })).toBe(false)
    expect(isCandidate({ source: "upload", tags: [] })).toBe(false)
    // An assistant-made image is a candidate whatever route it took in (upload link or import).
    expect(isCandidate({ source: "import", tags: ["sedra:assistant"] })).toBe(true)
    expect(cleanTags(["ok", "sedra:selected", " SEDRA:x"])).toEqual(["ok"])
    expect(() => assertNoReservedTags(["Sedra:selected"])).toThrow()
  })
})

describe("assignable places", () => {
  const draft = { home: { sections: [{ type: "hero", id: "h1", title: { en: "x" } }, { type: "gallery", id: "g1", images: [{ url: "https://m/a-o.jpg" }] }, { type: "text", id: "t1" }] }, seo: {}, branding: { logo_url: "https://m/l.png" }, pages: [{ slug: "about", sections: [{ type: "image_banner", id: "b1", image_url: "https://m/b-o.jpg" }] }] }
  it("accepts hero, banner, split, gallery, seo and logo_dark image fields and maps their alt field", () => {
    expect(resolveImageSlot(draft, "/home/sections/@h1/image_url")).toMatchObject({ key: "image_url", altKey: "image_alt", top: "home" })
    expect(resolveImageSlot(draft, "/home/sections/@h1/image_mobile_url")).toMatchObject({ altKey: null })
    expect(resolveImageSlot(draft, "/home/sections/@g1/images/0/url")).toMatchObject({ key: "url", altKey: "alt" })
    expect(resolveImageSlot(draft, "/pages/@about/sections/@b1/image_url")).toMatchObject({ altKey: "alt", top: "pages" })
    expect(resolveImageSlot(draft, "/seo/image_url")).toMatchObject({ altKey: null })
  })
  it("refuses logo, favicon, text fields, unknown places and prototype paths", () => {
    for (const p of ["/branding/logo_url", "/branding/favicon_url", "/home/sections/@t1/image_url", "/home/sections/@h1/title", "x", "/__proto__/image_url", "/home/sections/@h1/constructor", "/home/sections/@zzz/image_url"]) expect(() => resolveImageSlot(draft, p)).toThrow()
  })
})
