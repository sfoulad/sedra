import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { autoListMerchantProducts, decideParticipation, setParticipationStatus, unpublishListing } from "../../src/lib/foulad/participation"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)

/**
 * An approved merchant's published products appear in the marketplace without a listing per product and without a
 * second product row; later product changes follow; an operator's decision is never overridden.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("marketplace automatic listing", () => {
      let mkt: any
      let merchant: any
      let participationId: string
      const operator = { type: "user" as const, id: "user_it_operator", scopes: "*" as const, platformAdmin: true, memberships: {} }
      const store = { headers: { "x-publishable-api-key": "" }, validateStatus: () => true }

      const invoke = async (cap: string, input: any, key: string) => {
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [merchant.tenant.id]: "owner" as const } }
        const r: any = await invokeCapability(getContainer(), owner, { capability: cap, tenant: "automer", input, idempotency_key: key }, { channel: "app" })
        expect(r.ok && r.status === "success").toBe(true)
        return r.data
      }
      const createProduct = (title: string, status: "published" | "draft") =>
        invoke("catalog.products.create", { title, status, variants: [{ price: 2, initial_stock: 5 }] }, `it-auto-${title}`).then((d: any) => d.id as string)
      const storeIds = async () => {
        const r = await api.get("/store/products?limit=100&fields=id", store)
        expect(r.status).toBe(200)
        return (r.data.products as any[]).map((p) => p.id).sort()
      }
      const waitForStore = async (expected: string[]) => {
        let last: string[] = []
        for (let i = 0; i < 40; i++) {
          last = await storeIds()
          if (JSON.stringify(last) === JSON.stringify([...expected].sort())) return
          await new Promise((r) => setTimeout(r, 500))
        }
        expect(last).toEqual([...expected].sort())
      }
      const listingOf = async (productId: string) => (await (getContainer().resolve(MARKETPLACE_MODULE) as any).listMarketplaceListings({ participation_id: participationId, kind: "product", item_id: productId }, { take: 1 }))[0]
      const waitForListing = async (productId: string, status: string) => {
        for (let i = 0; i < 40 && (await listingOf(productId))?.status !== status; i++) await new Promise((r) => setTimeout(r, 250))
        expect((await listingOf(productId)).status).toBe(status)
      }
      const settle = () => new Promise((r) => setTimeout(r, 2000)) // lets the product events of earlier writes finish
      const productCount = async () => (await getContainer().resolve(Modules.PRODUCT).listProducts({}, { take: 1000 })).length

      beforeEach(async () => {
        const c = getContainer()
        mkt = await provisionTenant(c, { handle: "automkt", name: "Auto Market", settings: { test_business: true } })
        merchant = await provisionTenant(c, { handle: "automer", name: "Auto Merchant", settings: { test_business: true } })
        store.headers["x-publishable-api-key"] = mkt.publishable_key
        const p = await (c.resolve(MARKETPLACE_MODULE) as any).createMarketplaceParticipations({ marketplace_tenant_id: mkt.tenant.id, merchant_tenant_id: merchant.tenant.id, status: "pending", requested_by: "user:it" })
        participationId = p.id
      })

      it("approval lists the published products (not drafts) without duplicating products", async () => {
        const a = await createProduct("Auto A", "published")
        const b = await createProduct("Auto B", "published")
        await createProduct("Auto Draft", "draft")
        const before = await productCount()
        expect(await storeIds()).toEqual([])

        await decideParticipation(getContainer(), operator, participationId, { approve: true })
        await waitForStore([a, b])
        expect(await productCount()).toBe(before)
        expect((await listingOf(a)).status).toBe("published")
        expect((await listingOf(a)).decided_by).toBe("system:auto_listing")

        // Approving again (idempotent entry point) changes nothing.
        const again = await autoListMerchantProducts(getContainer(), { ...(await (getContainer().resolve(MARKETPLACE_MODULE) as any).retrieveMarketplaceParticipation(participationId)) })
        expect(again.listed).toEqual([])
      })

      it("a newly published product appears, an unpublished one disappears, and the operator's unpublish is not undone", async () => {
        const a = await createProduct("Auto A", "published")
        await decideParticipation(getContainer(), operator, participationId, { approve: true })
        await waitForStore([a])

        const n = await createProduct("Auto New", "published")
        await waitForStore([a, n])

        await invoke("catalog.products.update", { id: n, status: "draft" }, "it-auto-draft-n")
        await waitForStore([a])
        await waitForListing(n, "unpublished")
        // Published again: relisted, because the system (not a person) unpublished it.
        await invoke("catalog.products.update", { id: n, status: "published" }, "it-auto-republish-n")
        await waitForStore([a, n])

        // The operator removes A: a later product update never brings it back.
        await unpublishListing(getContainer(), operator, (await listingOf(a)).id)
        await waitForStore([n])
        await invoke("catalog.products.update", { id: a, title: "Auto A renamed" }, "it-auto-rename-a")
        await new Promise((r) => setTimeout(r, 3000))
        expect(await storeIds()).toEqual([n])
        expect((await listingOf(a)).status).toBe("unpublished")
      })

      it("a withdrawn participation unpublishes everything and re-approval relists it, except what the operator removed", async () => {
        const a = await createProduct("Auto A", "published")
        const b = await createProduct("Auto B", "published")
        await decideParticipation(getContainer(), operator, participationId, { approve: true })
        await waitForStore([a, b])
        await settle()
        await unpublishListing(getContainer(), operator, (await listingOf(b)).id)
        await setParticipationStatus(getContainer(), operator, participationId, "suspended")
        await waitForStore([])
        await settle()
        expect(await storeIds()).toEqual([])
        expect((await listingOf(a)).note).toBe("participation_suspended")

        await (getContainer().resolve(MARKETPLACE_MODULE) as any).updateMarketplaceParticipations({ id: participationId, status: "pending" })
        await decideParticipation(getContainer(), operator, participationId, { approve: true })
        await waitForStore([a])
      })
    })
  },
})
