jest.mock("../profile", () => ({ storeObject: jest.fn(async (_c: any, key: string, body: Buffer) => { (global as any).__stored.set(key, body); return `https://media.test/${key}` }) }))
jest.mock("../business-modules", () => ({ entitlementsOf: jest.fn(async () => ({ limits: { media_storage_mb: null } })) }))
jest.mock("../website", () => ({ writeSiteJson: jest.fn() }))
jest.mock("../scope", () => ({ TenantScope: {} }))
import crypto from "crypto"
import sharp from "sharp"
import { TENANT_MODULE } from "../../../modules/tenant"
import { WEBSITE_MODULE } from "../../../modules/website"
import { assertImage, plainAlt, requireAlt, MAX_IMAGE_BYTES } from "../image-validation"
import { ingestImage } from "../media-library"

/**
 * Upload validation, one policy for every entry point (docs/media-artwork.md): content decides the type, SVG is refused,
 * polyglots and embedded markup are refused, limits are checked from the header, and what is stored is re-encoded
 * pixels without metadata. Regression tests: each one fails against the earlier ingest (no sniffing before sharp,
 * gif and tiff accepted, no declared-type check, EXIF kept by nothing but accident).
 */
const png = (w = 64, h = 32) => sharp({ create: { width: w, height: h, channels: 3, background: "#c33" } }).png().toBuffer()
const jpeg = (w = 64, h = 32) => sharp({ create: { width: w, height: h, channels: 3, background: "#3c3" } }).jpeg().toBuffer()
const webp = (w = 64, h = 32) => sharp({ create: { width: w, height: h, channels: 3, background: "#33c" } }).webp().toBuffer()
const reason = (fn: () => unknown) => { try { fn() } catch (e: any) { return e.details?.reason ?? e.message } return "accepted" }
const rejects = async (p: Promise<unknown>) => { try { await p } catch (e: any) { return e.details?.reason ?? e.message } return "accepted" }

function fakeContainer() {
  ;(global as any).__stored = new Map<string, Buffer>()
  const created: any[] = []
  const website = {
    listMediaAssets: jest.fn(async () => []),
    createMediaAssets: jest.fn(async (row: any) => { created.push(row); return { id: "med_1", created_at: new Date(0), ...row } }),
  }
  return { created, c: { resolve: (k: string) => (k === WEBSITE_MODULE ? website : k === TENANT_MODULE ? { retrieveTenant: async () => ({ id: "ten_1", handle: "Shop" }) } : undefined) } }
}

describe("image validation: type comes from the bytes", () => {
  it("accepts PNG, JPEG and WebP and reports their size from the header", async () => {
    expect(assertImage(await png(), "image/png")).toMatchObject({ kind: "png", width: 64, height: 32 })
    expect(assertImage(await jpeg(), "image/jpeg")).toMatchObject({ kind: "jpeg", width: 64, height: 32 })
    expect(assertImage(await webp(), "image/webp")).toMatchObject({ kind: "webp", width: 64, height: 32 })
    const avif = await sharp({ create: { width: 32, height: 16, channels: 3, background: "#999" } }).avif().toBuffer()
    expect(assertImage(avif, "image/avif")).toMatchObject({ kind: "avif", width: 32, height: 16 })
  })

  it("refuses a declared type that disagrees with the content, in every direction", async () => {
    expect(reason(() => assertImage(Buffer.from("x"), "image/png"))).toBe("unsupported_type")
    const p = await png(), j = await jpeg()
    expect(reason(() => assertImage(p, "image/jpeg"))).toBe("type_mismatch")
    expect(reason(() => assertImage(j, "image/png"))).toBe("type_mismatch")
    expect(reason(() => assertImage(p, "text/html"))).toBe("type_mismatch")
    expect(reason(() => assertImage(p, "image/svg+xml"))).toBe("type_mismatch")
    expect(assertImage(p, "application/octet-stream").kind).toBe("png")
    expect(assertImage(p, null).kind).toBe("png")
  })

  it("refuses GIF, TIFF, PDF and plain text even when they claim to be an allowed image", () => {
    const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0, 0, 0]), Buffer.from("/*<script>alert(1)</script>*/")])
    expect(reason(() => assertImage(gif, "image/png"))).toBe("unsupported_type")
    expect(reason(() => assertImage(Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]), "image/jpeg"))).toBe("unsupported_type")
    expect(reason(() => assertImage(Buffer.from("%PDF-1.7 ..."), "image/png"))).toBe("unsupported_type")
    expect(reason(() => assertImage(Buffer.from("<html><script>alert(1)</script></html>"), "image/png"))).toBe("unsupported_type")
  })
})

describe("image validation: SVG is refused outright", () => {
  const variants: Record<string, string> = {
    script: `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
    foreignObject: `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body onload="alert(1)"/></foreignObject></svg>`,
    onload: `<svg xmlns="http://www.w3.org/2000/svg" onload="fetch('//evil')"><rect width="1" height="1"/></svg>`,
    external_reference: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="https://evil.example/x.png"/></svg>`,
    use_remote: `<svg xmlns="http://www.w3.org/2000/svg"><use href="https://evil.example/s.svg#a"/></svg>`,
    data_uri: `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>`,
    billion_laughs: `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;"><!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">]><svg xmlns="http://www.w3.org/2000/svg"><text>&lol3;</text></svg>`,
    xxe: `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&x;</text></svg>`,
    comment_first: `<!-- hi --><svg xmlns="http://www.w3.org/2000/svg"/>`,
    whitespace_first: `\n\t  <svg xmlns="http://www.w3.org/2000/svg"/>`,
  }
  it.each(Object.entries(variants))("%s", (_n, text) => {
    for (const declared of ["image/svg+xml", "image/png", undefined]) expect(reason(() => assertImage(Buffer.from(text), declared))).toBe("svg_not_allowed")
  })
  it("also in UTF-16 and with a byte order mark", () => {
    expect(reason(() => assertImage(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(variants.script)]), "image/png"))).toBe("svg_not_allowed")
    expect(reason(() => assertImage(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(variants.script, "utf16le")]), "image/png"))).toBe("svg_not_allowed")
  })
  it("through ingestImage nothing is stored", async () => {
    const { c, created } = fakeContainer()
    expect(await rejects(ingestImage(c, null, "ten_1", Buffer.from(variants.onload), { declaredType: "image/png" }))).toBe("svg_not_allowed")
    expect(created).toHaveLength(0)
    expect((global as any).__stored.size).toBe(0)
  })
})

describe("image validation: polyglots and embedded markup", () => {
  it("refuses a PNG with HTML appended after IEND", async () => {
    const bad = Buffer.concat([await png(), Buffer.from("<html><body>hi</body></html>")])
    expect(reason(() => assertImage(bad, "image/png"))).toBe("active_content_detected")
    const quiet = Buffer.concat([await png(), Buffer.from("plain trailing bytes")])
    expect(reason(() => assertImage(quiet, "image/png"))).toBe("corrupt_image")
  })
  it("refuses a JPEG whose comment segment carries a script", async () => {
    const j = await jpeg()
    const text = Buffer.from("<script>alert(document.cookie)</script>")
    const com = Buffer.concat([Buffer.from([0xff, 0xfe, 0, text.length + 2]), text])
    expect(reason(() => assertImage(Buffer.concat([j.subarray(0, 2), com, j.subarray(2)]), "image/jpeg"))).toBe("active_content_detected")
  })
  it("refuses a WebP and a PNG text chunk that smuggle markup", async () => {
    const w = Buffer.concat([await webp(), Buffer.from("<svg onload=alert(1)>")])
    const p = Buffer.concat([await png(), Buffer.from("javascript:alert(1)")])
    expect(reason(() => assertImage(w, "image/webp"))).toBe("active_content_detected")
    expect(reason(() => assertImage(p, "image/png"))).toBe("active_content_detected")
  })
  it("a polyglot never reaches storage through ingestImage", async () => {
    const { c, created } = fakeContainer()
    const bad = Buffer.concat([await jpeg(), Buffer.from("<html><script>1</script></html>")])
    expect(await rejects(ingestImage(c, null, "ten_1", bad, { declaredType: "image/jpeg" }))).toBe("active_content_detected")
    expect(created).toHaveLength(0)
    expect((global as any).__stored.size).toBe(0)
  })
})

describe("image validation: size, emptiness, truncation, dimensions", () => {
  it("zero bytes", () => expect(reason(() => assertImage(Buffer.alloc(0), "image/png"))).toBe("empty_file"))
  it("more than 15 MB (also with a valid header)", async () => {
    const big = Buffer.concat([(await png()).subarray(0, 40), Buffer.alloc(MAX_IMAGE_BYTES)])
    expect(reason(() => assertImage(big, "image/png"))).toBe("too_large")
  })
  it("truncated PNG, JPEG and WebP", async () => {
    const p = await png(), j = await jpeg(400, 300), w = await webp(400, 300)
    expect(reason(() => assertImage(p.subarray(0, p.length - 20), "image/png"))).toBe("corrupt_image")
    expect(reason(() => assertImage(p.subarray(0, 20), "image/png"))).toBe("corrupt_image")
    expect(reason(() => assertImage(j.subarray(0, 12), "image/jpeg"))).toBe("corrupt_image")
    expect(reason(() => assertImage(w.subarray(0, w.length - 8), "image/webp"))).toBe("corrupt_image")
  })
  it("a truncated JPEG with an intact header is refused by the decoder as invalid input, not a server error", async () => {
    const { c, created } = fakeContainer()
    const j = await sharp({ create: { width: 800, height: 600, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 60 } } } as any).jpeg().toBuffer()
    expect(await rejects(ingestImage(c, null, "ten_1", j.subarray(0, Math.floor(j.length / 2)), { declaredType: "image/jpeg" }))).toBe("corrupt_image")
    expect(created).toHaveLength(0)
  })
  it("a header that claims a decompression bomb is refused before any decoder runs", async () => {
    const p = await png()
    const bomb = Buffer.from(p)
    bomb.writeUInt32BE(60_000, 16)
    bomb.writeUInt32BE(60_000, 20)
    expect(reason(() => assertImage(bomb, "image/png"))).toBe("dimensions_too_large")
    const zero = Buffer.from(p)
    zero.writeUInt32BE(0, 16)
    expect(reason(() => assertImage(zero, "image/png"))).toBe("corrupt_image")
  })
})

describe("ingestImage stores re-encoded pixels without metadata", () => {
  it("strips EXIF (GPS, owner) and never stores the input bytes", async () => {
    const withGps = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#456" } })
      .jpeg().withExif({ IFD0: { Copyright: "SECRET-OWNER" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "26/1 12/1 0/1", GPSLongitudeRef: "E", GPSLongitude: "50/1 33/1 0/1" } }).toBuffer()
    expect((await sharp(withGps).metadata()).exif).toBeDefined()
    expect(withGps.includes("SECRET-OWNER")).toBe(true)
    const { c, created } = fakeContainer()
    await ingestImage(c, null, "ten_1", withGps, { declaredType: "image/jpeg" })
    const stored = [...(global as any).__stored.values()] as Buffer[]
    expect(stored.length).toBe(4)
    for (const b of stored) {
      expect((await sharp(b).metadata()).exif).toBeUndefined()
      expect(b.includes("SECRET-OWNER")).toBe(false)
      expect(b.equals(withGps)).toBe(false)
    }
    expect(created[0].sha256).toBe(crypto.createHash("sha256").update(withGps).digest("hex"))
  })
  it("keys live under the business's own namespace", async () => {
    const { c } = fakeContainer()
    await ingestImage(c, null, "ten_1", await png(200, 100), {})
    for (const k of (global as any).__stored.keys()) expect(k).toMatch(/^media\/shop\/uploads\/[a-f0-9]{40}-(o\.(png|jpg)|w(480|960|1600)\.webp)$/)
  })
})

describe("alternative text", () => {
  it("needs English and Arabic, plain text, at most 200 characters", () => {
    expect(requireAlt({ en: "  Red   scarf ", ar: "وشاح أحمر" })).toEqual({ en: "Red scarf", ar: "وشاح أحمر" })
    expect(reason(() => requireAlt({ en: "Red scarf" }))).toBe("alt_required")
    expect(reason(() => requireAlt({ ar: "وشاح" }))).toBe("alt_required")
    expect(reason(() => requireAlt({ en: "  ", ar: "x" }))).toBe("alt_required")
    expect(reason(() => plainAlt("x".repeat(201), "en"))).toBe("alt_too_long")
    for (const html of ["<b>bold</b>", "a > b", "&lt;script&gt;", "&#60;", "{{trading_name}}", "${x}", "javascript:alert(1)", "data:text/html,x", "line\u0000break", "rtl\u202eoverride"]) expect(reason(() => plainAlt(html, "en"))).toBe("alt_not_plain_text")
  })
})
