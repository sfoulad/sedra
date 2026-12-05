import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { seedCommercialPackages } from "../../src/migration-scripts/seed-commercial-packages"
import { OfferSchema } from "../../src/lib/foulad/commercial-catalogue"

jest.setTimeout(240 * 1000)

/**
 * Public commercial catalogue on real Postgres, through HTTP: launch packages from configuration, ordered, newest active
 * version only, no internal cost settings, no non-commercial or hidden plans, and presentation vs version rules.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("commercial catalogue", () => {
      const plans = () => getContainer().resolve(BUSINESS_MODULE) as any

      beforeEach(async () => {
        await seedCommercialPackages(getContainer())
      })

      it("publishes the launch packages in order with prices, trial, limits, capabilities and terms", async () => {
        const r = await api.get("/sedra/catalog/packages")
        expect(r.status).toBe(200)
        expect(r.headers["cache-control"]).toBe("public, max-age=300")
        expect(r.headers["access-control-allow-origin"]).toBe("*")
        const d = r.data
        expect(d).toMatchObject({ catalogue_version: 1, currency_code: "bhd", billing_live: false, billing_cycles: ["monthly", "yearly"] })
        expect(d.packages.map((p: any) => p.code)).toEqual(["start", "pro", "growth", "enterprise"])
        const [start, pro, growth, ent] = d.packages
        expect(start).toMatchObject({ free: true, prices: { monthly: "0.000", yearly: "0.000" }, trial: { available: false, days: 0 }, self_service: true, name: { en: "Start", ar: "البداية" } })
        expect(start.limits).toMatchObject({ products: 25, monthly_orders: 50, monthly_reservations: 50, staff: 2, locations: 1, media_storage_mb: 500, stores: 1 })
        expect(start.terms).toMatchObject({ marketplace_commission_percent: "5", marketplace_commission_applies_to: "sedra_marketplace_sales_only", invoices: "basic" })
        const cap = (p: any, k: string) => p.capabilities.find((x: any) => x.key === k).included
        expect(cap(start, "features.ai_integrations")).toBe(false)
        expect(cap(start, "features.erp_accounting")).toBe(false)
        expect(cap(pro, "features.ai_integrations")).toBe(true)
        expect(cap(pro, "features.fixed_assets")).toBe(false)
        expect(cap(growth, "features.fixed_assets")).toBe(true)
        expect(cap(growth, "modules.marketplace")).toBe(true)
        expect(pro).toMatchObject({ prices: { monthly: "9.900", yearly: "99.000" }, trial: { available: true, days: 14 }, grace_days: 7, highlighted: true, free: false })
        expect(growth.limits).toMatchObject({ products: null, monthly_orders: null, staff: 26, locations: 10, media_storage_mb: 10240 })
        expect(ent).toMatchObject({ self_service: false, contact_sales: true, prices: null, trial: { available: false } })
        // Internal cost ceilings are never published.
        expect(JSON.stringify(d)).not.toMatch(/ai_monthly_ceiling|internal/)
        expect(d.capability_definitions.find((x: any) => x.key === "limits.products")).toBeTruthy()
      })

      it("never publishes non-commercial, hidden or retired plans, and only the newest active version", async () => {
        const svc = plans()
        await svc.createPlans({ code: "cc-dev", name: "Dev", version: 1, status: "active", classification: "development", entitlements: { modules: {}, features: {}, limits: {} }, prices: null, offer: OfferSchema.parse({ public: true }) })
        await svc.createPlans({ code: "cc-hidden", name: "Hidden", version: 1, status: "active", classification: "commercial", entitlements: { modules: {}, features: {}, limits: {} }, prices: null, offer: OfferSchema.parse({ public: false }) })
        const [pro] = await svc.listPlans({ code: "pro" }, { take: 1 })
        await svc.createPlans({ ...pro, id: undefined, version: 2, prices: { bhd: { monthly: "10.900", yearly: "109.000" } } })
        let d = (await api.get("/sedra/catalog/packages")).data
        expect(d.packages.map((p: any) => p.code)).toEqual(["start", "pro", "growth", "enterprise"])
        expect(d.packages[1]).toMatchObject({ plan_version: 2, prices: { monthly: "10.900" } })
        const [v2] = await svc.listPlans({ code: "pro", version: 2 }, { take: 1 })
        await svc.updatePlans({ id: v2.id, status: "retired" })
        d = (await api.get("/sedra/catalog/packages")).data
        expect(d.packages[1]).toMatchObject({ plan_version: 1, prices: { monthly: "9.900" } })
        // Another currency without configured prices: packages are listed, prices are not invented.
        d = (await api.get("/sedra/catalog/packages?currency=SAR")).data
        expect(d).toMatchObject({ currency_code: "sar" })
        expect(d.packages[1].prices).toBeNull()
        await expect(api.get("/sedra/catalog/packages?currency=bh")).rejects.toMatchObject({ response: { status: 400 } })
      })

      it("seeding is idempotent and never changes a configured package or the default plan", async () => {
        const svc = plans()
        const [start] = await svc.listPlans({ code: "start" }, { take: 1 })
        await svc.updatePlans({ id: start.id, prices: { bhd: { monthly: "0.000", yearly: "0.000" } }, offer: { ...start.offer, sort: 99 } })
        const again = await seedCommercialPackages(getContainer())
        expect(again).toEqual({ created: [], kept: ["start", "pro", "growth", "enterprise"] })
        const rows = await svc.listPlans({ code: ["start", "pro", "growth", "enterprise"] }, { take: 10 })
        expect(rows).toHaveLength(4)
        expect(rows.every((p: any) => p.is_default === false && p.classification === "commercial")).toBe(true)
        expect(rows.find((p: any) => p.code === "start").offer.sort).toBe(99)
      })
    })
  },
})
