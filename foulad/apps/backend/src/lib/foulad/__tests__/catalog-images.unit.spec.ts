import { readFileSync } from "fs"
import { join } from "path"
import { PRODUCT_SIZE_KEY, catalogVariantKeys, optimiseCatalogImages, savingsSummary, type CatalogImageDeps } from "../catalog-images"
import { defaultMediaAllowanceMb, entitlementCatalog, explainEntitlements } from "../entitlement-catalog"

const BASE = "https://media.sedra.one"
const photo = (h: string, n: string) => `${BASE}/media/${h}/products/${n}.jpg`

describe("catalog image keys", () => {
  it("maps a product photo to its three WebP sizes", () => {
    expect(catalogVariantKeys(photo("midad", "pen-1"), BASE)).toEqual({
      key: "media/midad/products/pen-1.jpg", handle: "midad",
      variants: [480, 960, 1600].map((w) => ({ width: w, key: `media/midad/products/pen-1-w${w}.webp` })),
    })
  })
  it("ignores other hosts, other folders and odd names", () => {
    expect(catalogVariantKeys("https://evil.example/media/midad/products/a.jpg", BASE)).toBeNull()
    expect(catalogVariantKeys(`${BASE}/media/midad/uploads/abc.jpg`, BASE)).toBeNull()
    expect(catalogVariantKeys(`${BASE}/media/midad/products/../x.jpg`, BASE)).toBeNull()
    expect(catalogVariantKeys(`${BASE}/media/midad/products/a.webp`, BASE)).toBeNull()
  })
})

describe("optimiseCatalogImages", () => {
  const fake = (existing: string[]) => {
    const puts: string[] = []
    const downloads: string[] = []
    const deps: CatalogImageDeps = {
      listImageUrls: async () => [photo("midad", "a"), photo("midad", "a"), photo("other", "b"), `${BASE}/media/midad/uploads/x-o.png`],
      exists: async (u) => existing.includes(u),
      // 10000-byte originals; each size is width/10 bytes (48, 96, 160).
      download: async (u) => { downloads.push(u); return Buffer.alloc(10_000) },
      resize: async (_b, w) => Buffer.alloc(w / 10),
      put: async (k) => { puts.push(k) },
    }
    return { deps, puts, downloads }
  }
  it("dry run (the default) writes nothing and reports what is missing with a savings report", async () => {
    const f = fake([`${BASE}/media/midad/products/a-w480.webp`])
    const r = await optimiseCatalogImages(f.deps, { base: BASE })
    expect(f.puts).toEqual([])
    expect(r).toMatchObject({ mode: "dry_run", images: 2, missing_sizes: 5, created: 0, skipped_not_catalog: 1, measured_images: 2, original_bytes: 20_000 })
    // a: 960 + 1600 missing; b: all three missing.
    expect(r.size_bytes).toEqual({ 480: 48, 960: 192, 1600: 320 })
    expect(r.added_storage_bytes).toBe(560)
    expect(r.saved_per_view_bytes[960]).toBe(2 * (10_000 - 96))
    expect(savingsSummary(r)).toContain("added R2 storage")
  })
  it("a count-only dry run downloads nothing", async () => {
    const f = fake([])
    const r = await optimiseCatalogImages(f.deps, { base: BASE, measure: false })
    expect(f.downloads).toEqual([])
    expect(f.puts).toEqual([])
    expect(r).toMatchObject({ missing_sizes: 6, measured_images: 0, original_bytes: 0 })
  })
  it("a rerun after apply finds nothing missing (idempotent, resumable)", async () => {
    const written: string[] = []
    const f = fake([])
    f.deps.exists = async (u) => written.includes(u)
    f.deps.put = async (k) => { written.push(`${BASE}/${k}`) }
    expect((await optimiseCatalogImages(f.deps, { base: BASE, apply: true })).created).toBe(6)
    const again = await optimiseCatalogImages(f.deps, { base: BASE })
    expect(again).toMatchObject({ complete: 2, missing_sizes: 0, measured_images: 0 })
  })
  it("limits the run to the named businesses and counts the rest", async () => {
    const f = fake([])
    const r = await optimiseCatalogImages(f.deps, { base: BASE, tenantHandles: ["other"] })
    expect(r).toMatchObject({ images: 1, skipped_other_tenant: 1 })
    expect(f.downloads).toEqual([photo("other", "b")])
  })
  it("apply writes only the missing sizes, never the original", async () => {
    const f = fake([`${BASE}/media/midad/products/a-w480.webp`])
    const r = await optimiseCatalogImages(f.deps, { base: BASE, apply: true, tenantHandles: ["midad"] })
    expect(f.puts).toEqual(["media/midad/products/a-w960.webp", "media/midad/products/a-w1600.webp"])
    expect(r).toMatchObject({ mode: "apply", images: 1, created: 2, errors: [] })
  })
  it("records failures per image and carries on", async () => {
    const f = fake([])
    f.deps.download = async (u) => { if (u.includes("/other/")) throw new Error("original HTTP 404"); return Buffer.from("x") }
    const r = await optimiseCatalogImages(f.deps, { base: BASE, apply: true })
    expect(r.created).toBe(3)
    expect(r.errors).toEqual(["media/other/products/b.jpg: original HTTP 404"])
  })
})

describe("write boundary", () => {
  it("only size keys are writable, never an original", () => {
    expect(PRODUCT_SIZE_KEY.test("media/midad/products/pen-1-w960.webp")).toBe(true)
    for (const k of ["media/midad/products/pen-1.jpg", "media/midad/products/pen-1.png", "media/midad/products/pen-1-w961.webp", "media/midad/products/pen-1.webp", "media/midad/uploads/abc-w960.webp"])
      expect(PRODUCT_SIZE_KEY.test(k)).toBe(false)
    for (const v of catalogVariantKeys(photo("midad", "pen-1"), BASE)!.variants) expect(PRODUCT_SIZE_KEY.test(v.key)).toBe(true)
  })
  it("matches the media Worker's ingest pattern", () => {
    const worker = readFileSync(join(__dirname, "../../../../../media/src/index.ts"), "utf8")
    expect(worker).toContain(`const PRODUCT_VARIANT = ${PRODUCT_SIZE_KEY.toString()}`)
  })
})

describe("media allowance in the entitlement catalog", () => {
  it("is listed with its 500 MB default", () => {
    expect(entitlementCatalog().find((d) => d.key === "limits.media_storage_mb")).toMatchObject({ kind: "limit", default_value: 500, unit: "MB", enforcement: "enforced" })
    expect(defaultMediaAllowanceMb()).toBe(500)
  })
  it("explains the default when no plan sets it, and the plan value when one does", () => {
    const ent: any = { modules: {}, features: {}, limits: {}, overrides: [] }
    expect(explainEntitlements(ent, null).find((e) => e.key === "limits.media_storage_mb")?.value).toBe(500)
    expect(explainEntitlements(ent, null).find((e) => e.key === "limits.staff")?.value).toBe(0)
    const withPlan: any = { ...ent, limits: { media_storage_mb: 2000 } }
    expect(explainEntitlements(withPlan, { entitlements: { limits: { media_storage_mb: 2000 } } }).find((e) => e.key === "limits.media_storage_mb")).toMatchObject({ value: 2000, source: "plan" })
  })
})
