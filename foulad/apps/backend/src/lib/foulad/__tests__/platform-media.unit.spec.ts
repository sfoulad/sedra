import { getPlatformMedia, platformAssetView, searchPlatformMedia, validateLicence, withdrawPlatformMedia } from "../platform-media"
import "../capabilities/media"
import { listCapabilities } from "../registry"

const rec = { licence_id: "CC0-1.0", licence_url: "https://creativecommons.org/publicdomain/zero/1.0/", author: "A. Author", source_url: "https://commons.wikimedia.org/wiki/File:X.jpg", verified_at: "2026-12-09" }
const row = (o: any = {}) => ({ id: "pmd_1", url: "https://cdn/x-o.jpg", content_type: "image/jpeg", width: 10, height: 10, bytes: 5, variants: [{ url: "https://cdn/x-w480.webp", width: 480 }], title: { en: "Sea" }, alt: { en: "Sea" }, tags: ["sea"], collection: "hero", licence_id: "CC0-1.0", licence_url: rec.licence_url, author: "A", source_url: rec.source_url, attribution_required: false, verified_at: "x", status: "active", ...o })
const container = (rows: any[]) => ({ resolve: () => ({
  listPlatformMedias: async (f: any) => rows.filter((r) => Object.entries(f).every(([k, v]) => r[k] === v)),
  updatePlatformMedias: async (u: any) => Object.assign(rows.find((r) => r.id === u.id)!, u),
}) })

describe("platform licensed media library", () => {
  it("accepts a CC0 record and refuses unknown or incomplete licences", () => {
    expect(() => validateLicence(rec)).not.toThrow()
    expect(() => validateLicence({ ...rec, licence_id: "ALL-RIGHTS-RESERVED" })).toThrow(/not accepted/)
    expect(() => validateLicence({ ...rec, licence_url: "http://x" })).toThrow(/https/)
    expect(() => validateLicence({ ...rec, author: " " })).toThrow(/author/)
    expect(() => validateLicence({ ...rec, verified_at: "nope" })).toThrow(/date/)
  })
  it("requires attribution text for attribution licences", () => {
    expect(() => validateLicence({ ...rec, licence_id: "CC-BY-4.0" })).toThrow(/attribution/)
    expect(() => validateLicence({ ...rec, licence_id: "CC-BY-4.0", attribution_text: "Photo: A" })).not.toThrow()
  })
  it("offers only active assets and exposes the licence", async () => {
    const rows = [row(), row({ id: "pmd_2", status: "withdrawn" })]
    const r = await searchPlatformMedia(container(rows), { limit: 10, offset: 0, q: "sea" })
    expect(r.assets.map((a: any) => a.id)).toEqual(["pmd_1"])
    expect(r.assets[0].licence).toMatchObject({ id: "CC0-1.0", author: "A" })
    expect(r.assets[0].srcset).toContain("480w")
  })
  it("withdrawn assets disappear from get and search", async () => {
    const rows = [row()]
    await withdrawPlatformMedia(container(rows), "pmd_1", "licence in doubt")
    await expect(getPlatformMedia(container(rows), "pmd_1")).rejects.toThrow(/not found/i)
    expect((await searchPlatformMedia(container(rows), { limit: 10, offset: 0 })).count).toBe(0)
    expect(platformAssetView(rows[0]).status).toBe("withdrawn")
  })
  it("curation is platform-only; reading is open to every business", () => {
    const caps = new Map(listCapabilities().map((c: any) => [c.name, c]))
    expect(caps.get("media.library.add")).toMatchObject({ platformOnly: true, action: "write" })
    expect(caps.get("media.library.withdraw")).toMatchObject({ platformOnly: true })
    expect(caps.get("media.library.search")).toMatchObject({ action: "read", tenantScoped: true })
    expect((caps.get("media.library.search") as any).platformOnly).toBeFalsy()
  })
})
