import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { seedCommercialPackages } from "../../src/migration-scripts/seed-commercial-packages"
import { OfferSchema, parseOffer, patchOffer } from "../../src/lib/foulad/commercial-catalogue"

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

      it("presentation patch changes only the keys sent; other keys need a new version; https contacts only; admins only", async () => {
        const [pro] = await plans().listPlans({ code: "pro" }, { take: 1 })
        const current = parseOffer(pro.offer)!
        const r = patchOffer(current, { tagline: { en: "New", ar: "جديد" } })
        expect(r.ok).toBe(true)
        if (!r.ok) return
        expect(r.applied).toEqual({ tagline: { en: "New", ar: "جديد" } })
        expect(r.offer).toMatchObject({ public: true, sort: 20, highlighted: true, available_for_new: true, trial_days: 14, terms: { marketplace_commission_percent: "3" }, tagline: { en: "New" } })
        expect(r.offer.internal.ai_monthly_ceiling_usd).toBe("3.00")
        expect(patchOffer(current, { sort: 5, trial_days: 0 })).toMatchObject({ ok: false, reason: "new_version_required", keys: ["trial_days"] })
        expect(patchOffer(current, { contact: { url: "javascript:alert(1)" } })).toMatchObject({ ok: false, reason: "invalid" })
        expect(patchOffer(current, { contact: { url: "http://example.com" } })).toMatchObject({ ok: false, reason: "invalid" })
        expect(patchOffer(current, { contact: { url: "https://sedra.one/contact" } })).toMatchObject({ ok: true })
        expect(OfferSchema.safeParse({ contact: { url: "javascript:alert(1)" } }).success).toBe(false)
        // Not signed in (and so not a platform administrator): refused before anything changes.
        await expect(api.patch("/sedra/app/admin/plans/pro/offer", { changes: { public: false }, reason: "test" })).rejects.toMatchObject({ response: { status: 401 } })
        const [still] = await plans().listPlans({ code: "pro" }, { take: 1 })
        expect(still.offer.public).toBe(true)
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
