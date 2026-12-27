jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
const mockRun = jest.fn()
jest.mock("@medusajs/medusa/core-flows", () => ({ updateUsersWorkflow: () => ({ run: (...a: any[]) => mockRun(...a) }) }))
jest.mock("../admin-audit", () => ({ audit: jest.fn() }))
jest.mock("../qa-visibility", () => ({ seesTestBusinesses: jest.fn(), testTenantIds: jest.fn() }))

import sharp from "sharp"
import { setAvatar } from "../profile"

/** A profile photo is validated and re-encoded like every other uploaded image, so no metadata is stored in a public file. */
const stored: Array<{ filename: string; mimeType: string; bytes: Buffer }> = []
const container = () => ({
  resolve: (k: any) => String(k).toLowerCase().includes("file")
    ? { createFiles: async ([f]: any[]) => { stored.push({ filename: f.filename, mimeType: f.mimeType, bytes: Buffer.from(f.content, "base64") }); return [{ url: `http://localhost:9000/static/${f.filename}` }] } }
    : { retrieveUser: async () => ({ avatar_url: null }) },
})
const actor: any = { type: "user", id: "user_01ABC" }
const b64 = (b: Buffer) => b.toString("base64")
const reasonOf = async (p: Promise<unknown>) => { try { await p } catch (e: any) { return e.details?.reason ?? e.message } return "accepted" }
beforeEach(() => { stored.length = 0; mockRun.mockReset() })

describe("setAvatar", () => {
  it("stores no EXIF or GPS metadata", async () => {
    const jpeg = await sharp({ create: { width: 300, height: 300, channels: 3, background: "#963" } }).jpeg().withExif({ IFD0: { Copyright: "METADATA-MARKER" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "26/1 12/1 0/1" } }).toBuffer()
    expect(jpeg.includes(Buffer.from("METADATA-MARKER"))).toBe(true)
    const r: any = await setAvatar(container(), actor, b64(jpeg), "image/jpeg")
    expect(r.avatar_url).toBeTruthy()
    expect(stored).toHaveLength(1)
    expect(stored[0].bytes.includes(Buffer.from("METADATA-MARKER"))).toBe(false)
    expect(stored[0].bytes.includes(Buffer.from("Exif"))).toBe(false)
    const meta = await sharp(stored[0].bytes).metadata()
    expect(meta.exif).toBeUndefined()
    expect(["jpeg", "png", "webp"]).toContain(meta.format)
    expect(stored[0].mimeType).toBe(`image/${meta.format}`)
  })

  it("limits the stored size of the picture", async () => {
    const big = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#369" } }).jpeg().toBuffer()
    await setAvatar(container(), actor, b64(big), "image/jpeg")
    const meta = await sharp(stored[0].bytes).metadata()
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(1024)
  })

  it.each([
    ["markup appended to a PNG", async () => Buffer.concat([await sharp({ create: { width: 20, height: 20, channels: 3, background: "#369" } }).png().toBuffer(), Buffer.from("<html><script>x()</script></html>")]), "unsupported_type"],
    ["a truncated image", async () => (await sharp({ create: { width: 200, height: 200, channels: 3, background: "#369" } }).jpeg().toBuffer()).subarray(0, 300), "corrupt_image"],
    ["an SVG document", async () => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"/>`), "unsupported_type"],
  ])("refuses %s", async (_n, make, want) => {
    expect(await reasonOf(setAvatar(container(), actor, b64(await make())))).toBe(want)
    expect(stored).toHaveLength(0)
  })

  // The reasons the acceptance suite (tools/e2e/core-acceptance.mjs, avatar check) has always required.
  it("keeps the established reasons and results for the acceptance inputs", async () => {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    const ok: any = await setAvatar(container(), actor, PNG, "image/png")
    expect(ok.avatar_url).toBeTruthy()
    expect(ok.content_type).toBe("image/png")
    expect(await reasonOf(setAvatar(container(), actor, Buffer.from("<svg onload=alert(1)></svg>").toString("base64")))).toBe("unsupported_type")
    expect(await reasonOf(setAvatar(container(), actor, Buffer.from("not an image at all, just text").toString("base64")))).toBe("unsupported_type")
    expect(await reasonOf(setAvatar(container(), actor, PNG, "image/jpeg"))).toBe("type_mismatch")
  })

  it("refuses a declared type that differs from the bytes", async () => {
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#369" } }).png().toBuffer()
    expect(await reasonOf(setAvatar(container(), actor, b64(png), "image/jpeg"))).toBe("type_mismatch")
    expect(stored).toHaveLength(0)
  })
})
