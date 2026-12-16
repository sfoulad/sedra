import { readFileSync } from "fs"
import { join } from "path"
import { REPAIR_FULL_HOUR_UTC, REPAIR_MAX_IMAGES, catalogImagesAutoEnabled, liveCatalogImageDeps, optimiseCatalogImages, optimiseProductImages, repairCatalogImages, type CatalogImageDeps } from "../catalog-images"
import subscriber, { config as subscriberConfig } from "../../../subscribers/catalog-image-sizes"
import { config as jobConfig } from "../../../jobs/catalog-image-repair"

const BASE = "https://media.sedra.one"
const ENV = { MEDIA_INGEST_URL: "https://media.sedra.one/_ingest", MEDIA_INGEST_TOKEN: "x".repeat(40) }
const photo = (h: string, n: string) => `${BASE}/media/${h}/products/${n}.png`
const logger = () => ({ info: jest.fn(), warn: jest.fn() })

function fake(urls: string[], existing: string[] = []) {
  const puts: string[] = []
  const deps: CatalogImageDeps = {
    listImageUrls: async () => urls,
    exists: async (u) => existing.includes(u) || puts.includes(u.slice(BASE.length + 1)),
    download: async () => Buffer.alloc(100),
    resize: async (_b, w) => Buffer.alloc(w / 10),
    put: async (k) => { puts.push(k) },
  }
  return { deps, puts }
}

describe("automatic switch", () => {
  it("needs the media ingest and honours CATALOG_IMAGES_AUTO=0", () => {
    expect(catalogImagesAutoEnabled(ENV)).toBe(true)
    expect(catalogImagesAutoEnabled({})).toBe(false)
    expect(catalogImagesAutoEnabled({ MEDIA_INGEST_URL: ENV.MEDIA_INGEST_URL, MEDIA_INGEST_TOKEN: "short" })).toBe(false)
    expect(catalogImagesAutoEnabled({ ...ENV, CATALOG_IMAGES_AUTO: "0" })).toBe(false)
  })
})

describe("product subscriber path", () => {
  it("is registered for product.created and product.updated", () => {
    expect(subscriberConfig.event).toEqual(["product.created", "product.updated"])
  })
  it("makes every missing size of the product's photos and writes only size keys", async () => {
    const f = fake([photo("qa-shop", "a"), photo("qa-shop", "a"), `${BASE}/media/qa-shop/uploads/abc-o.png`])
    const log = logger()
    const r = await optimiseProductImages({}, ["prod_1"], { env: ENV, deps: f.deps, logger: log })
    expect(f.puts.sort()).toEqual([480, 960, 1600].map((w) => `media/qa-shop/products/a-w${w}.webp`).sort())
    expect(r).toMatchObject({ images: 1, created: 3, errors: [] })
    expect(log.info).toHaveBeenCalledTimes(1)
  })
  it("a rerun finds nothing to do and writes nothing (idempotent)", async () => {
    const f = fake([photo("qa-shop", "a")])
    await optimiseProductImages({}, ["prod_1"], { env: ENV, deps: f.deps, logger: logger() })
    const n = f.puts.length
    const r = await optimiseProductImages({}, ["prod_1"], { env: ENV, deps: f.deps, logger: logger() })
    expect(r).toMatchObject({ complete: 1, created: 0 })
    expect(f.puts.length).toBe(n)
  })
  it("does nothing without the ingest, with the kill switch, or without ids", async () => {
    const f = fake([photo("qa-shop", "a")])
    expect(await optimiseProductImages({}, ["p"], { env: {}, deps: f.deps, logger: logger() })).toBeNull()
    expect(await optimiseProductImages({}, ["p"], { env: { ...ENV, CATALOG_IMAGES_AUTO: "0" }, deps: f.deps, logger: logger() })).toBeNull()
    expect(await optimiseProductImages({}, [], { env: ENV, deps: f.deps, logger: logger() })).toBeNull()
    expect(f.puts).toEqual([])
  })
  it("never throws: a failing source is logged and left to the sweep", async () => {
    const f = fake([])
    f.deps.listImageUrls = async () => { throw new Error("db down") }
    const log = logger()
    await expect(optimiseProductImages({}, ["p"], { env: ENV, deps: f.deps, logger: log })).resolves.toBeNull()
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("repair sweep will retry"))
  })
  it("a failed upload is reported without failing the event, and the next run completes it", async () => {
    const f = fake([photo("qa-shop", "a")])
    let fail = true
    const put = f.deps.put
    f.deps.put = async (k) => { if (fail && k.endsWith("-w960.webp")) throw new Error("upload HTTP 503"); await put(k, Buffer.alloc(0)) }
    const log = logger()
    const r = await optimiseProductImages({}, ["p"], { env: ENV, deps: f.deps, logger: log })
    expect(r!.errors).toHaveLength(1)
    expect(log.warn).toHaveBeenCalled()
    fail = false
    const again = await optimiseCatalogImages(f.deps, { base: BASE, apply: true })
    expect(again.errors).toEqual([])
  })
  it("the event handler resolves the logger from the container and ignores malformed events", async () => {
    const container = { resolve: () => logger() }
    await expect(subscriber({ event: { name: "product.created", data: {} as any }, container } as any)).resolves.toBeUndefined()
  })
})

describe("repair sweep", () => {
  it("runs hourly and is a no-op without the ingest", async () => {
    expect(jobConfig.schedule).toBe("23 * * * *")
    expect(await repairCatalogImages({}, { env: {}, deps: fake([]).deps, logger: logger() })).toMatchObject({ skipped: expect.any(String) })
  })
  it("fills every missing size and reports the mode", async () => {
    const f = fake([photo("qa-shop", "a"), photo("qa-shop", "b")], [`${BASE}/media/qa-shop/products/b-w480.webp`, `${BASE}/media/qa-shop/products/b-w960.webp`, `${BASE}/media/qa-shop/products/b-w1600.webp`])
    const r: any = await repairCatalogImages({}, { env: ENV, deps: f.deps, logger: logger(), now: new Date("2026-12-02T10:00:00Z") })
    expect(r).toMatchObject({ mode: "recent", images: 2, complete: 1, created: 3, error_count: 0, capped: false })
    expect(f.puts).toHaveLength(3)
  })
  it("the daily run at the full hour covers the whole catalog", async () => {
    const seen: any[] = []
    const container: any = { resolve: () => ({ raw: async (sql: string) => { seen.push(sql); return { rows: [] } } }) }
    const now = (h: number) => new Date(Date.UTC(2026, 11, 2, h, 23))
    await repairCatalogImages(container, { env: ENV, logger: logger(), now: now(REPAIR_FULL_HOUR_UTC) })
    await repairCatalogImages(container, { env: ENV, logger: logger(), now: now(10) })
    expect(seen[0]).not.toContain("updated_at >=")
    expect(seen[1]).toContain("updated_at >=")
  })
  it("caps one run so a large catalog cannot run away, and says so", async () => {
    const urls = Array.from({ length: REPAIR_MAX_IMAGES + 25 }, (_, i) => photo("qa-shop", `p${i}`))
    const f = fake(urls, urls.flatMap((u) => [480, 960, 1600].map((w) => u.replace(".png", `-w${w}.webp`))))
    const r: any = await repairCatalogImages({}, { env: ENV, deps: f.deps, logger: logger() })
    expect(r).toMatchObject({ images: REPAIR_MAX_IMAGES, capped: true })
  })
})

describe("concurrency", () => {
  it("checks several images at once and gives the same totals as one at a time", async () => {
    const urls = Array.from({ length: 20 }, (_, i) => photo("qa-shop", `p${i}`))
    const a = await optimiseCatalogImages(fake(urls).deps, { base: BASE, apply: true, concurrency: 1 })
    const b = await optimiseCatalogImages(fake(urls).deps, { base: BASE, apply: true, concurrency: 6 })
    expect({ ...b, errors: [] }).toEqual({ ...a, errors: [] })
    expect(b.created).toBe(60)
  })
})

describe("scoped listing (live deps)", () => {
  const run = async (scope: any) => {
    const calls: Array<{ sql: string; bindings: any[] }> = []
    const c: any = { resolve: () => ({ raw: async (sql: string, bindings: any[]) => { calls.push({ sql, bindings }); return { rows: [{ url: photo("qa-shop", "a") }] } } }) }
    // sharp is only imported by the factory; it is a dependency of the backend.
    const deps = await liveCatalogImageDeps(c, ENV, scope)
    return { urls: await deps.listImageUrls(), calls }
  }
  it("filters by product ids (bound, never interpolated)", async () => {
    const { calls } = await run({ productIds: ["prod_1", "prod_2"] })
    expect(calls[0].sql).toContain("p.id in (?,?)")
    expect(calls[0].sql).not.toContain("prod_1")
    expect(calls[0].bindings).toEqual(["prod_1", "prod_2", "prod_1", "prod_2", `${BASE}/media/%/products/%`])
  })
  it("filters by change time, grouping the OR so it cannot widen the id filter", async () => {
    const since = new Date("2026-12-01T00:00:00Z")
    const { calls } = await run({ productIds: ["prod_1"], changedSince: since })
    expect(calls[0].sql).toContain("and (i.updated_at >= ? or p.updated_at >= ?)")
    expect(calls[0].sql).toContain("and (p.updated_at >= ?)")
    expect(calls[0].bindings).toEqual(["prod_1", since.toISOString(), since.toISOString(), "prod_1", since.toISOString(), `${BASE}/media/%/products/%`])
  })
  it("an empty id list lists nothing and never queries", async () => {
    const { urls, calls } = await run({ productIds: [] })
    expect(urls).toEqual([])
    expect(calls).toHaveLength(0)
  })
  it("no scope keeps the operator script's query", async () => {
    const { calls } = await run({})
    expect(calls[0].bindings).toEqual([`${BASE}/media/%/products/%`])
  })
})

describe("deployment wiring", () => {
  it("the subscriber and the job reuse catalog-images.ts, not a copy", () => {
    for (const f of ["subscribers/catalog-image-sizes.ts", "jobs/catalog-image-repair.ts"]) expect(readFileSync(join(__dirname, "../../..", f), "utf8")).toContain("lib/foulad/catalog-images")
  })
})
