import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { cancelBooking, moveBookingUnderLock } from "../../src/lib/foulad/booking/engine"
import { recordPayment, recordRefund, reversePayment } from "../../src/lib/foulad/offline-payments"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/**
 * Booking cancellation and mixed-payment refunds on real Postgres (release conditions R1 and R2 of the refund path):
 *  - two concurrent cancellations refund once (the second is refused before any money moves);
 *  - every writer of a reservation's paid amount (recordPayment, recordRefund, cancelBooking) takes the same advisory
 *    booking key, so a held key ends each of them in a retryable 409 refund_in_progress with nothing changed;
 *  - a booking paid partly through a gateway and partly offline cannot refund more than the gateway captured: the
 *    cancellation is refused with refund_exceeds_remaining, nothing moves, and it succeeds after the offline part is
 *    given back with a refund record.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("booking cancellation and mixed-payment refund concurrency", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let biz: any
      let n = 0
      const raw = (v: number) => JSON.stringify({ value: String(v), precision: 20 })

      // A confirmed booking (price 10 BHD) whose gateway deposit of 5 BHD is captured on a payment of its collection.
      // `offline` adds 5 BHD received in cash (ledger record), so paid_amount is 10 = 5 gateway + 5 offline.
      const booking = async (o: { offline?: number; policy?: any; startsInHours?: number } = {}) => {
        n += 1
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: 5 }])
        const paymentId = `pay_bk${n}`
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', 5, ?::jsonb, 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_bk${n}`, raw(5), pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, 5, ?::jsonb, 'bhd', 'pp_system_default', '{}', ?, ?, now(), now(), now())`, [paymentId, raw(5), pc.id, `payses_bk${n}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, 5, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_bk${n}`, raw(5), paymentId])
        const at = new Date(Date.now() + (o.startsInHours ?? 72) * 3_600_000)
        const offline = o.offline ?? 0
        const paid = 5 + offline
        const bk = await (c().resolve(BOOKING_MODULE) as any).createBookings({
          tenant_id: biz.tenant.id, reference: `BK-IT-${Date.now()}-${n}`, location_id: "loc_it", service_id: "svc_it", guest: { name: "Guest", email: "guest@sedra-it.invalid" },
          starts_at: at, ends_at: at, block_starts_at: at, block_ends_at: at, status: "confirmed", price: 10, currency_code: "bhd", deposit_amount: 5, paid_amount: paid,
          payment_mode: "deposit", payment_status: paid >= 10 ? "paid" : "deposit_paid", payment_collection_id: pc.id, policy_snapshot: o.policy ?? {},
        })
        if (offline > 0) {
          await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentRecords({
            tenant_id: biz.tenant.id, target_type: "booking", target_id: bk.id, kind: "payment", method: "cash_in_store", amount: offline, currency_code: "bhd",
            received_at: new Date(), note: "cash at the desk", source: "manual", recorded_by: "user_it_owner",
          })
        }
        return { bookingId: bk.id as string, paymentId }
      }

      const owner = () => ({ type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [biz.tenant.id]: "owner" as const } })
      const ctx = (): any => ({ container: c(), actor: owner(), tenantId: biz.tenant.id, channel: "app", requestId: `req_bk${++n}`, idempotencyKey: `idem-bk-${n}`, approvedExecution: null })
      const cancel = (id: string) => cancelBooking({ container: c(), tenantId: biz.tenant.id } as any, id, "user_it_owner", { byMerchant: false, reason: "test" })
      const cash = (id: string, amount: number) => recordPayment(ctx(), { target: { type: "booking", id }, amount, method: "cash_in_store", reference: `ref-${++n}`, allow_duplicate: true })
      const cashBack = (id: string, amount: number) => recordRefund(ctx(), { target: { type: "booking", id }, amount, method: "cash_in_store", note: "cash returned" })
      const refunds = async (paymentId: string) => {
        const { rows } = await pg().raw(`select id, amount::text as amount, idempotency_key from refund where payment_id = ? and deleted_at is null`, [paymentId])
        return rows as Array<{ id: string; amount: string; idempotency_key: string | null }>
      }
      const refundedTotal = async (paymentId: string) => (await refunds(paymentId)).reduce((t, r) => t + Number(r.amount), 0)
      const row = async (id: string) => (await pg().raw(`select status, paid_amount::text as paid from foulad_booking where id = ?`, [id])).rows[0]
      const holdKey = (key: string) => {
        let release!: () => void
        const held = new Promise<void>((r) => { release = r })
        let locked!: () => void
        const gotLock = new Promise<void>((r) => { locked = r })
        const holder = pg().transaction(async (trx: any) => {
          await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [key])
          locked()
          await held
        })
        return { ready: gotLock, release: async () => { release(); await holder } }
      }

      beforeEach(async () => {
        biz = await provisionTenant(c(), { handle: `booking-refund-it-${Date.now()}`, name: "Booking Refund IT" })
      })

      it("two concurrent cancellations with a fee (paid 5, fee 2): the refund of 3 happens once and the second is refused", async () => {
        const { bookingId, paymentId } = await booking({ startsInHours: 1, policy: { cancellation: { free_until_hours: 24, fee_type: "fixed", fee_value: 2 } } })
        const results = await Promise.allSettled([cancel(bookingId), cancel(bookingId)])
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        const refused = results.find((r): r is PromiseRejectedResult => r.status === "rejected")!
        expect(refused.reason?.details?.reason).toBe("booking_not_cancellable")
        const list = await refunds(paymentId)
        expect(list).toHaveLength(1)
        expect(Number(list[0].amount)).toBe(3)
        expect(list[0].idempotency_key).toBe(`booking-cancel:${bookingId}`)
        expect((await row(bookingId)).status).toBe("cancelled")
      })

      it("a retried cancellation after the refund committed does not refund again", async () => {
        const { bookingId, paymentId } = await booking()
        await cancel(bookingId)
        await expect(cancel(bookingId)).rejects.toMatchObject({ details: { reason: "booking_not_cancellable" } })
        expect(await refundedTotal(paymentId)).toBe(5)
        expect(await refunds(paymentId)).toHaveLength(1)
      })

      it("a held booking key ends recordPayment, recordRefund and cancelBooking in a retryable 409 with nothing changed; each then succeeds", async () => {
        const { bookingId, paymentId } = await booking({ offline: 3 })
        const h = holdKey(`sedra:refund:booking:${bookingId}`)
        await h.ready
        const started = Date.now()
        try {
          const results = await Promise.allSettled([cash(bookingId, 1), cashBack(bookingId, 1), cancel(bookingId)])
          expect(Date.now() - started).toBeLessThan(20000)
          for (const r of results) {
            expect(r.status).toBe("rejected")
            expect((r as PromiseRejectedResult).reason).toMatchObject({ code: "conflict", status: 409, details: { reason: "refund_in_progress", retryable: true } })
          }
          expect(await row(bookingId)).toMatchObject({ status: "confirmed", paid: "8" })
          expect(await refundedTotal(paymentId)).toBe(0)
        } finally {
          await h.release()
        }
        await cash(bookingId, 1)
        expect((await row(bookingId)).paid).toBe("9")
        await cashBack(bookingId, 4)
        expect((await row(bookingId)).paid).toBe("5")
        await cancel(bookingId)
        expect(await refundedTotal(paymentId)).toBe(5)
      })

      it("concurrent offline payments on one booking do not lose an update", async () => {
        const { bookingId } = await booking()
        const results = await Promise.allSettled([cash(bookingId, 2), cash(bookingId, 3)])
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2)
        expect((await row(bookingId)).paid).toBe("10")
      })

      it("mixed payment (5 gateway + 5 cash): cancelling is refused before any money moves, and works once the cash is given back", async () => {
        const { bookingId, paymentId } = await booking({ offline: 5 })
        await expect(cancel(bookingId)).rejects.toMatchObject({ code: "conflict", details: { reason: "refund_exceeds_remaining" } })
        expect(await refundedTotal(paymentId)).toBe(0)
        expect(await row(bookingId)).toMatchObject({ status: "confirmed", paid: "10" })
        await cashBack(bookingId, 5)
        expect((await row(bookingId)).paid).toBe("5")
        await cancel(bookingId)
        expect(await refundedTotal(paymentId)).toBe(5)
        expect((await row(bookingId)).status).toBe("cancelled")
      })

      it("mixed payment: cancelBooking racing recordRefund never refunds more than the gateway captured", async () => {
        const { bookingId, paymentId } = await booking({ offline: 5 })
        const results = await Promise.allSettled([cancel(bookingId), cashBack(bookingId, 5)])
        expect(results.some((r) => r.status === "fulfilled")).toBe(true)
        expect(await refundedTotal(paymentId)).toBeLessThanOrEqual(5)
        const b = await row(bookingId)
        expect(Number(b.paid)).toBeGreaterThanOrEqual(0)
        // Whichever ran first, a retry of the loser leaves the booking cancelled with exactly the gateway money returned.
        if (b.status !== "cancelled") await cancel(bookingId)
        expect(await refundedTotal(paymentId)).toBe(5)
        expect(await refunds(paymentId)).toHaveLength(1)
      })

      // The second half of a reschedule (createHold needs a full service and slot setup, so the new hold is a plain row here).
      const newHold = async (fromId: string) => {
        const at = new Date(Date.now() + 96 * 3_600_000)
        const nb = await (c().resolve(BOOKING_MODULE) as any).createBookings({
          tenant_id: biz.tenant.id, reference: `BK-IT-N-${Date.now()}-${++n}`, location_id: "loc_it", service_id: "svc_it", guest: { name: "Guest", email: "guest@sedra-it.invalid" },
          starts_at: at, ends_at: at, block_starts_at: at, block_ends_at: at, status: "hold", price: 10, currency_code: "bhd", deposit_amount: 5, paid_amount: 0, payment_mode: "deposit", payment_status: "unpaid",
        })
        const [old] = await c().resolve(BOOKING_MODULE).listBookings({ id: fromId }, { take: 1 })
        return { newId: nb.id as string, stale: { ...old, paid_amount: 0, payment_status: "unpaid" } }
      }
      const move = (stale: any, newId: string) => moveBookingUnderLock({ container: c(), tenantId: biz.tenant.id } as any, stale, newId, "user_it_owner", new Date())

      it("reschedule copies the paid amount read under the lock, not the caller's earlier (stale) read", async () => {
        const { bookingId } = await booking({ offline: 3 })
        const { newId, stale } = await newHold(bookingId)
        await move(stale, newId)
        expect(await row(bookingId)).toMatchObject({ status: "rescheduled", paid: "8" })
        expect(await row(newId)).toMatchObject({ status: "confirmed", paid: "8" })
      })

      it("reschedule under a held booking key ends in a retryable 409 refund_in_progress and changes nothing", async () => {
        const { bookingId } = await booking()
        const { newId, stale } = await newHold(bookingId)
        const h = holdKey(`sedra:refund:booking:${bookingId}`)
        await h.ready
        try {
          await expect(move(stale, newId)).rejects.toMatchObject({ code: "conflict", status: 409, details: { reason: "refund_in_progress", retryable: true } })
          expect((await row(bookingId)).status).toBe("confirmed")
          expect((await row(newId)).status).toBe("hold")
        } finally {
          await h.release()
        }
        await move(stale, newId)
        expect((await row(bookingId)).status).toBe("rescheduled")
      })

      it("a rescheduled booking no longer takes payments, refunds or reversals (its money belongs to the new booking)", async () => {
        const { bookingId } = await booking({ offline: 3 })
        const { rows: [rec] } = await pg().raw(`select id from foulad_payment_record where target_id = ? and kind = 'payment'`, [bookingId])
        const { newId, stale } = await newHold(bookingId)
        await move(stale, newId)
        await expect(cash(bookingId, 1)).rejects.toMatchObject({ details: { reason: "target_canceled" } })
        await expect(cashBack(bookingId, 1)).rejects.toMatchObject({ details: { reason: "booking_rescheduled", rescheduled_to_id: newId } })
        await expect(reversePayment(ctx(), rec.id, "mistake")).rejects.toMatchObject({ details: { reason: "booking_rescheduled" } })
        expect((await row(newId)).paid).toBe("8")
        // The new booking takes them.
        await cashBack(newId, 1)
        expect((await row(newId)).paid).toBe("7")
      })

      it("mixed payment: cancelBooking racing a new cash payment cannot read a stale paid amount", async () => {
        const { bookingId, paymentId } = await booking()
        const results = await Promise.allSettled([cancel(bookingId), cash(bookingId, 5)])
        expect(results.some((r) => r.status === "fulfilled")).toBe(true)
        const b = await row(bookingId)
        const total = await refundedTotal(paymentId)
        expect(total).toBeLessThanOrEqual(5)
        if (b.status === "cancelled") {
          // Cancelled first: the cash payment was refused as the booking is cancelled; or paid first: the cancel was refused (10 > 5 captured).
          expect(total).toBe(5)
        } else {
          expect(b.paid).toBe("10")
          expect(total).toBe(0)
        }
      })
    })
  },
})
