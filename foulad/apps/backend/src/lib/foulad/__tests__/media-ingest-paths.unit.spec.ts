const mockStore = jest.fn()
jest.mock("../profile", () => ({ storeObject: (...a: any[]) => mockStore(...a) }))
jest.mock("../business-modules", () => ({ entitlementsOf: jest.fn() }))
jest.mock("../website", () => ({ writeSiteJson: jest.fn(), draftRevision: jest.fn(), updateDraft: jest.fn() }))
jest.mock("../scope", () => ({ TenantScope: {} }))

import sharp from "sharp"
import { addPlatformImage } from "../platform-media"
import { assertImage } from "../image-validation"
import { optimise } from "../media-library"

/** Every path that stores image bytes applies the same validation as the business media library. */
const licence = { licence_id: "CC0-1.0", licence_url: "https://example.com/l", author: "a", source_url: "https://example.com/s", verified_at: "2026-01-01" }
const fakeContainer = () => {
  const rows: any[] = []
  const svc = { listPlatformMedias: async () => [], createPlatformMedias: async (r: any) => { rows.push(r); return { id: "pmd_1", ...r } } }
  return { rows, c: { resolve: () => svc } }
}
const reasonOf = async (p: Promise<unknown>) => { try { await p } catch (e: any) { return e.details?.reason ?? e.message } return "accepted" }

describe("platform library ingest", () => {
  beforeEach(() => { mockStore.mockReset(); mockStore.mockImplementation(async (_c: any, key: string) => `https://media.sedra.one/${key}`) })

  it.each([
    ["an SVG document", Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`), "svg_not_allowed"],
    ["a GIF", Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0, 0, 0])]), "unsupported_type"],
    ["an empty file", Buffer.alloc(0), undefined],
  ])("refuses %s and stores nothing", async (_n, body, want) => {
    const { c, rows } = fakeContainer()
    const r = await reasonOf(addPlatformImage(c, { type: "user", id: "u1" }, body, licence))
    expect(r).not.toBe("accepted")
    if (want) expect(r).toBe(want)
    expect(mockStore).not.toHaveBeenCalled()
    expect(rows).toHaveLength(0)
  })

  it("refuses an image with trailing markup", async () => {
    const { c } = fakeContainer()
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#369" } }).png().toBuffer()
    expect(await reasonOf(addPlatformImage(c, { type: "user", id: "u1" }, Buffer.concat([png, Buffer.from("<html><script>x()</script></html>")]), licence))).toBe("active_content_detected")
    expect(mockStore).not.toHaveBeenCalled()
  })

  it("accepts a valid image and stores sized files", async () => {
    const { c, rows } = fakeContainer()
    const png = await sharp({ create: { width: 800, height: 400, channels: 3, background: "#369" } }).png().toBuffer()
    const r: any = await addPlatformImage(c, { type: "user", id: "u1" }, png, licence)
    expect(r.deduplicated).toBe(false)
    expect(rows).toHaveLength(1)
    expect(mockStore).toHaveBeenCalledTimes(4)
  })
})

describe("small images used by the acceptance suites", () => {
  it.each([
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ])("a 1x1 PNG is valid and optimises", async (b64) => {
    const body = Buffer.from(b64, "base64")
    const checked = assertImage(body, "image/png")
    expect(checked.kind).toBe("png")
    const p = await optimise(body, checked.kind)
    expect(p.variants).toHaveLength(3)
  })
})
