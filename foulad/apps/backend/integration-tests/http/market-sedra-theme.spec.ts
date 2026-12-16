import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { syncMarketplaceModule } from "../../src/lib/foulad/business-modules"
import { getSite } from "../../src/lib/foulad/website"
import { applySedraThemeToMarketplace } from "../../src/lib/foulad/market-sedra-theme"

jest.setTimeout(240 * 1000)

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("owner request: the marketplace moves to the Sedra theme", () => {
      it("publishes the marketplace on the Sedra theme once; other businesses are never touched", async () => {
        const c = getContainer()
        const m = await provisionTenant(c, { handle: "thememkt", name: "Theme Market", settings: { test_business: true } } as any)
        await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: m.tenant.id, mode: "marketplace", settings: { test_business: true, accepting_vendors: true } })
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: m.tenant.id, key: "modules.marketplace", value: true, reason: "integration test", granted_by: "system:test" })
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: m.tenant.id, key: "features.website_publishing", value: true, reason: "integration test", granted_by: "system:test" })
        await syncMarketplaceModule(c, m.tenant.id, "marketplace")
        const shop = await provisionTenant(c, { handle: "themeshop", name: "Theme Shop", settings: { test_business: true } } as any)

        expect(await applySedraThemeToMarketplace(c, "themeshop")).toMatchObject({ status: "skipped", reason: "not_a_marketplace" })
        expect(await applySedraThemeToMarketplace(c, "nope-market")).toMatchObject({ status: "skipped", reason: "not_found" })

        const r: any = await applySedraThemeToMarketplace(c, "thememkt")
        expect(r.status).toBe("published")
        const site = await getSite(c, m.tenant.id)
        expect(site.theme_id).toBe("sedra")
        expect(site.published_version).toBe(r.published_version)
        expect(site.unpublished_at ?? null).toBeNull()
        const s = await api.get("/store/sedra/site", { headers: { "x-publishable-api-key": m.publishable_key }, validateStatus: () => true })
        expect(s.status).toBe(200)
        expect(s.data.site).toMatchObject({ mode: "published", theme: { id: "sedra" } })

        expect(await applySedraThemeToMarketplace(c, "thememkt")).toMatchObject({ status: "skipped", reason: "already_live_on_sedra" })
        expect((await getSite(c, m.tenant.id)).published_version).toBe(r.published_version)
        expect((await getSite(c, shop.tenant.id)).published_version ?? 0).toBe(0)
      })
    })
  },
})
