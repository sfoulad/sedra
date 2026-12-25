import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { syncMarketplaceModule } from "../../src/lib/foulad/business-modules"

jest.setTimeout(240 * 1000)

/**
 * Regression (R3, money): reports used to add `total` across orders of different currencies and label the sum with the
 * first order's currency. One business with BHD + USD + SAR orders (QA data only): every report returns exact per-currency
 * figures, no mixed sum and no first-row label; a single-currency business keeps its legacy fields.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("reports group money by currency", () => {
      let t: any
      let handle: string
      let vendorA: string
      const owner = () => ({ type: "user" as const, id: "user_cur_owner", scopes: "*" as const, platformAdmin: false, memberships: { [t.tenant.id]: "owner" as const } })
      let n = 0
      const run = (capability: string, input: any = {}) =>
        invoke(getContainer(), owner(), { capability, tenant: handle, input, idempotency_key: `it-cur-${++n}-${Date.now()}` }, { channel: "test" }) as Promise<any>
      const mk = (cur: string, amount: number, title: string, qty = 1) => ({
        email: "cur-customer@example.com", currency_code: cur, sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending",
        items: [{ title, quantity: qty, unit_price: amount }],
      })

      beforeAll(async () => {
        const c = getContainer()
        handle = `cur${Date.now()}`
        t = await provisionTenant(c, { handle, name: "Currency Grouping Market", currency_code: "bhd" } as any)
        await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: t.tenant.id, mode: "marketplace", settings: { accepting_vendors: true } })
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.tenant.id, key: "modules.marketplace", value: true, reason: "integration test", granted_by: "system:test" })
        await syncMarketplaceModule(c, t.tenant.id, "marketplace")
        const orders = await c.resolve(Modules.ORDER).createOrders([
          mk("bhd", 10.1, "Tea"), mk("bhd", 20.2, "Tea"), mk("bhd", 0.3, "Cup"),
          mk("usd", 100.05, "Tea"), mk("sar", 37.55, "Dates", 10),
        ] as any)
        const m: any = c.resolve(MARKETPLACE_MODULE)
        const [va] = await m.createVendors([{ tenant_id: t.tenant.id, handle: `va${Date.now()}`, name: "Vendor A", commission_rate: 10 }])
        vendorA = va.id
        await m.createVendorOrders([
          { tenant_id: t.tenant.id, vendor_id: va.id, order_id: orders[0].id, item_ids: [], currency_code: "bhd", subtotal: 10.1, commission: 1.01, payout: 9.09, status: "fulfilled" },
          { tenant_id: t.tenant.id, vendor_id: va.id, order_id: orders[3].id, item_ids: [], currency_code: "usd", subtotal: 100.05, commission: 10.01, payout: 90.04, status: "open" },
        ])
      })

      it("reports.sales_summary: exact per currency, no mixed sum, no first-row label", async () => {
        const r = await run("reports.sales_summary", {})
        expect(r.ok).toBe(true)
        const by = (c: string) => r.data.currencies.find((x: any) => x.currency_code === c)
        expect(r.data.mixed_currency).toBe(true)
        expect(by("bhd")).toMatchObject({ orders: 3, revenue: "30.600", refunded: "0.000", net_revenue: "30.600", average_order_value: "10.200" })
        expect(by("usd")).toMatchObject({ orders: 1, revenue: "100.05" })
        expect(by("sar")).toMatchObject({ orders: 1, revenue: "375.50" })
        expect(by("sar").top_products[0]).toMatchObject({ title: "Dates", units: 10, revenue: "375.50" })
        for (const k of ["currency_code", "revenue", "refunded", "net_revenue", "average_order_value"]) expect(r.data[k]).toBeNull()
        expect(r.data.orders).toBe(5)
        expect(r.data).not.toHaveProperty("converted")
      })

      it("reports.daily_briefing and reports.compare_businesses never mix currencies", async () => {
        const b = await run("reports.daily_briefing", {})
        expect(b.ok).toBe(true)
        expect(b.data.mixed_currency).toBe(true)
        expect(b.data.currency_code).toBeNull()
        expect(b.data.today.revenue).toBeNull()
        expect(b.data.today.by_currency.map((c: any) => [c.currency_code, c.revenue])).toEqual([["bhd", "30.600"], ["sar", "375.50"], ["usd", "100.05"]])

        const cmp = await run("reports.compare_businesses", {})
        expect(cmp.ok).toBe(true)
        const row = cmp.data.businesses.find((x: any) => x.tenant === handle)
        expect(row).toMatchObject({ mixed_currency: true, currency_code: null, revenue: null, orders: 5 })
        expect(row.currencies).toHaveLength(3)
        expect(cmp.data.totals_by_currency.find((x: any) => x.currency_code === "bhd")).toMatchObject({ revenue: "30.600" })
      })

      it("reports.sales_by_channel, finance.sales_report, reports.product_performance and payments.summary stay per currency", async () => {
        const ch = await run("reports.sales_by_channel", {})
        expect(ch.ok).toBe(true)
        const money = JSON.stringify(ch.data)
        expect(money).not.toContain("2006.15")
        const fr = await run("finance.sales_report", {})
        expect(fr.ok).toBe(true)
        const codes = fr.data.summary.by_currency.map((x: any) => x.currency_code).sort()
        expect(codes).toEqual(["bhd", "sar", "usd"])
        const pp = await run("reports.product_performance", {})
        expect(pp.data.products.filter((p: any) => p.title === "Tea").map((p: any) => [p.currency_code, p.units]).sort()).toEqual([["bhd", 2], ["usd", 1]])
        expect((await run("payments.summary", {})).ok).toBe(true)
      })

      it("marketplace.payouts.summary and marketplace.vendors.list split a vendor's currencies", async () => {
        const p = await run("marketplace.payouts.summary", {})
        expect(p.ok).toBe(true)
        const v = p.data.vendors.find((x: any) => x.vendor_id === vendorA)
        expect(v).toMatchObject({ mixed_currency: true, currency_code: null, sales: null, payable: null })
        expect(v.currencies).toEqual([
          { currency_code: "bhd", orders: 1, sales: "10.100", commission: "1.010", payable: "9.090", pending: "0.000" },
          { currency_code: "usd", orders: 1, sales: "100.05", commission: "10.01", payable: "0.00", pending: "90.04" },
        ])
        const l = await run("marketplace.vendors.list", {})
        const lv = l.data.find((x: any) => x.id === vendorA)
        expect(lv).toMatchObject({ mixed_currency: true, sales_30d: null })
        expect(lv.sales_30d_by_currency).toHaveLength(2)
      })

      it("reports.sales_summary reads a bounded number of orders per currency and says so (truncated is real)", async () => {
        const full = await run("reports.sales_summary", {})
        expect(full.data.truncated).toBe(false)
        expect(full.data.currencies.every((c: any) => c.truncated === undefined)).toBe(true)
        // With a cap of 2 orders per currency the 3 BHD orders are cut to the newest 2; USD and SAR (1 order each) are whole.
        process.env.SEDRA_REPORT_ROW_CAP = "2"
        try {
          const cut = await run("reports.sales_summary", {})
          expect(cut.ok).toBe(true)
          const by = (c: string) => cut.data.currencies.find((x: any) => x.currency_code === c)
          expect(cut.data).toMatchObject({ truncated: true, mixed_currency: true })
          expect(by("bhd")).toMatchObject({ orders: 2, truncated: true })
          expect(by("usd")).toMatchObject({ orders: 1, revenue: "100.05" })
          expect(by("usd").truncated).toBeUndefined()
          expect(by("sar").truncated).toBeUndefined()
        } finally { delete process.env.SEDRA_REPORT_ROW_CAP }
      })
    })
  },
})
