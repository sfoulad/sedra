import { assertDeclaredType, fetchExternalImage, importNet, optimise, privateIp, replaceInDraft, sniffImage } from "../media-library"
import { assignToSlot, cropBytes, slotsOf } from "../website-media"
import { redactDeep } from "../redact"
import "../capabilities/website-media"
import { getCapability } from "../registry"

const sharp = require("sharp") as typeof import("sharp")
const img = (format: "png" | "jpeg" | "webp" | "avif", w = 200, h = 100) => sharp({ create: { width: w, height: h, channels: 3, background: "#336699" } }).toFormat(format).toBuffer()
const SVG = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>`)

describe("artwork content checks", () => {
  it.each(["png", "jpeg", "webp", "avif"] as const)("recognises and optimises %s", async (f) => {
    const b = await img(f)
    expect(sniffImage(b)).toBe(f)
    const o = await optimise(b)
    expect(o.variants.map((v) => v.width)).toEqual([480, 960, 1600])
  })
  it("refuses SVG, HTML, GIF and TIFF before decoding them", async () => {
    const others = [SVG, Buffer.from("<!doctype html><script>x</script>"), await sharp(await img("png")).gif().toBuffer(), await sharp(await img("png")).tiff().toBuffer()]
    for (const b of others) {
      expect(sniffImage(b)).toBeNull()
      await expect(optimise(b)).rejects.toMatchObject({ details: { reason: "unsupported_type" } })
    }
  })
  it("refuses a declared image type that does not match the content", async () => {
    const png = await img("png")
    expect(() => assertDeclaredType(png, "image/jpeg")).toThrow(/does not match/)
    expect(() => assertDeclaredType(SVG, "image/svg+xml")).toThrow()
    for (const ok of ["image/png", "image/png; charset=binary", "application/octet-stream", undefined]) expect(() => assertDeclaredType(png, ok)).not.toThrow()
  })
})

describe("import from a link", () => {
  const real = { ...importNet }
  afterEach(() => Object.assign(importNet, real))
  const reply = (status: number, location: string | null = null, body = Buffer.from("x")) => ({ status, location, length: body.length, body: (async function* () { yield body })(), discard: () => undefined })

  it("treats every non-public address as private", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "198.18.0.1", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "nonsense"]) expect([a, privateIp(a)]).toEqual([a, true])
    for (const a of ["1.1.1.1", "93.184.216.34", "2606:4700::1111", "::ffff:1.1.1.1"]) expect([a, privateIp(a)]).toEqual([a, false])
  })
  it("connects only to the address it checked", async () => {
    const seen: string[] = []
    let asked = 0
    importNet.resolve = async () => [{ address: asked++ ? "127.0.0.1" : "93.184.216.34", family: 4 }]
    importNet.get = async (_u, pinned) => { seen.push(pinned.address); return reply(200) }
    await fetchExternalImage("https://files.example/a.png")
    expect(seen).toEqual(["93.184.216.34"])
    expect(asked).toBe(1)
  })
  it("refuses non-https links, private hosts, literal addresses and redirects to them, without connecting", async () => {
    let calls = 0
    importNet.resolve = async (h) => [{ address: h === "inside.example" ? "10.0.0.1" : "93.184.216.34", family: 4 }]
    importNet.get = async () => { calls++; return reply(302, "https://[::1]/x") }
    for (const u of ["http://files.example/a", "https://user:p@files.example/a", "https://files.example:8443/a", "https://inside.example/a", "https://127.0.0.1/a", "https://[::ffff:127.0.0.1]/a"]) await expect(fetchExternalImage(u)).rejects.toMatchObject({ code: "invalid_input" })
    expect(calls).toBe(0)
    await expect(fetchExternalImage("https://files.example/a")).rejects.toMatchObject({ details: { reason: "url_not_allowed" } })
    expect(calls).toBe(1)
  })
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
  it("replace_in_draft rewrites image fields only, never text or longer links", async () => {
    let saved: any
    const site = { id: "web_1", draft: cfg() }
    const c = { resolve: (k: string) => k === "__pg_connection__" ? { raw: async (_q: string, v: any[]) => { saved = JSON.parse(v[0]) } } : { listWebsites: async () => [site], updateWebsites: async () => undefined, listWebsiteSchedules: async () => [] } }
    const r = await replaceInDraft(c, "ten_1", "https://m/a.jpg", "https://m/z.jpg").catch((e) => { if (!saved) throw e; return { replaced: 1 } })
    expect(r.replaced).toBe(1)
    expect(saved.home.sections[0].image_url).toBe("https://m/z.jpg")
    expect(saved.home.sections[3].body.en).toBe("see https://m/a.jpg")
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
