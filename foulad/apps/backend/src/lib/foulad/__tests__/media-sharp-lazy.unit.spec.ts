jest.mock("../profile", () => ({ storeObject: jest.fn(async (_c: any, key: string) => `https://media.test/${key}`) }))
jest.mock("../business-modules", () => ({ entitlementsOf: jest.fn(async () => ({ limits: { media_storage_mb: null } })) }))
jest.mock("../website", () => ({ writeSiteJson: jest.fn() }))
jest.mock("../scope", () => ({ TenantScope: {} }))
import { TENANT_MODULE } from "../../../modules/tenant"
import { WEBSITE_MODULE } from "../../../modules/website"

/** sharp is loaded on the first image, with its cache off; image processing itself is unchanged. */
describe("media library: lazy sharp", () => {
  it("does not load sharp at import, loads it once on first ingest with cache(false), and still writes the variants", async () => {
    await jest.isolateModulesAsync(async () => {
      const cache = jest.fn()
      const real = jest.requireActual("sharp")
      let loads = 0
      jest.doMock("sharp", () => {
        loads++
        const m: any = (...a: any[]) => real(...a)
        m.cache = cache
        return m
      })
      const { ingestImage, VARIANT_WIDTHS } = require("../media-library")
      expect(loads).toBe(0)

      const created: any[] = []
      const website = {
        listMediaAssets: jest.fn(async () => []),
        createMediaAssets: jest.fn(async (row: any) => { created.push(row); return { id: "med_1", created_at: new Date(0), ...row } }),
      }
      const c = { resolve: (k: string) => (k === WEBSITE_MODULE ? website : k === TENANT_MODULE ? { retrieveTenant: async () => ({ id: "ten_1", handle: "Shop" }) } : undefined) }
      const png = await real({ create: { width: 2000, height: 1000, channels: 3, background: { r: 200, g: 10, b: 10 } } }).png().toBuffer()

      const r1 = await ingestImage(c, null, "ten_1", png)
      const png2 = await real({ create: { width: 300, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer()
      await ingestImage(c, null, "ten_1", png2)

      expect(loads).toBe(1)
      expect(cache).toHaveBeenCalledTimes(1)
      expect(cache).toHaveBeenCalledWith(false)
      expect(r1.asset).toMatchObject({ content_type: "image/jpeg", width: 2000, height: 1000 })
      expect(created[0].variants.map((v: any) => v.width)).toEqual([...VARIANT_WIDTHS])
      expect(created[1]).toMatchObject({ content_type: "image/png", width: 300, height: 300 })
    })
  })
})
