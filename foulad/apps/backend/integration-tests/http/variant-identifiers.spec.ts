import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)

/**
 * BFA-P-07 / BFA-P-08 on real Postgres: barcode, EAN and UPC are unique per business (Medusa's own columns are unique
 * across ALL businesses, so they are kept in variant metadata), the same code may exist in two businesses, and the
 * barcode filter of catalog.products.search never crosses a business boundary.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("variant identifiers", () => {
      let a: any, b: any, owner: any
      const EAN = "4006381333931"
      const call = (tenant: string, capability: string, input: any, key: string) => invokeCapability(getContainer(), owner, { capability, tenant, input, idempotency_key: `it-vid-${key}` }, { channel: "app" }) as Promise<any>
      const create = (tenant: string, key: string, variant: any, extra: any = {}) => call(tenant, "catalog.products.create", { title: `P ${key}`, variants: [{ price: 2, ...variant }], ...extra }, key)

      beforeAll(async () => {
        const c = getContainer()
        a = await provisionTenant(c, { handle: "vida", name: "Vid A", settings: { test_business: true } })
        b = await provisionTenant(c, { handle: "vidb", name: "Vid B", settings: { test_business: true } })
        owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [a.tenant.id]: "owner" as const, [b.tenant.id]: "owner" as const } }
      })

      it("two businesses may hold the same EAN; a duplicate inside one business is a conflict", async () => {
        const ra = await create("vida", "a1", { ean: EAN, barcode: "SHELF-1", weight: 250, length: 10, hs_code: "0902.10", origin_country: "bh" })
        const rb = await create("vidb", "b1", { ean: EAN })
        expect(ra.ok).toBe(true)
        expect(rb.ok).toBe(true)
        const dup = await create("vida", "a2", { barcode: EAN }) // same code in another field still collides
        expect(dup.ok).toBe(false)
        expect(dup.error.code).toBe("conflict")
        expect(dup.error.details).toMatchObject({ reason: "barcode_in_use", field: "barcode" })
        const dupInRequest = await call("vida", "catalog.products.create", { title: "Twice", variants: [{ title: "x", price: 1, barcode: "TW" }, { title: "y", price: 1, barcode: "tw" }] }, "a3")
        expect(dupInRequest.error?.details?.reason).toBe("barcode_in_use")
      })

      it("variants.create and update enforce the same rule, and update merges and clears", async () => {
        expect((await create("vida", "a1", { ean: EAN })).ok).toBe(true)
        const p = await create("vida", "a4", { barcode: "UP-1" })
        const pid = p.data.id
        const got = (await call("vida", "catalog.products.get", { id: pid }, "g1")).data
        const vid = got.variants[0].id
        expect(got.variants[0]).toMatchObject({ barcode: "UP-1", ean: null, weight: null })
        const clash = await call("vida", "catalog.variants.update", { id: vid, ean: EAN }, "u1")
        expect(clash.error?.details?.reason).toBe("barcode_in_use")
        expect((await call("vida", "catalog.variants.update", { id: vid, ean: "96385074", weight: 12.5 }, "u2")).ok).toBe(true)
        let v = (await call("vida", "catalog.products.get", { id: pid }, "g2")).data.variants[0]
        expect(v).toMatchObject({ barcode: "UP-1", ean: "96385074", weight: 12.5 }) // barcode kept
        expect((await call("vida", "catalog.variants.update", { id: vid, barcode: null, weight: null }, "u3")).ok).toBe(true)
        v = (await call("vida", "catalog.products.get", { id: pid }, "g3")).data.variants[0]
        expect(v).toMatchObject({ barcode: null, ean: "96385074", weight: null })
        // the freed barcode can be reused; the variant's own code never conflicts with itself
        expect((await call("vida", "catalog.variants.update", { id: vid, ean: "96385074", title: "Same" }, "u4")).ok).toBe(true)
        expect((await create("vida", "a5", { barcode: "UP-1" })).ok).toBe(true)
        const bad = await call("vida", "catalog.variants.create", { product_id: pid, title: "Other", price: 1, ean: "96385075" }, "u5")
        expect(bad.ok).toBe(false)
      })

      // IN-PROCESS LOCK COVERAGE ONLY. Both writes run in this one Node process, so the test harness's in-memory locking
      // module serialises them. This does NOT prove cross-process protection: with several Core processes that depends on the
      // Redis locking module (REDIS_URL) in production, which no CI test exercises.
      it("in-process lock coverage: two parallel writes of the same barcode in one business, exactly one wins, the other is barcode_in_use (not proof of cross-process protection)", async () => {
        const [x, y] = await Promise.all([create("vida", "c1", { barcode: "RACE-1" }), create("vida", "c2", { barcode: "RACE-1" })])
        const results = [x, y]
        expect(results.filter((r) => r.ok)).toHaveLength(1)
        const lost = results.find((r) => !r.ok)
        expect(lost.error.code).toBe("conflict")
        expect(lost.error.details.reason).toBe("barcode_in_use")
        expect((await call("vida", "catalog.products.search", { barcode: "RACE-1" }, "c3")).data.count).toBe(1)
        // the same race through variants.update on two existing variants
        const p1 = await create("vida", "c4", {}), p2 = await create("vida", "c5", {})
        const vid = async (r: any) => (await call("vida", "catalog.products.get", { id: r.data.id }, `cg-${r.data.id}`)).data.variants[0].id
        const [u, w] = await Promise.all([call("vida", "catalog.variants.update", { id: await vid(p1), ean: EAN }, "c6"), call("vida", "catalog.variants.update", { id: await vid(p2), ean: EAN }, "c7")])
        expect([u, w].filter((r) => r.ok)).toHaveLength(1)
        expect([u, w].find((r) => !r.ok).error.details.reason).toBe("barcode_in_use")
      })

      it("barcode search finds product and variant in this business only", async () => {
        expect((await create("vida", "a1", { ean: EAN, barcode: "SHELF-1" })).ok).toBe(true)
        expect((await create("vidb", "b1", { ean: EAN })).ok).toBe(true)
        const s = await call("vida", "catalog.products.search", { barcode: EAN }, "s1")
        expect(s.data.count).toBe(1)
        expect(s.data.products[0].matched_variants).toEqual([{ variant_id: s.data.products[0].variants[0].id, field: "ean" }])
        const sb = await call("vidb", "catalog.products.search", { barcode: EAN }, "s2")
        expect(sb.data.products.map((p: any) => p.id)).not.toContain(s.data.products[0].id)
        expect(sb.data.count).toBe(1)
        expect((await call("vidb", "catalog.products.search", { barcode: "SHELF-1" }, "s3")).data.count).toBe(0)
        expect((await call("vida", "catalog.products.search", { barcode: "shelf-1" }, "s4")).data.count).toBe(1)
      })

      it("reads carry a stable thumbnail_url: the thumbnail, else the first image", async () => {
        const img = (n: number) => `https://media.sedra.one/media/x/products/${n}.jpg`
        const p1 = await create("vida", "t1", {}, { images: [img(2), img(1)] })
        const p2 = await create("vida", "t2", {}, { thumbnail: img(9), images: [img(1)] })
        const p3 = await create("vida", "t3", {})
        const get = async (id: string) => (await call("vida", "catalog.products.get", { id }, `tg-${id}`)).data
        const r1 = await get(p1.data.id), r2 = await get(p2.data.id), r3 = await get(p3.data.id)
        expect(r1.thumbnail_url).toBe(img(2))
        expect(r1.variants[0].thumbnail_url).toBe(img(2))
        expect(r2.thumbnail_url).toBe(img(9))
        expect(r3.thumbnail_url).toBeNull()
        expect(r3.thumbnail).toBeNull()
        const list = (await call("vida", "catalog.products.search", { limit: 100 }, "tl")).data.products
        expect(list.find((p: any) => p.id === p1.data.id).thumbnail_url).toBe(img(2))
        const cleared = await call("vida", "catalog.products.update", { id: p2.data.id, thumbnail: null }, "tc")
        expect(cleared.ok).toBe(true)
        const after = await get(p2.data.id)
        expect(after.thumbnail).toBeNull()
        expect(after.thumbnail_url).toBe(img(1)) // falls back to the first image
      })
    })
  },
})
