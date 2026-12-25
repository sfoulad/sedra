import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, erpSyncStatus, retryFailedErpEvents, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { classifyResponse } from "../../src/lib/foulad/erp/client"

jest.setTimeout(240 * 1000)

/** An invoice ERP refuses for lack of stock is visible, blocks its payment, and posts once under the same event id after the stock is recorded. Fake ERP. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP negative_stock refusal", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const c = () => getContainer()

      it("is recoverable without a second posting", async () => {
        const r = await provisionTenant(c(), { handle: "erp-stock-synthetic", name: "erp-stock-synthetic" })
        const id = r.tenant.id
        await (c().resolve(TENANT_MODULE) as any).updateTenants({ id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        await ensureErpBusiness(c(), id, { booksStartAt: new Date(Date.now() - 864e5 * 90) })
        await setErpProvisioningState(c(), id, "ready")
        const invoice = { type: "order.invoiced", event_id: "ord_order_stock1:invoiced", order_id: "order_stock1", date: "2026-12-04", customer_id: "cus_test", customer_name: "Test Shopper", lines: [{ sku: "SYN-1", qty: 2, price: 5 }] }
        const payment = { type: "payment.captured", event_id: "pay_stock1:captured", order_id: "order_stock1", date: "2026-12-04", amount: 10, provider: "cash" }
        const enq = (event: any, dependsOn: string[]) => enqueueErpEvent(c(), { tenantId: id, type: event.type, eventId: event.event_id, sourceId: "order_stock1", event, actor: SYSTEM, dependsOn }, ON)
        await enq(invoice, [])
        await enq(payment, [invoice.event_id])

        let stocked = false
        const posted: string[] = []
        const send: Sender = async (_cfg, _business, req) => {
          const eventId = String(req.event.event_id)
          if (eventId === invoice.event_id && !stocked) return classifyResponse(422, { message: { ok: false, error: "rejected", code: "negative_stock", event_id: eventId } })
          posted.push(eventId)
          return { kind: "applied", document: `ACC-${posted.length}`, status: 200, duplicate: false }
        }
        const drain = async () => { for (let i = 0; i < 4; i++) await deliverDue(c(), { env: ON, config: CFG, send }) }
        const status = async () => ((await erpSyncStatus(c(), id, ON)) as any).outbox
        const rows = async () => (await (c().resolve(ERP_MODULE) as any).listErpOutboxEvents({ tenant_id: id })).filter((x: any) => [invoice.event_id, payment.event_id].includes(x.event_id))

        await drain()
        expect(posted).toEqual([])
        expect(await status()).toMatchObject({ dead_letter: 1, dead_negative_stock: 1, blocked_by_dead_letter: 1, applied: 0 })
        expect((await rows()).find((x: any) => x.event_id === invoice.event_id)?.last_error_reason).toBe("http_422:rejected:negative_stock")

        stocked = true
        expect((await retryFailedErpEvents(c(), id)).event_ids).toEqual([invoice.event_id])
        await drain()
        expect(posted).toEqual([invoice.event_id, payment.event_id])
        expect(await status()).toMatchObject({ dead_letter: 0, dead_negative_stock: 0, blocked_by_dead_letter: 0, applied: 2 })
        expect((await retryFailedErpEvents(c(), id)).requeued).toBe(0)
        await drain()
        expect(posted).toHaveLength(2)
      })
    })
  },
})
