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
  },
})
