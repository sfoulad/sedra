import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { enqueueErpEvent } from "../../src/lib/foulad/erp/outbox"
import { ensureErpBusiness } from "../../src/lib/foulad/erp/business"
import { emitOrderInvoiced, emitPaymentRefunded, emitPaymentReversed, rebuildUnbuilt } from "../../src/lib/foulad/erp/emit"
import { sweepMissingFacts } from "../../src/lib/foulad/erp/sweep"
import erpPaymentRefunded from "../../src/subscribers/erp-payment-refunded"

jest.setTimeout(240 * 1000)

/**
 * Offline payments on a real order, through the capability pipeline, on real Postgres: payments.record, payments.refund_record and
 * payments.reverse (idempotent replay, over-refund refused, concurrent refunds, reversal once, a partly refunded payment, tenant
 * isolation, exact BHD decimals), and the ERP fact of a reversal: exactly one `payment.reversed` outbox row per reversal and never a
 * `payment.refunded` one (sandbox only; no gateway is called, nothing is sent).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("offline payments: record, refund, reverse, and the payment.reversed ERP event", () => {
      const c = () => getContainer()
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const erp = () => c().resolve(ERP_MODULE) as any
      let A: any, B: any
      const owner = (id: string, tenant: string) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: "owner" as const } })
      let n = 0
      const run = (actor: any, tenant: string, capability: string, input: any, key?: string) =>
        invoke(c(), actor, { capability, tenant, input, idempotency_key: key ?? `it-rev-${++n}-${Date.now()}` }, { channel: "test" }) as Promise<any>
      // A new person per test: the pipeline rate-limits writes per actor.
      let seq = 0
      beforeEach(() => { seq += 1 })
      const ownerA = () => owner(`user_rev_a_${seq}`, A.tenant.id)
      const ownerB = () => owner(`user_rev_b_${seq}`, B.tenant.id)
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

      const mkOrder = async (t: any, total = 10) => {
        const [o] = await c().resolve(Modules.ORDER).createOrders([{
          email: "rev-customer@example.com", currency_code: "bhd", sales_channel_id: t.sales_channel_id, region_id: t.region_id, status: "pending",
          items: [{ title: "Reversal item", quantity: 1, unit_price: total }],
        } as any])
        return o.id as string
      }
      const pay = (order: string, amount: number, extra: any = {}) => run(ownerA(), A.tenant.id, "payments.record", { order_id: order, amount, method: "cash_at_pickup", ...extra })
      const balance = async (order: string, actor = ownerA(), tenant = () => A.tenant.id) => (await run(actor, tenant(), "payments.records.list", { order_id: order })).data.balance
      const records = async (order: string) => (await run(ownerA(), A.tenant.id, "payments.records.list", { order_id: order })).data.records as any[]
      const outbox = (filter: any) => erp().listErpOutboxEvents({ tenant_id: A.tenant.id, ...filter }, { take: 100 }) as Promise<any[]>
      const reversedRows = (order: string) => pg().raw(`select event_id, payload, status, depends_on from foulad_erp_outbox where type = 'payment.reversed' and payload->>'order_id' = ? and deleted_at is null`, [order]).then((r: any) => r.rows)
      const refundedRows = (order: string) => pg().raw(`select event_id, status, last_error_reason from foulad_erp_outbox where type = 'payment.refunded' and payload->>'order_id' = ? and deleted_at is null`, [order]).then((r: any) => r.rows)
      const reason = (r: any) => r.error?.details?.reason

      beforeAll(async () => {
        // The offline payment provider (inside the payment module) resolves other Sedra modules from the application container.
        setRootContainer(c())
        const s = Date.now()
        A = await provisionTenant(c(), { handle: `revA${s}`, name: "Reversal A" })
        B = await provisionTenant(c(), { handle: `revB${s}`, name: "Reversal B" })
        // A is a synthetic business with an ERP ledger that started yesterday (so none of its facts is pre-ledger); B has none.
        await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: A.tenant.id, settings: { ...(A.tenant.settings ?? {}), test_business: true } })
        await ensureErpBusiness(c(), A.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
      })

      /* ------------------------------------------------------------------ payments.record */

      it("records a payment on a real order with exact BHD decimals and refuses a fourth decimal", async () => {
        const order = await mkOrder(A)
        const r1 = await pay(order, 0.1)
        const r2 = await pay(order, 0.2, { allow_duplicate: true })
        expect([r1.ok, r2.ok]).toEqual([true, true])
        const b = await balance(order)
        expect(b).toMatchObject({ currency_code: "bhd", total: 10, paid: 0.3, outstanding: 9.7 })
        const { rows } = await pg().raw(`select amount::text as amount from foulad_payment_record where target_id = ? order by created_at`, [order])
        expect(rows.map((x: any) => Number(x.amount))).toEqual([0.1, 0.2])
        const bad = await pay(order, 1.2345)
        expect(bad).toMatchObject({ ok: false, error: { code: "invalid_input" } })
        expect(reason(bad)).toBe("too_many_decimals")
        const over = await pay(order, 9.701)
        expect(reason(over)).toBe("exceeds_outstanding")
      })

      it("replays a recorded payment by its idempotency key: one record, also when the two calls race", async () => {
        const order = await mkOrder(A)
        const first = await pay(order, 2, undefined)
        expect(first.ok).toBe(true)
        const key = `it-rev-replay-${Date.now()}`
        const k1 = await run(ownerA(), A.tenant.id, "payments.record", { order_id: order, amount: 1, method: "bank_transfer" }, key)
        const k2 = await run(ownerA(), A.tenant.id, "payments.record", { order_id: order, amount: 1, method: "bank_transfer" }, key)
        expect(k1.ok).toBe(true)
        expect(k2).toMatchObject({ ok: true, status: "replayed" })
        const raced = `it-rev-race-${Date.now()}`
        const race = await Promise.all([1, 2, 3].map(() => run(ownerA(), A.tenant.id, "payments.record", { order_id: order, amount: 0.5, method: "cash_in_store" }, raced)))
        // The loser of a same-key race may see the pipeline's own idempotency-record collision; the money effect is still one record.
        expect(race.filter((x) => x.ok).length).toBeGreaterThanOrEqual(1)
        const viaKey = (await records(order)).filter((x) => x.kind === "payment" && x.method === "cash_in_store")
        expect(viaKey).toHaveLength(1)
        expect((await records(order)).filter((x) => x.kind === "payment" && x.method === "bank_transfer")).toHaveLength(1)
      })

      /* ------------------------------------------------------------------ payments.refund_record */

      it("refuses an over-refund with exceeds_refundable and changes nothing", async () => {
        const order = await mkOrder(A)
        expect((await pay(order, 10)).ok).toBe(true)
        const over = await run(ownerA(), A.tenant.id, "payments.refund_record", { order_id: order, amount: 10.001, method: "cash_at_pickup", note: "Too much" })
        expect(over).toMatchObject({ ok: false, error: { code: "conflict" } })
        expect(reason(over)).toBe("exceeds_refundable")
        expect((await records(order)).filter((x) => x.kind === "refund")).toHaveLength(0)
        const ok = await run(ownerA(), A.tenant.id, "payments.refund_record", { order_id: order, amount: 10, method: "cash_at_pickup", note: "Whole amount back" })
        expect(ok.ok).toBe(true)
        expect(reason(await run(ownerA(), A.tenant.id, "payments.refund_record", { order_id: order, amount: 0.001, method: "cash_at_pickup", note: "Nothing left" }))).toBe("exceeds_refundable")
      })

      it("concurrent refunds on a 10.000 payment: only those within the limit succeed", async () => {
        const order = await mkOrder(A)
        expect((await pay(order, 10)).ok).toBe(true)
        const results = await Promise.all([1, 2, 3, 4, 5].map((i) => run(ownerA(), A.tenant.id, "payments.refund_record", { order_id: order, amount: 3, method: "cash_at_pickup", note: `Concurrent refund ${i}` })))
        expect(results.filter((x) => x.ok)).toHaveLength(3)
        const failed = results.filter((x) => !x.ok)
        expect(failed).toHaveLength(2)
        expect(failed.map(reason)).toEqual(["exceeds_refundable", "exceeds_refundable"])
        const refunds = (await records(order)).filter((x) => x.kind === "refund")
        expect(refunds).toHaveLength(3)
        expect(refunds.reduce((s, x) => s + x.amount, 0)).toBe(9)
        const { rows } = await pg().raw(
          `select coalesce(sum(r.amount), 0)::text as refunded from refund r join payment p on p.id = r.payment_id join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id where opc.order_id = ? and r.deleted_at is null`, [order])
        expect(Number(rows[0].refunded)).toBe(9)
      })

      /* ------------------------------------------------------------------ payments.reverse */

      it("reverses a payment once: the balance is owed again, the order value is unchanged, a second reversal says already_reversed", async () => {
        const order = await mkOrder(A)
        const rec = await pay(order, 4.995)
        expect(rec.ok).toBe(true)
        const id = rec.data.record.id
        const rev = await run(ownerA(), A.tenant.id, "payments.reverse", { record_id: id, reason: "Recorded on the wrong order" })
        expect(rev.ok).toBe(true)
        expect(rev.data.reversal).toMatchObject({ kind: "reversal", amount: 4.995, reverses_id: id })
        expect(rev.data.balance).toMatchObject({ total: 10, paid: 0, outstanding: 10 })
        const again = await run(ownerA(), A.tenant.id, "payments.reverse", { record_id: id, reason: "Second try" })
        expect(again).toMatchObject({ ok: false, error: { code: "conflict" } })
        expect(reason(again)).toBe("already_reversed")
        expect((await records(order)).filter((x) => x.kind === "reversal")).toHaveLength(1)
        const concurrent = await mkOrder(A)
        const idc = (await pay(concurrent, 6)).data.record.id
        const two = await Promise.all([1, 2].map((i) => run(ownerA(), A.tenant.id, "payments.reverse", { record_id: idc, reason: `Racing reversal ${i}` })))
        expect(two.filter((x) => x.ok)).toHaveLength(1)
        expect(two.filter((x) => !x.ok).map(reason)).toEqual(["already_reversed"])
      })

      it("a reversal that is not a recorded payment is refused (a refund record cannot be reversed)", async () => {
        const order = await mkOrder(A)
        await pay(order, 5)
        const ref = await run(ownerA(), A.tenant.id, "payments.refund_record", { order_id: order, amount: 1, method: "cash_at_pickup", note: "Part back" })
        const r = await run(ownerA(), A.tenant.id, "payments.reverse", { record_id: ref.data.record.id, reason: "Not a payment" })
        expect(reason(r)).toBe("not_a_payment")
      })

      it("a partly refunded payment cannot be reversed, and nothing is written or emitted", async () => {
        const order = await mkOrder(A)
        const id = (await pay(order, 10)).data.record.id
        expect((await run(ownerA(), A.tenant.id, "payments.refund_record", { order_id: order, amount: 4, method: "cash_at_pickup", note: "Part back" })).ok).toBe(true)
        const before = (await records(order)).length
        const r = await run(ownerA(), A.tenant.id, "payments.reverse", { record_id: id, reason: "Reverse after a refund" })
        expect(r.ok).toBe(false)
        // reversePayment checks the refundable remainder itself (before any refund is made) and refuses with a shaped conflict.
        expect(r.error).toMatchObject({ code: "conflict" })
        expect(reason(r)).toBe("exceeds_refundable")
        expect((await records(order)).length).toBe(before)
        expect((await records(order)).find((x) => x.id === id).reversed).toBeNull()
        await sleep(300)
        expect(await reversedRows(order)).toHaveLength(0)
      })

      it("tenant isolation: another business can neither reverse, refund nor see this business's payments", async () => {
        const order = await mkOrder(A)
        const id = (await pay(order, 5)).data.record.id
        const rev = await run(ownerB(), B.tenant.id, "payments.reverse", { record_id: id, reason: "Not my payment" })
        expect(rev).toMatchObject({ ok: false, error: { code: "not_found" } })
        const ref = await run(ownerB(), B.tenant.id, "payments.refund_record", { order_id: order, amount: 1, method: "cash_at_pickup", note: "Not my order" })
        expect(ref).toMatchObject({ ok: false, error: { code: "not_found" } })
        const rec = await run(ownerB(), B.tenant.id, "payments.record", { order_id: order, amount: 1, method: "cash_at_pickup" })
        expect(rec).toMatchObject({ ok: false, error: { code: "not_found" } })
        const list = await run(ownerB(), B.tenant.id, "payments.records.list", {})
        expect(list.data.records.map((x: any) => x.id)).not.toContain(id)
        expect((await records(order)).filter((x) => x.kind === "reversal")).toHaveLength(0)
        expect(await reversedRows(order)).toHaveLength(0)
      })

      /* ------------------------------------------------------------------ payment.reversed (ERP event) */

      it("a reversal enqueues exactly one payment.reversed (exact decimal, deterministic id) and never payment.refunded", async () => {
        const order = await mkOrder(A)
        const rec = await pay(order, 4.995)
        const rev = await run(ownerA(), A.tenant.id, "payments.reverse", { record_id: rec.data.record.id, reason: "Recorded on the wrong order" })
        expect(rev.ok).toBe(true)
        const reversalId = rev.data.reversal.id as string
        const payId = rev.data.reversal.medusa.payment_id as string
        const originalId = rec.data.record.id as string
        const rows = await reversedRows(order)
        expect(rows).toHaveLength(1)
        expect(rows[0].event_id).toBe(`rev_${reversalId}:reversed`)
        expect(rows[0].status).toBe("pending")
        expect(rows[0].payload).toEqual({
          type: "payment.reversed", event_id: `rev_${reversalId}:reversed`, order_id: order, payment_id: originalId, original_event_id: `pay_${payId}:captured`, reversal_reference: reversalId,
          amount: "4.995", currency: "BHD", date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), reason: "Recorded on the wrong order", authorized_by_role: "owner",
        })
        // It waits for the receipt it reverses only (the invoice precedes the receipt), never for a credit note.
        expect(rows[0].depends_on).toEqual([`pay_${payId}:captured`])
        // The refund row Medusa wrote for the reversal never becomes payment.refunded: not by the subscriber, the emitter, the rebuild or the sweep.
        await sleep(1500)
        await erpPaymentRefunded({ event: { name: "payment.refunded", data: { id: payId }, metadata: {} } as any, container: c() } as any)
        expect(await emitPaymentRefunded(c(), payId, null)).toEqual([])
        await sweepMissingFacts(c(), { skipMaster: true })
        expect(await refundedRows(order)).toHaveLength(0)
        // Replaying the same reversal (emitter, rebuild, sweep) never makes a second event.
        const replay = await emitPaymentReversed(c(), reversalId, null)
        expect(replay.status).toBe("exists")
        await rebuildUnbuilt(c(), { type: "payment.reversed", source_id: reversalId, correlation_id: null })
        await sweepMissingFacts(c(), { skipMaster: true })
        expect(await reversedRows(order)).toHaveLength(1)
        // Immutable: enqueueing the same event id again with different content returns the existing row and changes nothing.
        const changed = await enqueueErpEvent(c(), { tenantId: A.tenant.id, type: "payment.reversed", eventId: `rev_${reversalId}:reversed`, sourceId: reversalId, event: { ...rows[0].payload, amount: "1.000", reason: "Changed" }, actor: { type: "system", id: null, correlation_id: null } })
        expect(changed.status).toBe("exists")
        const after = await reversedRows(order)
        expect(after).toHaveLength(1)
        expect(after[0].payload).toEqual(rows[0].payload)
        // Concurrent retries of the same reversal still make one row.
        await Promise.all([1, 2, 3].map(() => emitPaymentReversed(c(), reversalId, null)))
        expect(await reversedRows(order)).toHaveLength(1)
      })

      it("a rejected reversal and a second reversal add no event, and a refund record still becomes payment.refunded", async () => {
        const order = await mkOrder(A)
        const id = (await pay(order, 5)).data.record.id
        expect((await run(ownerA(), A.tenant.id, "payments.reverse", { record_id: id, reason: "Mistaken receipt" })).ok).toBe(true)
        expect(reason(await run(ownerA(), A.tenant.id, "payments.reverse", { record_id: id, reason: "Mistaken receipt again" }))).toBe("already_reversed")
        expect(await reversedRows(order)).toHaveLength(1)
        // A genuine refund of money received is not a reversal: it keeps its payment.refunded event (credit note chain unchanged).
        const order2 = await mkOrder(A)
        await pay(order2, 5)
        const ref = await run(ownerA(), A.tenant.id, "payments.refund_record", { order_id: order2, amount: 2, method: "cash_at_pickup", note: "Customer returned an item" })
        expect(ref.ok).toBe(true)
        await sleep(1500)
        // The standalone path is gated OFF by default (ERP main still requires external_refund): the row is held, never pending.
        // The refund is split over the ORIGINAL invoice as recorded (owner decision 2026-12-22): the order is invoiced first.
        await emitOrderInvoiced(c(), order2, null)
        await emitPaymentRefunded(c(), ref.data.record.medusa.payment_id, null)
        expect((await refundedRows(order2)).map((r: any) => [r.status, r.last_error_reason])).toEqual([["held", "erp_not_deployed"]])
        const ON = { ...process.env, SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
        await emitPaymentRefunded(c(), ref.data.record.medusa.payment_id, null, ON)
        const refunded = await refundedRows(order2)
        expect(refunded).toHaveLength(1)
        const { rows: medusaRefund } = await pg().raw(`select id from refund where payment_id = ? and deleted_at is null`, [ref.data.record.medusa.payment_id])
        expect(medusaRefund).toHaveLength(1)
        expect(refunded[0].event_id).toBe(`ref_${medusaRefund[0].id}:refunded`)
        // A standalone offline refund (no return, cancellation or reversal) carries the pair ERP needs for the credit note: invoice_ref and
        // exact tax_lines (explicit [] here: the order has no tax data), and no external_refund. Replay keeps the one stored row.
        const [stored] = await outbox({ event_id: refunded[0].event_id })
        expect(Object.keys(stored.payload).sort()).toEqual(["amount", "date", "event_id", "invoice_ref", "order_id", "tax_lines", "type"])
        expect(stored.payload).toMatchObject({ invoice_ref: `ord_${order2}:invoiced`, tax_lines: [], amount: 2 })
        await emitPaymentRefunded(c(), ref.data.record.medusa.payment_id, null, ON)
        expect(await refundedRows(order2)).toHaveLength(1)
        expect(await reversedRows(order2)).toHaveLength(0)
      })

      it("with the ERP sync switched off a reversal still works and writes no ERP row; another business gets none either", async () => {
        const saved = process.env.SEDRA_DISABLE_ERP_SYNC
        process.env.SEDRA_DISABLE_ERP_SYNC = "1"
        try {
          const order = await mkOrder(A)
          const id = (await pay(order, 3)).data.record.id
          expect((await run(ownerA(), A.tenant.id, "payments.reverse", { record_id: id, reason: "Mistaken receipt" })).ok).toBe(true)
          expect(await reversedRows(order)).toHaveLength(0)
          expect(await refundedRows(order)).toHaveLength(0)
        } finally {
          if (saved === undefined) delete process.env.SEDRA_DISABLE_ERP_SYNC
          else process.env.SEDRA_DISABLE_ERP_SYNC = saved
        }
        // B is not a test business and has no ledger: not eligible, nothing written.
        const orderB = await mkOrder(B)
        const idB = (await run(ownerB(), B.tenant.id, "payments.record", { order_id: orderB, amount: 3, method: "cash_at_pickup" })).data.record.id
        expect((await run(ownerB(), B.tenant.id, "payments.reverse", { record_id: idB, reason: "Mistaken receipt" })).ok).toBe(true)
        expect(await outbox({ tenant_id: B.tenant.id })).toHaveLength(0)
      })
    })
  },
})
