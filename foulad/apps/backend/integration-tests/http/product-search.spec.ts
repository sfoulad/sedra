import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)

/**
 * GET /store/sedra/search on real Postgres (D16): a business's publishable key finds only that business's own
 * published products, in Arabic or English; another business's products and drafts never appear.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("store product search", () => {
      let a: any, b: any
      const ids: Record<string, string> = {}
      const get = (pk: string, qs: string) => api.get(`/store/sedra/search${qs}`, { headers: { "x-publishable-api-key": pk }, validateStatus: () => true })

      beforeAll(async () => {
        const c = getContainer()
        a = await provisionTenant(c, { handle: "srcha", name: "Search A", settings: { test_business: true } })
        b = await provisionTenant(c, { handle: "srchb", name: "Search B", settings: { test_business: true } })
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [a.tenant.id]: "owner" as const, [b.tenant.id]: "owner" as const } }
        const make = async (tenant: any, handle: string, key: string, input: any) => {
          const r = await invokeCapability(c, owner, { capability: "catalog.products.create", tenant: handle, input: { variants: [{ price: 2, initial_stock: 5 }], ...input }, idempotency_key: `it-search-${key}` }, { channel: "app" })
          expect(r.ok).toBe(true)
          ids[key] = (r as any).data.id
        }
        await make(a, "srcha", "a-tea", { title: "Green Tea", title_ar: "شاي أخضر", status: "published" })
        await make(a, "srcha", "a-draft", { title: "Secret Tea Draft", title_ar: "شاي مسودة", status: "draft" })
        await make(b, "srchb", "b-tea", { title: "Black Tea", title_ar: "شاي أسود", status: "published" })
        await make(b, "srchb", "b-coffee", { title: "Coffee", title_ar: "قهوة", status: "published" })
      })

      it("tenant A's key finds only A's published products, in English and Arabic", async () => {
        for (const q of ["tea", "شاي"]) {
          const r = await get(a.publishable_key, `?q=${encodeURIComponent(q)}`)
          expect(r.status).toBe(200)
          expect(r.data.product_ids).toEqual([ids["a-tea"]])
          expect(r.data.count).toBe(1)
        }
      })

      it("tenant B's key never sees A's products, and A's never sees B's", async () => {
        const rb = await get(b.publishable_key, "?q=tea")
        expect(rb.data.product_ids).toEqual([ids["b-tea"]])
        expect(rb.data.product_ids).not.toContain(ids["a-tea"])
        const all = (await get(b.publishable_key, "")).data.product_ids
        expect([...all].sort()).toEqual([ids["b-tea"], ids["b-coffee"]].sort())
        const allA = (await get(a.publishable_key, "")).data.product_ids
        expect(allA).not.toContain(ids["b-tea"])
        expect(allA).not.toContain(ids["b-coffee"])
      })

      it("draft products are excluded, by title and by Arabic title", async () => {
        for (const q of ["secret", "مسودة", ""]) {
          const r = await get(a.publishable_key, `?q=${encodeURIComponent(q)}`)
          expect(r.data.product_ids).not.toContain(ids["a-draft"])
        }
      })

      it("pages the ids and refuses without a key", async () => {
        const p = await get(b.publishable_key, "?limit=1&offset=0")
        expect(p.data).toMatchObject({ count: 2, limit: 1, offset: 0, has_more: true })
        expect(p.data.product_ids).toHaveLength(1)
        const bad = await api.get("/store/sedra/search?q=tea", { validateStatus: () => true })
        expect([400, 401, 403, 404]).toContain(bad.status)
        expect(bad.data?.product_ids).toBeUndefined()
      })
    })
  },
})
