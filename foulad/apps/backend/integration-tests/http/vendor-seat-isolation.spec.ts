import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { localDate } from "../../src/lib/foulad/expenses"
import "../../src/lib/foulad/capabilities"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { syncMarketplaceModule } from "../../src/lib/foulad/business-modules"

jest.setTimeout(240 * 1000)

/**
 * D13 (criteria 1 and 2) on real Postgres: a marketplace vendor seat sees only its own share of an order's tax lines
 * and of every money figure it may read, and cannot read the business-wide sales and finance reports at all
 * (capabilities and the app's report routes).
 *
 * Order (BHD, 10% tax on every line): vendor A "Candle" 2 x 5.500 (tax 1.100), vendor B "Lamp" 1 x 20.000 (tax 2.000),
 * shipping 3.000 (tax 0.250 after the discount, the business's), the order's discount code on shipping 0.500.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("marketplace vendor seat: tax shares and report isolation", () => {
      let t: any
      let handle: string
      let orderId: string
      let vendorA: string, vendorB: string
      const seat = (id: string, vendor: string, role: "viewer" | "manager" = "viewer") => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [t.tenant.id]: role }, vendorScopes: { [t.tenant.id]: vendor } })
      const owner = () => ({ type: "user" as const, id: "user_vis_owner", scopes: "*" as const, platformAdmin: false, memberships: { [t.tenant.id]: "owner" as const } })
      const seatA = () => seat("user_vis_a", vendorA)
      const seatB = () => seat("user_vis_b", vendorB)
      let n = 0
      const run = (actor: any, capability: string, input: any = {}) =>
        invoke(getContainer(), actor, { capability, tenant: handle, input, idempotency_key: `it-vis-${++n}-${Date.now()}` }, { channel: "test" }) as Promise<any>
      const tax = (rate: number) => [{ code: "VAT", rate, description: "VAT" }]

      beforeAll(async () => {
        const c = getContainer()
        handle = `vis${Date.now()}`
        t = await provisionTenant(c, { handle, name: "Vendor Isolation Market", currency_code: "bhd" } as any)
        await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: t.tenant.id, mode: "marketplace", settings: { accepting_vendors: true } })
        // The marketplace module (entitled and enabled), as for a real marketplace business.
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.tenant.id, key: "modules.marketplace", value: true, reason: "integration test", granted_by: "system:test" })
        await syncMarketplaceModule(c, t.tenant.id, "marketplace")
        const mk: any = c.resolve(MARKETPLACE_MODULE)
        const [va, vb] = await mk.createVendors([
          { tenant_id: t.tenant.id, handle: `va${Date.now()}`, name: "Vendor A", commission_rate: 10 },
          { tenant_id: t.tenant.id, handle: `vb${Date.now()}`, name: "Vendor B", commission_rate: 10 },
        ])
        vendorA = va.id
        vendorB = vb.id
        const [order] = await c.resolve(Modules.ORDER).createOrders([{
          email: "vis-customer@example.com", currency_code: "bhd", sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending",
          items: [
            { title: "Candle", quantity: 2, unit_price: 5.5, tax_lines: tax(10) },
            { title: "Lamp", quantity: 1, unit_price: 20, tax_lines: tax(10) },
          ],
          shipping_methods: [{ name: "Courier", amount: 3, tax_lines: tax(10), adjustments: [{ code: "SHIPFREE", amount: 0.5 }] }],
        } as any])
        orderId = order.id
        const items = (order as any).items as any[]
        const candle = items.find((i) => i.title === "Candle"), lamp = items.find((i) => i.title === "Lamp")
        await mk.createVendorOrders([
          { tenant_id: t.tenant.id, vendor_id: vendorA, order_id: orderId, item_ids: [candle.id], currency_code: "bhd", subtotal: 11, commission: 1.1, payout: 9.9, status: "open" },
          { tenant_id: t.tenant.id, vendor_id: vendorB, order_id: orderId, item_ids: [lamp.id], currency_code: "bhd", subtotal: 20, commission: 2, payout: 18, status: "open" },
        ])
      })

      it("criterion 1: orders.get gives each vendor seat only the tax on its own items and no shipping tax", async () => {
        const full: any = (await run(owner(), "orders.get", { id: orderId })).data
        // The business sees every tax line: 1.1 + 2.0 on items and 0.25 on shipping ((3.000 - 0.500 discount) x 10%).
        expect(full.taxes.items).toBeCloseTo(3.1, 3)
        expect(full.taxes.shipping).toBeCloseTo(0.25, 3)

        const a: any = (await run(seatA(), "orders.get", { id: orderId })).data
        expect(a.taxes.items).toBeCloseTo(1.1, 3)
        expect(a.taxes.shipping).toBe(0)
        expect(a.items_detail.map((i: any) => [i.title, i.tax_total])).toEqual([["Candle", expect.closeTo(1.1, 3)]])
        expect(a.shipping_methods).toEqual([])
        expect(a.discounts).toEqual([]) // the shipping discount belongs to the business
        expect(a).toMatchObject({ subtotal: 11, shipping_subtotal: 0, discount_subtotal: 0 })

        const b: any = (await run(seatB(), "orders.get", { id: orderId })).data
        expect(b.taxes.items).toBeCloseTo(2, 3)
        expect(b.taxes.shipping).toBe(0)
        expect(b.items_detail.map((i: any) => i.title)).toEqual(["Lamp"])
        // Neither vendor's figures contain the other's or the business's amounts.
        expect(a.taxes.items + b.taxes.items).toBeCloseTo(full.taxes.items, 3)
      })

      it("orders.get gives a vendor seat no whole-order paid_total / refunded_total; the business keeps them", async () => {
        const full: any = (await run(owner(), "orders.get", { id: orderId })).data
        expect(full).toHaveProperty("paid_total")
        expect(full).toHaveProperty("refunded_total")
        for (const seatOf of [seatA, seatB]) {
          const v: any = (await run(seatOf(), "orders.get", { id: orderId })).data
          expect(v).not.toHaveProperty("paid_total")
          expect(v).not.toHaveProperty("refunded_total")
          expect(v).not.toHaveProperty("payment_summary")
          expect(v.payments).toEqual([])
          expect(v.refunds).toEqual([])
        }
      })

      it("criterion 2: the business-wide sales and finance reports are not available to a vendor seat (capabilities)", async () => {
        for (const cap of ["finance.sales_report", "finance.transactions", "finance.offline_summary", "reports.product_performance", "reports.sales_by_channel"]) {
          const r = await run(seatA(), cap, {})
          expect({ cap, ok: r.ok, code: r.error?.code, message: r.error?.message }).toEqual({ cap, ok: false, code: "forbidden", message: "Not available to marketplace vendor accounts" })
        }
        // Manager-level capabilities too: a vendor seat that holds the manager role is still refused.
        for (const cap of ["finance.reconciliation", "finance.marketplace", "marketplace.vendors.list"]) {
          const r = await run(seat("user_vis_mgr", vendorA, "manager"), cap, {})
          expect({ cap, ok: r.ok, code: r.error?.code }).toEqual({ cap, ok: false, code: "forbidden" })
        }
        // The business owner still reads them.
        expect((await run(owner(), "finance.sales_report", {})).ok).toBe(true)
        expect((await run(owner(), "reports.sales_by_channel", {})).ok).toBe(true)
      })

      it("criterion 2: the vendor-aware report capabilities return only the vendor's own figures", async () => {
        const own = await run(owner(), "reports.sales_summary", {})
        expect(own.data.revenue).toBeGreaterThan(31 - 1e-9) // the business view includes both shares

        const a = await run(seatA(), "reports.sales_summary", {})
        expect(a.ok).toBe(true)
        expect(a.data).toMatchObject({ orders: 1, revenue: 11, refunded: 0, net_revenue: 11, average_order_value: 11 })
        expect(a.data.top_products.map((p: any) => p.title)).toEqual(["Candle"])
        const b = await run(seatB(), "reports.sales_summary", {})
        expect(b.data).toMatchObject({ orders: 1, revenue: 20 })
        expect(b.data.top_products.map((p: any) => p.title)).toEqual(["Lamp"])

        const cmp = await run(seatA(), "reports.compare_businesses", {})
        expect(cmp.ok).toBe(true)
        expect(cmp.data.businesses).toHaveLength(1)
        expect(cmp.data.businesses[0]).toMatchObject({ tenant: handle, orders: 1, revenue: 11 })

        const brief = await run(seatB(), "reports.daily_briefing", {})
        expect(brief.ok).toBe(true)
        expect(brief.data.scope).toBe("vendor")
        expect(brief.data.today).toMatchObject({ orders: 1, revenue: 20 })

        const overview = await run(seatA(), "reports.business_overview", {})
        expect(overview.ok).toBe(true)
        expect(overview.data.note).toMatch(/own items only/)
        for (const k of ["sales", "previous_period", "by_channel", "by_payment_method", "by_category", "expenses", "top_products", "today", "website", "business"]) expect(overview.data).not.toHaveProperty(k)
        expect(overview.data.counts).toMatchObject({ customers: null, upcoming_bookings: 0 })

        const payouts = await run(seatA(), "marketplace.payouts.summary", {})
        expect(payouts.error).toBeUndefined()
        expect(payouts.data.vendors.map((v: any) => [v.vendor_id, v.sales])).toEqual([[vendorA, 11]])
        const shares = await run(seatA(), "marketplace.vendor_orders.list", { vendor_id: vendorB })
        expect(shares.data.map((s: any) => s.vendor_id)).toEqual([vendorA]) // a vendor cannot ask for another vendor's shares
      })

      it("criterion 2: a vendor seat sees none of the business's own expenses", async () => {
        const made = await run(owner(), "finance.expenses.create", { date: localDate(new Date(), "Asia/Bahrain"), amount: 250.5, category: "rent", payment_method: "bank_transfer" })
        expect(made.ok).toBe(true)
        const mgrSeat = seat("user_vis_mgr", vendorA, "manager")
        const list = await run(mgrSeat, "finance.expenses.list", {})
        expect(list.data.count).toBe(0)
        const sum = await run(mgrSeat, "finance.expenses.summary", { period: "this_month" })
        expect(JSON.stringify(sum.data)).not.toContain("250.5")
        const ownList = await run(owner(), "finance.expenses.list", {})
        expect(ownList.data.count).toBe(1)
      })

      it("criterion 2: the app's report and business-wide routes refuse vendor seats (both path aliases) and keep serving the business team", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const user = async (email: string) => ((await createUsersWorkflow(c).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        const vnd = await user("vis-vendor@example.test")
        const mgr = await user("vis-manager@example.test")
        await tenants.createTenantMembers([
          { tenant_id: t.tenant.id, actor_type: "user", actor_id: vnd, role: "viewer", vendor_id: vendorA },
          { tenant_id: t.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
        ])
        const H = async (id: string) => ({ headers: { authorization: `Bearer ${(await issueSession(c, id, "email")).access_token}` }, validateStatus: () => true })
        const hv = await H(vnd), hm = await H(mgr)
        for (const prefix of ["/sedra/app", "/foulad/app"]) {
          for (const report of ["sales", "transactions", "marketplace"]) {
            const url = `${prefix}/businesses/${handle}/reports/${report}`
            const denied = await api.get(url, hv)
            expect({ url, status: denied.status, code: denied.data?.error?.code ?? denied.data?.code }).toEqual({ url, status: 403, code: "forbidden" })
            expect(JSON.stringify(denied.data)).not.toMatch(/by_currency|gross|net_sales|total_sales|commission/)
            expect((await api.get(url, hm)).status).toBe(200)
          }
        }
        // Business-wide reads that are not vendor-aware are refused for vendor seats on both aliases; the team still reads them.
        for (const prefix of ["/sedra/app", "/foulad/app"]) {
          for (const path of ["customers", "customers/cus_unknown", "entitlements", "modules", "sales-channels", "setup", "website", "website/versions", "vat"]) {
            const url = `${prefix}/businesses/${handle}/${path}`
            const denied = await api.get(url, hv)
            expect({ url, status: denied.status, code: denied.data?.error?.code ?? denied.data?.code }).toEqual({ url, status: 403, code: "forbidden" })
            expect((await api.get(url, hm)).status).not.toBe(403)
          }
          const check = await api.post(`${prefix}/businesses/${handle}/domains/dom_unknown/check`, {}, hv)
          // The domain check needs manager (like domains.check), so a vendor seat is refused by the role check first.
          expect({ status: check.status, code: check.data?.error?.code ?? check.data?.code }).toEqual({ status: 403, code: "tenant_forbidden" })
        }
        // What a vendor seat legitimately uses stays available.
        const exp = await api.get(`/sedra/app/businesses/${handle}/experience`, hv)
        expect(exp.status).toBe(200)
        // Plan capabilities and limits stay; subscription identity, pricing, billing and payment information do not.
        expect(exp.data.entitlements.plan).toBeNull()
        expect(exp.data.entitlements).toHaveProperty("features")
        expect(exp.data.entitlements).toHaveProperty("limits")
        // Permission names (for example invoices.issue, the merchant's own sales documents) are listed only as denied to
        // the seat; everything else in the response carries no subscription, pricing, billing or payment information.
        const { permissions: seatPermissions, ...rest } = exp.data
        expect(JSON.stringify(rest)).not.toMatch(/price|billing|invoice|subscription|payment_method|past_due/i)
        for (const [key, p] of Object.entries<any>(seatPermissions ?? {})) {
          expect({ key, allowed: p.allowed, source: p.source }).toEqual({ key, allowed: false, source: "vendor_seat" })
        }
        expect((await api.get(`/sedra/app/businesses/${handle}/experience`, hm)).data.entitlements).toHaveProperty("plan")
        const cfg: any = await run(seatA(), "tenant.config.get", {})
        expect(cfg.data.settings.payment_providers).toEqual([])
        const { your_permissions: cfgPermissions, ...cfgRest } = cfg.data
        expect(JSON.stringify(cfgRest)).not.toMatch(/billing|invoice|subscription|payment_method/i)
        for (const [key, p] of Object.entries<any>(cfgPermissions ?? {})) {
          expect({ key, allowed: p.allowed, source: p.source }).toEqual({ key, allowed: false, source: "vendor_seat" })
        }

        // The vendor's dashboard stays available and carries no sales figures.
        const dash = await api.get(`/sedra/app/businesses/${handle}/dashboard`, hv)
        expect(dash.status).toBe(200)
        expect(dash.data.period).toBeNull()
        expect(dash.data.today).toBeNull()
        expect(dash.data.counts.customers).toBeNull()
      })
    })
  },
})
