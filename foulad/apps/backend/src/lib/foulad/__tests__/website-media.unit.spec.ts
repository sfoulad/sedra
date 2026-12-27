import { assignToSlot, cropBytes, slotsOf } from "../website-media"
import { redactDeep } from "../redact"
import "../capabilities/website-media"
import { getCapability } from "../registry"

const sharp = require("sharp") as typeof import("sharp")
const img = (format: "png" | "jpeg" | "webp" | "avif", w = 200, h = 100) => sharp({ create: { width: w, height: h, channels: 3, background: "#336699" } }).toFormat(format).toBuffer()

describe("chat file links", () => {
  it("keeps the temporary download link of a chat file out of the audit log", () => {
    expect(JSON.stringify(redactDeep({ file: { download_url: "https://files.example/secret", file_id: "file_1" } }))).not.toContain("secret")
  })
})

const cfg = () => ({
  branding: { logo_url: "https://m/logo.png" },
  seo: {},
  home: { sections: [
    { id: "h1", type: "hero", title: { en: "Hi", ar: "أهلا" }, image_url: "https://m/a.jpg" },
    { id: "b1", type: "image_banner", image_url: "https://m/b.jpg" },
    { id: "g1", type: "gallery", images: [{ url: "https://m/c.jpg" }] },
    { id: "t1", type: "text", body: { en: "see https://m/a.jpg" } },
  ] },
  pages: [{ slug: "about", title: { en: "About" }, sections: [{ id: "s1", type: "split", title: { en: "S" }, image_url: "https://m/d.jpg" }] }],
})
const ALT = { en: "Shop front", ar: "واجهة المتجر" }

describe("image slots", () => {
  it("lists hero, banner, gallery, split and sharing slots, and not the profile's logo", () => {
    expect(slotsOf(cfg()).map((s) => s.slot)).toEqual([
      "/home/sections/@h1/image_url", "/home/sections/@h1/image_mobile_url",
      "/home/sections/@b1/image_url", "/home/sections/@b1/image_mobile_url",
      "/home/sections/@g1/images/0/url", "/home/sections/@g1/images/1/url",
      "/pages/@about/sections/@s1/image_url", "/seo/image_url",
    ])
  })
  it("changes only the chosen slot and returns before and after", () => {
    const draft = cfg()
    const r = assignToSlot(draft, "/home/sections/@h1/image_url", "https://m/new.jpg", ALT)
    expect(draft).toEqual(cfg())
    expect(Object.keys(r.patch)).toEqual(["home"])
    const expected: any = cfg().home
    Object.assign(expected.sections[0], { image_url: "https://m/new.jpg", image_alt: ALT })
    expect(r.patch.home).toEqual(expected)
    expect(r.before).toEqual({ url: "https://m/a.jpg", alt: null })
    expect(assignToSlot(draft, "/home/sections/@g1/images/1/url", "https://m/new.jpg", ALT).patch.home.sections[2].images).toHaveLength(2)
  })
  it("requires English and Arabic alternative text where the slot has one", () => {
    for (const alt of [null, { en: "only" }, { ar: "فقط" }, { en: " ", ar: "نص" }]) expect(() => assignToSlot(cfg(), "/home/sections/@b1/image_url", "https://m/n.jpg", alt)).toThrow(/English and in Arabic/)
    expect(() => assignToSlot(cfg(), "/seo/image_url", "https://m/n.jpg", null)).not.toThrow()
  })
  it("refuses unknown slots and paths outside the image fields", () => {
    for (const slot of ["/branding/logo_url", "/home/sections/@t1/body", "/home/sections/@h1/title", "/home/sections/@g1/images/5/url", "__proto__"]) expect(() => assignToSlot(cfg(), slot, "https://m/n.jpg", ALT)).toThrow(/no such image slot/)
  })
})

describe("crop", () => {
  it("cuts the requested rectangle", async () => {
    const out = await cropBytes(await img("jpeg", 400, 200), { x: 0.25, y: 0, width: 0.5, height: 0.5 })
    expect(await sharp(out).metadata()).toMatchObject({ width: 200, height: 100 })
  })
  it("refuses a rectangle that leaves almost nothing", async () => {
    await expect(cropBytes(await img("png"), { x: 0.99, y: 0, width: 0.5, height: 1 })).rejects.toMatchObject({ details: { reason: "crop_too_small" } })
  })
})

describe("who may do what", () => {
  it("saving and cropping are operator writes; placing on the draft needs a manager and a chosen image", () => {
    for (const n of ["media.import_attachment", "media.crop"]) expect(getCapability(n)).toMatchObject({ action: "write", scope: "storefront:write", minRole: "operator", tenantScoped: true })
    const assign = getCapability("website.media.assign")!
    expect(assign).toMatchObject({ action: "write", minRole: "manager", tenantScoped: true })
    const base = { slot: "/seo/image_url", asset_id: "med_1", if_revision: "abc" }
    expect(assign.input.safeParse(base).success).toBe(false)
    expect(assign.input.safeParse({ ...base, merchant_selected: false }).success).toBe(false)
    expect(assign.input.safeParse({ ...base, merchant_selected: true }).success).toBe(true)
  })
  it("a chat file is a file object, never a bare link", () => {
    const input = getCapability("media.import_attachment")!.input
    expect(input.safeParse({ url: "https://example.com/a.png" }).success).toBe(false)
    expect(input.safeParse({ file: { download_url: "https://example.com/a.png", file_id: "file_1", mime_type: "image/png" } }).success).toBe(true)
  })
})
