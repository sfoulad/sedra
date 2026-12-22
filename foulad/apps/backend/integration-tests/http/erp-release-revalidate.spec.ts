import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { enqueueErpEvent, type ErpActor } from "../../src/lib/foulad/erp/outbox"
import { emitOrderCancelled, emitOrderInvoiced, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"

// SYNTHETIC data only (no provider, no real merchant). Test-local readiness: the ERP has not confirmed the amount-aware cancellation wire, so
// CANCEL_AMOUNT_WIRE_CONFIRMED stays false in the source. This spec only simulates "the ERP confirmed it" for the contract mirror, by a
// test-local view of that constant (the mock below). `__wireConfirmed = false` while the held cancellation is built (the real emitter
// then holds it, exactly as in production); `true` while the real releaseHeldEvents runs. Nothing else is stubbed: real tables, real emitters,
// real enqueue, real release.
jest.mock("../../src/lib/foulad/erp/cancel-correction", () => {
  const actual = jest.requireActual("../../src/lib/foulad/erp/cancel-correction")
  const view: any = { ...actual }
  Object.defineProperty(view, "CANCEL_AMOUNT_WIRE_CONFIRMED", { enumerable: true, get: () => (globalThis as any).__wireConfirmed ?? true })
  return view
})

jest.setTimeout(240 * 1000)
const HOLD = "erp_amount_cancel_unconfirmed"

/**
 * Release-time revalidation (real PostgreSQL): a held financial event is released only if its stored amount is still valid against the
 * invoice's CURRENT outstanding credit and the CURRENT filed VAT periods; otherwise it stays held with a clear reason and is never modified.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP release-time revalidation", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const t: Record<string, any> = {}
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const rows = async (filter: any = {}) => erp().listErpOutboxEvents(filter, { take: 200 })
      const byId = async (eventId: string) => (await rows({ event_id: eventId }))[0]
      const wire = (confirmed: boolean) => { (globalThis as any).__wireConfirmed = confirmed }
      const release = (tenantId: string, extra: any = {}) => releaseHeldEvents(c(), { tenantId, reasons: [HOLD], env: ON, ...extra })
      /** Everything about a row that must never change while it is blocked (all but meta.release_blocked). */
      const frozen = (r: any) => JSON.parse(JSON.stringify({ event_id: r.event_id, tenant_id: r.tenant_id, type: r.type, status: r.status, last_error_reason: r.last_error_reason, depends_on: r.depends_on, payload: r.payload, held_event: r.meta?.held_event, held: r.meta?.held }))

      beforeEach(async () => {
        wire(true)
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          await ensureErpBusiness(c(), r.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), r.tenant.id, "ready")
          return r
        }
        t.A = await mk("erp-revalidate-a")
        t.B = await mk("erp-revalidate-b")
      })
      afterAll(() => { delete (globalThis as any).__wireConfirmed })

      const realOrder = async (tenant: any) => {
        const { result: order } = await createOrderWorkflow(c()).run({
          input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 4.995, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }], shipping_methods: [{ name: "Standard", amount: 0.5, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }], metadata: { created_by: "user:user_erp_staff" } } as any,
        })
        return order as any
      }
      const capturedPayment = async (orderId: string, id: string, amount: number) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at)
                        values (?, 'bhd', ?, ?::jsonb, 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at)
                        values (?, ?, ?::jsonb, 'bhd', 'pp_system_default', '{}', ?, ?, now(), now(), now())`, [id, amount, raw, pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_erp_cashier', now(), now())`, [`capt_${id}`, amount, raw, id])
      }
      const refundRow = (paymentId: string, id: string, amount: number) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_erp_staff', 'succeeded', now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), paymentId])

      /** Invoice posted, a standalone refund of 2.000 credited, then the real emitter holds the remaining-credit cancellation. */
      const heldCancellation = async () => {
        const order = await realOrder(t.A)
        await emitOrderInvoiced(c(), order.id, null, ON)
        await capturedPayment(order.id, "pay_syn_1", 11.539)
        await refundRow("pay_syn_1", "refund_syn_1", 2)
        const [ref] = (await emitPaymentRefunded(c(), "pay_syn_1", null, ON)) as any[]
        expect(ref.status).toBe("created")
        expect(ref.row.payload.invoice_ref).toBeDefined()
        wire(false)   // the real emitter holds a partial cancellation while the ERP has not confirmed the fields
        const cancelled = (await emitOrderCancelled(c(), order.id, null, ON)) as any
        wire(true)
        expect(cancelled.status).toBe("created")
        expect(cancelled.row).toMatchObject({ status: "skipped", last_error_reason: HOLD, type: "order.cancelled" })
        expect(cancelled.row.meta.held_event.credit_amount).toBe("9.539")
        return { order, row: cancelled.row, eventId: cancelled.row.event_id as string }
      }
      /** A credit recorded AFTER the hold: the whole item is returned (value 10.989), an ordinary pending order.returned row. */
      const returnAfterHold = async (order: any, tenantId: string) => {
        const sku = order.items[0].variant_sku || order.items[0].variant_id || order.items[0].id
        const ev = { type: "order.returned", event_id: `ret_syn_${order.id}:returned`, order_id: order.id, date: "2026-12-22", lines: [{ sku, qty: 2 }] }
        const r = await enqueueErpEvent(c(), { tenantId, type: "order.returned", eventId: ev.event_id, sourceId: `ret_syn_${order.id}`, event: ev as any, dependsOn: [`ord_${order.id}:invoiced`], actor: SYSTEM }, ON) as any
        expect(r.row.status).toBe("pending")
      }

      it("unchanged state: the held cancellation is released exactly once, with its stored event", async () => {
        const { row, eventId } = await heldCancellation()
        const dry = await release(t.A.tenant.id, { dryRun: true })
        expect(dry).toMatchObject({ dry_run: true, released: 1, event_ids: [eventId] })
        expect(dry.by_reason[HOLD]).toMatchObject({ held: 1, released: 1, blocked_revalidation: 0 })
        expect((await byId(eventId)).status).toBe("skipped")   // a dry run changes nothing
        const out = await release(t.A.tenant.id)
        expect(out).toMatchObject({ released: 1, event_ids: [eventId] })
        const after = await byId(eventId)
        expect(after).toMatchObject({ status: "pending", last_error_reason: null })
        expect(after.payload).toEqual(row.meta.held_event)
        expect(after.depends_on).toEqual(row.depends_on)
        expect(await release(t.A.tenant.id)).toMatchObject({ released: 0 })
        expect(await rows({ event_id: eventId })).toHaveLength(1)
      })

      it("a credit recorded between hold and release: blocked credit_exceeds_outstanding, nothing modified, never released", async () => {
        const { order, eventId } = await heldCancellation()
        await returnAfterHold(order, t.A.tenant.id)
        const before = frozen(await byId(eventId))
        const dry = await release(t.A.tenant.id, { dryRun: true })
        expect(dry).toMatchObject({ released: 0 })
        expect(dry.by_reason[HOLD]).toMatchObject({ held: 1, released: 0, blocked_revalidation: 1 })
        expect(dry.blocked[0]).toMatchObject({ event_id: eventId })
        expect(dry.blocked[0].detail).toMatch(/^revalidate:credit_exceeds_outstanding/)
        expect(frozen(await byId(eventId))).toEqual(before)
        expect((await byId(eventId)).meta.release_blocked).toBeUndefined()   // a dry run writes nothing
        const out = await release(t.A.tenant.id)
        expect(out).toMatchObject({ released: 0 })
        const after = await byId(eventId)
        expect(frozen(after)).toEqual(before)   // payload, held_event, depends_on, event id, status and reason exactly as they were
        expect(after.meta.release_blocked).toMatchObject({ reason: "credit_exceeds_outstanding", stored: "9.539", outstanding: "0.000" })
        // Idempotent: a second attempt neither releases nor rewrites.
        expect(await release(t.A.tenant.id)).toMatchObject({ released: 0 })
        expect(frozen(await byId(eventId))).toEqual(before)
      })

      it("a credit that no longer applies (earlier refund dead-lettered): stored amount differs from the remaining credit now -> amount_changed, event untouched", async () => {
        const { eventId } = await heldCancellation()
        await pg().raw(`update foulad_erp_outbox set status = 'failed_permanent' where type = 'payment.refunded' and tenant_id = ?`, [t.A.tenant.id])
        const before = frozen(await byId(eventId))
        expect(await release(t.A.tenant.id)).toMatchObject({ released: 0 })
        const after = await byId(eventId)
        expect(frozen(after)).toEqual(before)
        expect(after.meta.release_blocked).toMatchObject({ reason: "amount_changed", stored: "9.539", outstanding: "11.539" })
      })

      it("a filed VAT period containing the event's date blocks it (closed_period); the payload is untouched", async () => {
        const { eventId } = await heldCancellation()
        const vat = { type: "vat.period_closed", event_id: "vat_syn_period_1", period_start: "2020-01-01", period_end: "2099-12-31", return_reference: "SYN-RET-1" }
        await enqueueErpEvent(c(), { tenantId: t.A.tenant.id, type: "vat.period_closed", eventId: vat.event_id, sourceId: "vat_syn_period_1", event: vat as any, actor: SYSTEM }, ON)
        const before = frozen(await byId(eventId))
        const out = await release(t.A.tenant.id)
        expect(out).toMatchObject({ released: 0 })
        expect(out.by_reason[HOLD]).toMatchObject({ blocked_revalidation: 1 })
        const after = await byId(eventId)
        expect(frozen(after)).toEqual(before)
        expect(after.meta.release_blocked).toMatchObject({ reason: "closed_period", period: { period_start: "2020-01-01", period_end: "2099-12-31" } })
      })

      it("concurrent releases of the same held event release it once", async () => {
        const { eventId } = await heldCancellation()
        const results = await Promise.all([release(t.A.tenant.id), release(t.A.tenant.id), release(t.A.tenant.id)])
        expect(results.reduce((n, r) => n + r.released, 0)).toBe(1)
        expect(await rows({ event_id: eventId })).toHaveLength(1)
        expect((await byId(eventId)).status).toBe("pending")
      })

      it("tenant isolation: another business's release never touches or blocks this business's held event", async () => {
        const { eventId } = await heldCancellation()
        const other = await release(t.B.tenant.id)
        expect(other).toMatchObject({ released: 0, event_ids: [] })
        expect((await byId(eventId)).status).toBe("skipped")
        expect(await release(t.A.tenant.id)).toMatchObject({ released: 1 })
      })
    })
  },
})
