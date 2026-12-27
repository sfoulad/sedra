import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { financeSummary, salesSeries } from "../../src/lib/foulad/analytics"
import { syncMarketplaceModule } from "../../src/lib/foulad/business-modules"

jest.setTimeout(240 * 1000)

/**
 * Money reports over HTTP above the order ceiling (R3), with and without the grouped-currency header: reports that read orders
 * are refused (422 report_window_too_large), never partial; database-summed reports stay exact.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("money reports are complete or refused", () => {
      it("above the ceiling every order report is refused; at the ceiling it is exact", async () => {
        const c = getContainer()
        const t = await provisionTenant(c, { handle: `capped${Date.now()}`, name: "Capped Market", currency_code: "bhd" } as any)
        await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: t.tenant.id, mode: "marketplace", settings: { accepting_vendors: true } })
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t.tenant.id, key: "modules.marketplace", value: true, reason: "integration test", granted_by: "system:test" })
        await syncMarketplaceModule(c, t.tenant.id, "marketplace")
        const mk = (amount: number) => ({ email: "cap@example.com", currency_code: "bhd", sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending", items: [{ title: "Tea", quantity: 1, unit_price: amount }] })
        const orders = await c.resolve(Modules.ORDER).createOrders([mk(10.1), mk(20.2), mk(0.3)] as any)
        const m: any = c.resolve(MARKETPLACE_MODULE)
        const [vendor] = await m.createVendors([{ tenant_id: t.tenant.id, handle: `cv${Date.now()}`, name: "Vendor", commission_rate: 10 }])
        await m.createVendorOrders(orders.map((o: any, i: number) => ({ tenant_id: t.tenant.id, vendor_id: vendor.id, order_id: o.id, item_ids: [o.items[0].id], currency_code: "bhd", subtotal: [10.1, 20.2, 0.3][i], commission: 0.001, payout: 0.299, status: "fulfilled" })))
        const pay = (kind: string, amount: number, source = "manual") => ({ tenant_id: t.tenant.id, target_type: "order", target_id: orders[0].id, kind, method: "cash", amount, currency_code: "bhd", received_at: new Date(), source, recorded_by: "user_test" })
        await (c.resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentRecords([pay("payment", 0.1), pay("payment", 0.2), pay("refund", 0.05), pay("refund", 9, "external_provider")])

        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: "owner@capped.test" }] } as any })
        const uid = result[0].id as string
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: t.tenant.id, actor_type: "user", actor_id: uid, role: "owner" }])
        const token = (await issueSession(c, uid, "email")).access_token
        const post = (capability: string, extra: Record<string, string> = {}) =>
          api.post(`/sedra/app/invoke/${capability}`, { tenant: t.tenant.handle, input: {}, idempotency_key: `cap-${Math.random()}` }, { headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
        const grouped = { "x-sedra-currency-reports": "grouped" }
        const ORDER_REPORTS = ["reports.product_performance", "promotions.performance", "finance.sales_report", "reports.business_overview"]

        process.env.SEDRA_REPORT_MAX_ORDERS = "2"
        try {
          for (const capability of ORDER_REPORTS) {
            for (const headers of [{}, grouped] as Record<string, string>[]) {
              const r = await post(capability, headers)
              expect([capability, r.status, r.data.error?.code]).toEqual([capability, 422, "report_window_too_large"])
              expect(r.data.data ?? null).toBeNull()
            }
          }
          // Database sums have no row cap: still exact above the order ceiling.
          const summary = await post("reports.sales_summary", grouped)
          expect(summary.data.data).toMatchObject({ completeness: "complete", truncated: false, orders: 3, revenue: 30.6 })
          const payouts = await post("marketplace.payouts.summary", grouped)
          expect(payouts.status).toBe(200)
          expect(payouts.data.data).toMatchObject({ truncated: false })
          expect(payouts.data.data.totals_by_currency).toEqual([{ currency_code: "bhd", orders: 3, sales: "30.600", commission: "0.003", payable: "0.897", pending: "0.000" }])
          const vendors = await post("marketplace.vendors.list", grouped)
          expect(vendors.data.data[0]).toMatchObject({ orders_30d: 3, sales_30d: 30.6 })
        } finally { delete process.env.SEDRA_REPORT_MAX_ORDERS }

        process.env.SEDRA_REPORT_MAX_ORDERS = "3"
        try {
          for (const headers of [{}, grouped] as Record<string, string>[]) {
            const s = await post("reports.sales_summary", headers)
            expect(s.status).toBe(200)
            expect(s.data.data).toMatchObject({ truncated: false, orders: 3, revenue: 30.6 })
          }
          for (const capability of ORDER_REPORTS) {
            const r = await post(capability, grouped)
            expect([capability, r.status]).toEqual([capability, 200])
          }
          const promo = await post("promotions.performance", grouped)
          expect(promo.data.data).toMatchObject({ completeness: "complete", orders_considered: 3 })
          // More payment records than any read cap (5,000): the database sum still counts every one of them.
          const extra = Array.from({ length: 5001 }, () => pay("payment", 0.001))
          for (let i = 0; i < extra.length; i += 500) await (c.resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentRecords(extra.slice(i, i + 500))
          const off = await post("finance.offline_summary", grouped)
          expect([off.status, off.data.error]).toEqual([200, undefined])
          expect(off.data.data.by_method).toEqual([expect.objectContaining({ method: "cash", payments: "5.301", refunds: "0.050", net_received: "5.251", records: 5004, unconfirmed: 5003 })])
        } finally { delete process.env.SEDRA_REPORT_MAX_ORDERS }

        // An order without engine totals stays in platform analytics, with the money withheld (never omitted or zeroed).
        await (c.resolve("__pg_connection__") as any).raw(`update order_summary set deleted_at = now() where order_id = ?`, [orders[0].id])
        const window = { from: new Date(Date.now() - 864e5), to: new Date(Date.now() + 864e5) }
        const series = await salesSeries(c, { ...window, interval: "day", tenantId: t.tenant.id })
        expect(series).toEqual([expect.objectContaining({ orders: 3, gross: null, net: null, completeness: "incomplete" })])
        const finance = await financeSummary(c, window)
        expect(finance.merchant_sales.completeness).toBe("incomplete")
      })
    })
  },
})
