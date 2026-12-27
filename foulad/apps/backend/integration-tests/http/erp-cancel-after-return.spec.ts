import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { beginReceiveReturnWorkflow, beginReturnOrderWorkflow, confirmReturnReceiveWorkflow, confirmReturnRequestWorkflow, createOrderWorkflow, receiveItemReturnRequestWorkflow, requestItemReturnWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderCancelled, emitOrderInvoiced, emitOrderReturned } from "../../src/lib/foulad/erp/emit"
import { revalidateForRelease } from "../../src/lib/foulad/erp/release-revalidate"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(480 * 1000)

/**
 * A cancellation after a received return credits exactly what is left. Medusa reduces a line's totals by the units received back, and the
 * correction also subtracts the return: both on the reduced order took the return off twice. Real PostgreSQL, SYNTHETIC business and orders.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("cancellation after a received return (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let t: any

      beforeAll(() => setRootContainer(getContainer()))

      it("2 x 5.000 + 10% VAT, one unit returned: the cancellation credits 5.500, and release still accepts it", async () => {
        t = await provisionTenant(c(), { handle: "erp-cancel-ret", name: "erp-cancel-ret" })
        const tenantId = t.tenant.id
        const tenants: any = c().resolve(TENANT_MODULE)
        await tenants.updateTenants({ id: tenantId, settings: { ...(t.tenant.settings ?? {}), test_business: true } })
        await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 10 * 864e5) })
        await setErpProvisioningState(c(), tenantId, "ready")
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: t.region_id, sales_channel_id: t.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 5, tax_lines: [{ code: "BH-VAT", description: "VAT", rate: 10 }] }] } as any })
        const o: any = result
        const item = o.items[0].id
        const raw = JSON.stringify({ value: "2", precision: 20 })
        await pg().raw(`update order_item set fulfilled_quantity = 2, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = 2, raw_shipped_quantity = ?::jsonb, delivered_quantity = 2, raw_delivered_quantity = ?::jsonb where item_id = ?`, [raw, raw, raw, item])
        await emitOrderInvoiced(c(), o.id, null, ON)

        const { rows: [loc] } = await pg().raw("select id from stock_location where deleted_at is null limit 1")
        await beginReturnOrderWorkflow(c()).run({ input: { order_id: o.id, location_id: loc.id } as any })
        const { rows: [ret] } = await pg().raw(`select id from "return" where order_id = ?`, [o.id])
        await requestItemReturnWorkflow(c()).run({ input: { return_id: ret.id, items: [{ id: item, quantity: 1 }] } })
        await confirmReturnRequestWorkflow(c()).run({ input: { return_id: ret.id } })
        await beginReceiveReturnWorkflow(c()).run({ input: { return_id: ret.id } })
        await receiveItemReturnRequestWorkflow(c()).run({ input: { return_id: ret.id, items: [{ id: item, quantity: 1 }] } })
        await confirmReturnReceiveWorkflow(c()).run({ input: { return_id: ret.id } })
        await emitOrderReturned(c(), o.id, ret.id, null, ON)

        await emitOrderCancelled(c(), o.id, null, ON)
        const { rows: [row] } = await pg().raw("select status, payload from foulad_erp_outbox where event_id = ?", [`ord_${o.id}:cancelled`])
        expect(row.payload.credit_amount).toBe("5.500")
        expect(await revalidateForRelease(c(), tenantId, row.payload)).toMatchObject({ ok: true })
      })
    })
  },
})
