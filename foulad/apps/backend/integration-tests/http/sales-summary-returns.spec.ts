import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { beginReturnOrderWorkflow, beginReceiveReturnWorkflow, confirmReturnReceiveWorkflow, confirmReturnRequestWorkflow, receiveItemReturnRequestWorkflow, requestItemReturnWorkflow, updateReturnWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { setRootContainer } from "../../src/lib/foulad/root-container"

jest.setTimeout(600 * 1000)

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    it("an unpaid order's returned goods are not revenue", async () => {
      const c = getContainer() as any
      setRootContainer(c)
      const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const shop: any = await provisionTenant(c, { handle: "ret-report", name: "Return Report", settings: { test_business: true } })
      const T = shop.tenant.id as string
      let n = 0
      const owner = { type: "user" as const, id: "user_ret_report", scopes: "*" as const, platformAdmin: false, memberships: { [T]: "owner" as const } }
      const run = async (capability: string, input: any) => {
        const r: any = await invoke(c, owner, { capability, tenant: T, input, idempotency_key: `sales-summary-returns-${++n}` }, { channel: "app" })
        expect(r.error).toBeUndefined()
        return r.data
      }
      await run("catalog.products.create", { title: "Mug", status: "published", variants: [{ price: 4.995, initial_stock: 5 }] })
      const { data: [variant] } = await c.resolve("query").graph({ entity: "variant", fields: ["id"] })
      await run("orders.create", { contact: { email: "buyer@example.com" }, items: [{ variant_id: variant.id, quantity: 2 }] })
      const before = await run("reports.sales_summary", {})
      const { rows: [item] } = await pg.raw(`select order_id, item_id from order_item where deleted_at is null limit 1`)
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
      const after = await run("reports.sales_summary", {})
      expect(before.revenue).toBeGreaterThan(0)
      expect([before.revenue, after.revenue, after.net_revenue]).toEqual([9.99, 4.995, 4.995])
    })

    // 2 x 4.995 = 9.990 paid; one unit comes back and its price is refunded: the item is subtracted once, never twice.
    it("a returned and refunded item is subtracted once in the exact sales summary", async () => {
      const c = getContainer() as any
      setRootContainer(c)
      const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const shop: any = await provisionTenant(c, { handle: "ret-refunded", name: "Return Refunded", settings: { test_business: true } })
      const T = shop.tenant.id as string
      let n = 0
      const owner = { type: "user" as const, id: "user_ret_refunded", scopes: "*" as const, platformAdmin: false, memberships: { [T]: "owner" as const } }
      const run = async (capability: string, input: any) => {
        const r: any = await invoke(c, owner, { capability, tenant: T, input, idempotency_key: `sales-summary-refunded-${++n}` }, { channel: "app" })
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
      const figures = async () => { const s = await run("reports.sales_summary", {}); return [s.completeness, s.revenue, s.refunded, s.net_revenue, s.by_day[0]?.revenue] }
      // Returned, not refunded: only what is still sold counts.
      expect(await figures()).toEqual(["complete", 4.995, 0, 4.995, 4.995])
      // Partly refunded: the refund brings the goods back into revenue only up to that amount.
      await run("payments.refund_record", { order_id: item.order_id, amount: 2, method: "cash_at_pickup", note: "Part refund" })
      expect(await figures()).toEqual(["complete", 6.995, 2, 4.995, 6.995])
      // Fully refunded: revenue is the original sale, the refund is subtracted once, net is what is kept.
      await run("payments.refund_record", { order_id: item.order_id, amount: 2.995, method: "cash_at_pickup", note: "Rest of one returned mug" })
      expect(await figures()).toEqual(["complete", 9.99, 4.995, 4.995, 9.99])
    })
  },
})
