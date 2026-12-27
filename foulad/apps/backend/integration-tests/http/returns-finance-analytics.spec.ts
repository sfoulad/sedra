import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { beginReturnOrderWorkflow, beginReceiveReturnWorkflow, confirmReturnReceiveWorkflow, confirmReturnRequestWorkflow, receiveItemReturnRequestWorkflow, requestItemReturnWorkflow, updateReturnWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import { parseFilters, salesReport } from "../../src/lib/foulad/reporting"
import { financeSummary, salesByBusiness, salesSeries } from "../../src/lib/foulad/analytics"

jest.setTimeout(600 * 1000)

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    // 2 x 4.995 = 9.990 paid; one unit returned (order total becomes 4.995) and 4.995 refunded.
    it("finance report and platform analytics subtract a returned and refunded item once", async () => {
      const c = getContainer() as any
      setRootContainer(c)
      const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const shop: any = await provisionTenant(c, { handle: "ret-finance", name: "Return Finance", settings: { test_business: true, vat: { registered: true, number: "990000000001", effective_from: "2026-01-01" } } })
      const T = shop.tenant.id as string
      let n = 0
      const owner = { type: "user" as const, id: "user_ret_finance", scopes: "*" as const, platformAdmin: false, memberships: { [T]: "owner" as const } }
      const run = async (capability: string, input: any) => {
        const r: any = await invoke(c, owner, { capability, tenant: T, input, idempotency_key: `returns-finance-analytics-${++n}` }, { channel: "app" })
        expect(r.error).toBeUndefined()
        return r.data
      }
      await run("catalog.products.create", { title: "Mug", status: "published", variants: [{ price: 4.995, initial_stock: 5 }] })
      await run("payments.offline_methods.set", { methods: { cash_at_pickup: { enabled: true } } })
      const { data: [variant] } = await c.resolve("query").graph({ entity: "variant", fields: ["id"] })
      await run("orders.create", { contact: { email: "buyer@example.com" }, items: [{ variant_id: variant.id, quantity: 2 }] })
      const { rows: [item] } = await pg.raw(`select order_id, item_id from order_item where deleted_at is null limit 1`)
      await run("payments.record", { order_id: item.order_id, amount: 9.99, method: "cash_at_pickup" })
      await run("orders.fulfillment.create", { order_id: item.order_id })
      const { result }: any = await beginReturnOrderWorkflow(c).run({ input: { order_id: item.order_id } as any })
      const return_id = result.return_id
      await requestItemReturnWorkflow(c).run({ input: { return_id, items: [{ id: item.item_id, quantity: 1 }] } as any })
      await confirmReturnRequestWorkflow(c).run({ input: { return_id } as any })
      const { rows: [loc] } = await pg.raw(`select id from stock_location where deleted_at is null limit 1`)
      await beginReceiveReturnWorkflow(c).run({ input: { return_id } as any })
      await updateReturnWorkflow(c).run({ input: { return_id, location_id: loc.id } as any })
      await receiveItemReturnRequestWorkflow(c).run({ input: { return_id, items: [{ id: item.item_id, quantity: 1 }] } as any })
      await confirmReturnReceiveWorkflow(c).run({ input: { return_id } as any })
      const sandbox = async () => {
        const q = { from: new Date(Date.now() - 864e5).toISOString(), to: new Date(Date.now() + 864e5).toISOString(), environment: "sandbox" }
        const x: any = (await salesReport(c, await parseFilters(c, q), { breakdowns: false })).summary.by_currency[0]
        const s = await run("reports.sales_summary", {})
        return [x.gross_sales, x.refunds, x.net_sales, x.total_sales, s.revenue, s.net_revenue]
      }
      // Returned but not refunded: not counted as sold.
      expect(await sandbox()).toEqual(["4.995", "0.000", "4.995", "9.990", 4.995, 4.995])
      await run("payments.refund_record", { order_id: item.order_id, amount: 2, method: "cash_at_pickup", note: "Part refund" })
      expect(await sandbox()).toEqual(["6.995", "2.000", "4.995", "9.990", 6.995, 4.995])
      await run("payments.refund_record", { order_id: item.order_id, amount: 2.995, method: "cash_at_pickup", note: "Rest of one returned mug" })
      expect(await sandbox()).toEqual(["9.990", "4.995", "4.995", "9.990", 9.99, 4.995])
      // Platform analytics leaves test businesses out.
      await pg.raw(`update foulad_tenant set settings = settings - 'test_business' where id = ?`, [T])

      const range = { from: new Date(Date.now() - 864e5), to: new Date(Date.now() + 864e5) }
      const report = await salesReport(c, await parseFilters(c, { from: range.from.toISOString(), to: range.to.toISOString() }), { breakdowns: false })
      const series = await salesSeries(c, { ...range, interval: "day", tenantId: T })
      const byBusiness = await salesByBusiness(c, range)
      const summary = await financeSummary(c, range)
      const dec = (v: any) => Number(v)
      expect({
        report: report.summary.by_currency.map((x: any) => ({ gross_sales: x.gross_sales, refunds: x.refunds, net_sales: x.net_sales, taxes: x.taxes, total_sales: x.total_sales, outstanding: x.outstanding })),
        series: series.map((x: any) => [dec(x.gross), dec(x.refunded), dec(x.net)]),
        byBusiness: byBusiness.map((x: any) => [dec(x.gross), dec(x.refunded)]),
        summary: summary.merchant_sales.by_currency.map((x: any) => [dec(x.gross), dec(x.refunded)]),
      }).toEqual({
        report: [{ gross_sales: "9.990", refunds: "4.995", net_sales: "4.995", taxes: "0.000", total_sales: "9.990", outstanding: "0.000" }],
        series: [[9.99, 4.995, 4.995]],
        byBusiness: [[9.99, 4.995]],
        summary: [[9.99, 4.995]],
      })
    })
  },
})
