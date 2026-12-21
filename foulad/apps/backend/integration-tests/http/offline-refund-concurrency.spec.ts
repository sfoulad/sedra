import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { getCapability } from "../../src/lib/foulad/registry"
import { recordRefund, reversePayment, OFFLINE_PROVIDER_ID } from "../../src/lib/foulad/offline-payments"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/**
 * Offline refunds (payments.refund_record / recordRefund) and payment reversals on real Postgres: the same exact minor-unit
 * check and the same per-payment advisory lock as orders.refund, so offline-versus-offline and offline-versus-online
 * refunds of one payment cannot together pass what was captured, and a held lock ends in a retryable refund_in_progress.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("offline refund exactness and concurrency", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let biz: any
      let n = 0

      // An order whose payment captured 5.000 BHD, optionally with an earlier refund.
      const paidOrder = async (alreadyRefunded = 0) => {
        n += 1
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: biz.region_id, sales_channel_id: biz.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 5 }] } as any })
        const order: any = result
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: 5 }])
        await link.create({ [Modules.ORDER]: { order_id: order.id }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = (v: number) => JSON.stringify({ value: String(v), precision: 20 })
        const id = `pay_oc${n}`
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', 5, ?::jsonb, '${OFFLINE_PROVIDER_ID}', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_oc${n}`, raw(5), pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, 5, ?::jsonb, 'bhd', '${OFFLINE_PROVIDER_ID}', '{}', ?, ?, now(), now(), now())`, [id, raw(5), pc.id, `payses_oc${n}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, 5, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_oc${n}`, raw(5), id])
        if (alreadyRefunded > 0) {
          await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', 'succeeded', now(), now())`, [`refund_oc${n}`, alreadyRefunded, raw(alreadyRefunded), id])
        }
        return { orderId: order.id as string, paymentId: id }
      }

      const owner = () => ({ type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [biz.tenant.id]: "owner" as const } })
      const ctx = (): any => ({ container: c(), actor: owner(), tenantId: biz.tenant.id, channel: "app", requestId: `req_oc${++n}`, idempotencyKey: `idem-oc-${n}`, approvedExecution: null })
      const offlineRefund = (orderId: string, amount: number) => recordRefund(ctx(), { target: { type: "order", id: orderId }, amount, method: "cash_in_store", note: "cash returned" })
      const onlineRefund = (orderId: string, amount: number) => (getCapability("orders.refund") as any).handler(ctx(), { order_id: orderId, amount })
      const refundedTotal = async (paymentId: string) => {
        const { rows } = await pg().raw(`select coalesce(sum(amount), 0)::text as total from refund where payment_id = ? and deleted_at is null`, [paymentId])
        return Number(rows[0].total)
      }
      const oneWinner = (results: PromiseSettledResult<any>[], reasons: string[]) => {
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
        expect(refused).toHaveLength(1)
        expect(reasons).toContain(refused[0].reason?.details?.reason)
      }

      beforeEach(async () => {
        biz = await provisionTenant(c(), { handle: `offline-refund-it-${Date.now()}`, name: "Offline Refund IT" })
      })

      it("an offline refund 0.001 BHD above what is left is refused and nothing is refunded", async () => {
        const { orderId, paymentId } = await paidOrder(2.5)
        await expect(offlineRefund(orderId, 2.501)).rejects.toMatchObject({ code: "conflict", details: { reason: "exceeds_refundable" } })
        expect(await refundedTotal(paymentId)).toBe(2.5)
        await offlineRefund(orderId, 2.5)
        expect(await refundedTotal(paymentId)).toBe(5)
      })

      it("offline versus offline past the captured amount by 0.001 BHD: exactly one succeeds", async () => {
        const { orderId, paymentId } = await paidOrder()
        const results = await Promise.allSettled([offlineRefund(orderId, 2.501), offlineRefund(orderId, 2.5)])
        oneWinner(results, ["exceeds_refundable"])
        expect(await refundedTotal(paymentId)).toBeLessThanOrEqual(5)
      })

      it("offline versus offline for exactly what is left: exactly one succeeds and the total equals the captured amount", async () => {
        const { orderId, paymentId } = await paidOrder(2.5)
        const results = await Promise.allSettled([offlineRefund(orderId, 2.5), offlineRefund(orderId, 2.5)])
        oneWinner(results, ["exceeds_refundable"])
        expect(await refundedTotal(paymentId)).toBe(5)
      })

      it("offline versus online (orders.refund) past the captured amount by 0.001 BHD: exactly one succeeds", async () => {
        const { orderId, paymentId } = await paidOrder()
        const results = await Promise.allSettled([offlineRefund(orderId, 2.501), onlineRefund(orderId, 2.5)])
        oneWinner(results, ["exceeds_refundable", "refund_exceeds_remaining"])
        expect(await refundedTotal(paymentId)).toBeLessThanOrEqual(5)
      })

      it("online versus offline for exactly what is left: exactly one succeeds and the total equals the captured amount", async () => {
        const { orderId, paymentId } = await paidOrder(2.5)
        const results = await Promise.allSettled([onlineRefund(orderId, 2.5), offlineRefund(orderId, 2.5)])
        oneWinner(results, ["exceeds_refundable", "refund_exceeds_remaining"])
        expect(await refundedTotal(paymentId)).toBe(5)
      })

      // An order whose payment captured 5.000 BHD, of which 2.500 BHD was recorded offline as a ledger record that can be reversed.
      // The competing refunds below add up to 0.001 BHD more than the payment holds, the band Medusa's own guard lets through.
      const recordedOrder = async () => {
        const { orderId, paymentId } = await paidOrder()
        const row = await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentRecords({
          tenant_id: biz.tenant.id, target_type: "order", target_id: orderId, kind: "payment", method: "cash_in_store", amount: 2.5, currency_code: "bhd",
          received_at: new Date(), note: "paid in cash", source: "manual", recorded_by: "user_it_owner", medusa_payment_id: paymentId, medusa_capture_id: `capt_oc${n}`,
        })
        return { orderId, recordId: row.id as string, paymentId }
      }
      const reverse = (recordId: string) => reversePayment(ctx(), recordId, "recorded by mistake")

      it("payments.reverse versus payments.reverse of one record: exactly one succeeds and the payment is refunded once", async () => {
        const { recordId, paymentId } = await recordedOrder()
        const results = await Promise.allSettled([reverse(recordId), reverse(recordId)])
        oneWinner(results, ["already_reversed", "exceeds_refundable"])
        expect(await refundedTotal(paymentId)).toBe(2.5)
      })

      it("payments.reverse versus payments.refund_record past the captured amount by 0.001 BHD: exactly one succeeds", async () => {
        const { orderId, recordId, paymentId } = await recordedOrder()
        const results = await Promise.allSettled([reverse(recordId), offlineRefund(orderId, 2.501)])
        oneWinner(results, ["exceeds_refundable"])
        expect(await refundedTotal(paymentId)).toBeLessThanOrEqual(5)
      })

      it("payments.reverse versus orders.refund past the captured amount by 0.001 BHD: exactly one succeeds", async () => {
        const { orderId, recordId, paymentId } = await recordedOrder()
        const results = await Promise.allSettled([reverse(recordId), onlineRefund(orderId, 2.501)])
        oneWinner(results, ["exceeds_refundable", "refund_exceeds_remaining"])
        expect(await refundedTotal(paymentId)).toBeLessThanOrEqual(5)
      })

      it("a held lock ends in a retryable 409 refund_in_progress for both paths, and nothing is refunded; a retry then succeeds", async () => {
        const { orderId, paymentId } = await paidOrder()
        let release!: () => void
        const held = new Promise<void>((r) => { release = r })
        let locked!: () => void
        const gotLock = new Promise<void>((r) => { locked = r })
        const holder = pg().transaction(async (trx: any) => {
          await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:refund:${paymentId}`])
          locked()
          await held
        })
        await gotLock
        const started = Date.now()
        try {
          const results = await Promise.allSettled([offlineRefund(orderId, 1), onlineRefund(orderId, 1)])
          expect(Date.now() - started).toBeLessThan(15000)
          for (const r of results) {
            expect(r.status).toBe("rejected")
            expect((r as PromiseRejectedResult).reason).toMatchObject({ code: "conflict", status: 409, details: { reason: "refund_in_progress", retryable: true } })
          }
          expect(await refundedTotal(paymentId)).toBe(0)
        } finally {
          release()
        }
        await holder
        await offlineRefund(orderId, 1)
        expect(await refundedTotal(paymentId)).toBe(1)
      })

      it("payments.reverse takes the same per-payment lock: a held lock ends in a retryable 409 refund_in_progress, nothing is refunded; a retry then succeeds", async () => {
        const { recordId, paymentId } = await recordedOrder()
        let release!: () => void
        const held = new Promise<void>((r) => { release = r })
        let locked!: () => void
        const gotLock = new Promise<void>((r) => { locked = r })
        const holder = pg().transaction(async (trx: any) => {
          await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:refund:${paymentId}`])
          locked()
          await held
        })
        await gotLock
        try {
          await expect(reverse(recordId)).rejects.toMatchObject({ code: "conflict", status: 409, details: { reason: "refund_in_progress", retryable: true } })
          expect(await refundedTotal(paymentId)).toBe(0)
        } finally {
          release()
        }
        await holder
        await reverse(recordId)
        expect(await refundedTotal(paymentId)).toBe(2.5)
      })
    })
  },
})
