import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { ensureErpBusiness } from "../../src/lib/foulad/erp/business"
import { emitBookingFinancials } from "../../src/lib/foulad/erp/booking-emit"
import { emitPaymentCaptured, emitPaymentReversed } from "../../src/lib/foulad/erp/emit"
import { sweepMissingFacts } from "../../src/lib/foulad/erp/sweep"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"

jest.setTimeout(240 * 1000)

const BOOKING = "erp_booking_unconfirmed"
const UNMAPPED = "erp_booking_unmapped"
const raw = (v: number) => JSON.stringify({ value: String(v), precision: 20 })

/**
 * Booking lifecycle rows after ERP #125 (erp-booking-advances.md) at the persistence boundary: real Postgres, real booking, payment and
 * payment-record tables, SYNTHETIC amounts. Nothing is delivered (no gateway, no sender): every booking row is stored held under
 * erp_booking_unconfirmed, and the release path is exercised read-only (dry run) with an allowlist that names the types.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("booking lifecycle follows ERP advances (real PostgreSQL, held)", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      let n = 0

      const rows = async () => (await pg().raw("select event_id, type, status, last_error_reason, depends_on, payload, meta from foulad_erp_outbox where deleted_at is null and tenant_id = ? order by created_at, event_id", [t.A.tenant.id])).rows as any[]
      const byId = async (id: string) => (await rows()).find((r) => r.event_id === id)

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const r = await provisionTenant(c(), { handle: `erp-bkadv-${++n}`, name: "bkadv" })
        await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        t.A = r
        await ensureErpBusiness(c(), r.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
      })

      /** A booking with one captured gateway deposit (payment row), optionally refunded, optionally with an offline balance receipt. */
      const mkBooking = async (o: { status: string; price?: number; deposit?: number; provider?: string; refund?: number; refundAt?: Date; cancellation?: any; cash?: number; capture?: number }) => {
        const k = ++n
        const dep = o.deposit ?? 3
        const pc = (await (c().resolve(Modules.PAYMENT) as any).createPaymentCollections([{ currency_code: "bhd", amount: dep }]))[0]
        const payId = `pay_adv${k}`
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, ?, '{}', '{}', 'authorized', ?, now(), now())`, [`payses_adv${k}`, dep, raw(dep), o.provider ?? "pp_system_default", pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', ?, '{}', ?, ?, now() - interval '1 hour', now(), now())`, [payId, dep, raw(dep), o.provider ?? "pp_system_default", pc.id, `payses_adv${k}`])
        // A partial capture: the deposit event carries the captured sum, never the payment's amount.
        if (o.capture !== undefined) await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now() - interval '1 hour', now())`, [`capt_adv${k}`, o.capture, raw(o.capture), payId])
        const refundId = `refund_adv${k}`
        if (o.refund) await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_it', 'succeeded', ?, now())`, [refundId, o.refund, raw(o.refund), payId, o.refundAt ?? new Date()])
        const at = new Date(Date.now() + 864e5)
        const bk = await (c().resolve(BOOKING_MODULE) as any).createBookings({
          tenant_id: t.A.tenant.id, reference: `BK-ADV-${k}`, location_id: "loc_it", service_id: "svc_it", guest: { name: "Synthetic Guest" },
          starts_at: at, ends_at: at, block_starts_at: at, block_ends_at: at, status: o.status, price: o.price ?? 10, currency_code: "bhd", deposit_amount: dep, paid_amount: dep + (o.cash ?? 0),
          payment_mode: "deposit", payment_status: "deposit_paid", payment_collection_id: pc.id, cancellation: o.cancellation ?? null,
        })
        // The booking's own status transition (the accounting instant of a completion, cancellation or no-show).
        if (["completed", "cancelled", "no_show"].includes(o.status)) await (c().resolve(BOOKING_MODULE) as any).createBookingEvents({ tenant_id: t.A.tenant.id, booking_id: bk.id, type: "status", from_status: "confirmed", to_status: o.status, actor: "user_it" })
        let cashId: string | null = null
        if (o.cash) {
          const rec = await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentRecords({ tenant_id: t.A.tenant.id, target_type: "booking", target_id: bk.id, kind: "payment", method: "cash_in_store", amount: o.cash, currency_code: "bhd", received_at: new Date(), source: "manual", recorded_by: "user_it_owner" })
          cashId = rec.id
        }
        return { id: bk.id as string, payId, refundId, depositEventId: `pay_${payId}:deposit`, cashId }
      }
      const emit = (id: string) => emitBookingFinancials(c(), id, null, ON)
      const lifecycle = async (bookingId: string) => (await rows()).filter((r) => r.meta?.booking_lifecycle?.booking === bookingId)

      it("deposit -> refund with advance_event_id: held, depends on the deposit event only, no invoice_ref/tax_lines, no order.cancelled, replay adds nothing", async () => {
        const b = await mkBooking({ status: "cancelled", deposit: 3, refund: 3 })
        await emitPaymentCaptured(c(), b.payId, null, ON)                                  // the deposit.received row (emit.ts)
        const dep = await byId(b.depositEventId)
        expect(dep).toMatchObject({ type: "deposit.received", status: "pending" })
        expect(dep.payload.provider).toBeUndefined()                                       // pp_system_default: a bank receipt, no provider
        await emit(b.id)
        const l = await lifecycle(b.id)
        expect(l.map((r) => r.type)).toEqual(["payment.refunded"])
        expect(l[0]).toMatchObject({ status: "held", last_error_reason: BOOKING, depends_on: [b.depositEventId] })
        expect(l[0].payload).toEqual({ type: "payment.refunded", event_id: `ref_${b.refundId}:refunded`, order_id: b.id, date: expect.any(String), amount: 3, advance_event_id: b.depositEventId })
        expect((await rows()).some((r) => r.type === "order.cancelled")).toBe(false)
        const before = (await rows()).length
        await emit(b.id); await emit(b.id)
        expect((await rows()).length).toBe(before)                                         // replay: no second row
        // The sweep does not pick the booking up again (a cancelled booking with a lifecycle row is done).
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).bookingFinancials).toBe(0)
        expect((await rows()).length).toBe(before)
      })

      it("a card deposit carries its provider (tap) and the booking order_id only with SEDRA_ERP_DEPOSIT_PROVIDER on; off, the stored deposit is byte-identical to main's", async () => {
        const off = await mkBooking({ status: "confirmed", provider: "pp_tap_tap" })
        await emitPaymentCaptured(c(), off.payId, null, ON)
        const offRow = await byId(off.depositEventId)
        expect(offRow).toMatchObject({ type: "deposit.received", status: "pending" })
        expect(Object.keys(offRow.payload).sort()).toEqual(["amount", "customer_name", "date", "event_id", "type", "walkin_key"])   // byte-identical to main: no provider, no order_id
        const on = await mkBooking({ status: "confirmed", provider: "pp_tap_tap" })
        await emitPaymentCaptured(c(), on.payId, null, { ...ON, SEDRA_ERP_DEPOSIT_PROVIDER: "1" })
        expect(await byId(on.depositEventId)).toMatchObject({ type: "deposit.received", status: "pending", payload: expect.objectContaining({ provider: "tap", order_id: on.id }) })
      })

      it("deposit -> completion invoice with advances -> balance receipt: invoice applies the deposit and waits for it, the receipt waits for the invoice", async () => {
        const b = await mkBooking({ status: "completed", price: 10, deposit: 3, cash: 7 })
        await emitPaymentCaptured(c(), b.payId, null, ON)
        await emit(b.id)
        const inv = await byId(`inv_${b.id}:invoiced`)
        expect(inv).toMatchObject({ type: "order.invoiced", status: "held", last_error_reason: BOOKING, depends_on: [b.depositEventId] })
        expect(inv.payload.advances).toEqual([{ advance_event_id: b.depositEventId, amount: 3 }])
        const rec = await byId(`pay_${b.cashId}:captured`)
        expect(rec).toMatchObject({ type: "payment.captured", status: "held", depends_on: [`inv_${b.id}:invoiced`] })
        expect(rec.payload.amount).toBe(7)
        // Nothing delivered, and a replay or a second sweep adds no row.
        const before = (await rows()).length
        await emit(b.id)
        expect((await rows()).length).toBe(before)
        // Booking rows are never releasable: an allowlist naming the reason is dropped, so the release refuses (even a dry run) and moves nothing.
        await expect(releaseHeldEvents(c(), { tenantId: t.A.tenant.id, reasons: [BOOKING], dryRun: true, env: { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${BOOKING}:order.invoiced|payment.captured` } })).rejects.toBeTruthy()
        expect((await byId(`inv_${b.id}:invoiced`)).status).toBe("held")
      })

      it("a refund of the deposit BEFORE completion reduces the invoice's advances and the invoice waits for the refund", async () => {
        const b = await mkBooking({ status: "completed", price: 10, deposit: 3, refund: 1 })
        await emitPaymentCaptured(c(), b.payId, null, ON)
        await emit(b.id)
        const inv = await byId(`inv_${b.id}:invoiced`)
        expect(inv.payload.advances).toEqual([{ advance_event_id: b.depositEventId, amount: 2 }])
        expect(inv.depends_on).toEqual([b.depositEventId, `ref_${b.refundId}:refunded`])
        expect((await byId(`ref_${b.refundId}:refunded`)).payload.advance_event_id).toBe(b.depositEventId)
      })

      it("cancelled never-invoiced booking: only the advance refund is stored (no cancel, no invoice)", async () => {
        const b = await mkBooking({ status: "cancelled", price: 10, deposit: 5, refund: 5 })
        await emitPaymentCaptured(c(), b.payId, null, ON)
        await emit(b.id)
        const l = await lifecycle(b.id)
        expect(l.map((r) => r.type)).toEqual(["payment.refunded"])
        expect(l.every((r) => r.status === "held" && r.last_error_reason === BOOKING)).toBe(true)
      })

      it("retained-fee booking: NO fee invoice row exists at all (VAT decision #338); only the deposit refund by advance_event_id is stored", async () => {
        const b = await mkBooking({ status: "cancelled", price: 10, deposit: 5, refund: 3, cancellation: { retained: "2.000", at: new Date().toISOString() } })
        await emitPaymentCaptured(c(), b.payId, null, ON)
        await emit(b.id)
        expect(await byId(`inv_${b.id}:invoiced`)).toBeUndefined()
        expect((await rows()).filter((r) => r.type === "order.invoiced")).toHaveLength(0)
        const l = await lifecycle(b.id)
        expect(l.map((r) => r.type)).toEqual(["payment.refunded"])
        expect(l[0].payload).toMatchObject({ amount: 3, advance_event_id: b.depositEventId })
        expect(l[0].depends_on).toEqual([b.depositEventId])
      })

      it("a refund above the deposit is a held unmapped stub (refund_exceeds_advance), never a dead letter and never sent", async () => {
        const b = await mkBooking({ status: "cancelled", price: 10, deposit: 5, refund: 7 })
        await emitPaymentCaptured(c(), b.payId, null, ON)
        await emit(b.id)
        const refunds = (await rows()).filter((r) => r.type === "payment.refunded")
        expect(refunds).toHaveLength(1)
        expect(refunds[0]).toMatchObject({ event_id: `ref_${b.refundId}:refunded`, status: "held", last_error_reason: `${UNMAPPED}:refund_exceeds_advance` })
        expect(refunds[0].status).not.toBe("failed_permanent")
        expect(refunds[0].payload?.advance_event_id).toBeUndefined()
      })

      it("a deposit whose own event was never stored (not emitted, skipped or dead-lettered) cannot be named: the refund is a held unmapped stub", async () => {
        const b = await mkBooking({ status: "cancelled", price: 10, deposit: 5, refund: 5 })
        await emit(b.id)
        const l = await lifecycle(b.id)
        expect(l).toHaveLength(1)
        expect(l[0]).toMatchObject({ type: "payment.refunded", status: "held", last_error_reason: `${UNMAPPED}:deposit_event_not_available` })
      })

      it("a partial capture: the deposit event, the invoice's advances and the refund cap all use the captured sum, not payment.amount", async () => {
        const b = await mkBooking({ status: "completed", price: 10, deposit: 5, capture: 3 })
        await emitPaymentCaptured(c(), b.payId, null, ON)
        expect((await byId(b.depositEventId)).payload.amount).toBe(3)
        await emit(b.id)
        expect((await byId(`inv_${b.id}:invoiced`)).payload.advances).toEqual([{ advance_event_id: b.depositEventId, amount: 3 }])
        const c2 = await mkBooking({ status: "cancelled", price: 10, deposit: 5, capture: 3, refund: 4 })
        await emitPaymentCaptured(c(), c2.payId, null, ON)
        await emit(c2.id)
        expect((await byId(`ref_${c2.refundId}:refunded`)).last_error_reason).toBe(`${UNMAPPED}:refund_exceeds_advance`)   // 4 > 3 captured, although the payment says 5
      })

      it("reversal path: payment.reversed of a deposit depends on the deposit event only, for a booking that is neither completed nor cancelled", async () => {
        const b = await mkBooking({ status: "confirmed", deposit: 3 })
        await emitPaymentCaptured(c(), b.payId, null, ON)
        const mp: any = c().resolve(MERCHANT_PAYMENTS_MODULE)
        const orig = await mp.createPaymentRecords({ tenant_id: t.A.tenant.id, target_type: "booking", target_id: b.id, kind: "payment", method: "card", amount: 3, currency_code: "bhd", received_at: new Date(), source: "gateway", recorded_by: "user_it_owner", medusa_payment_id: b.payId })
        const rev = await mp.createPaymentRecords({ tenant_id: t.A.tenant.id, target_type: "booking", target_id: b.id, kind: "reversal", method: "card", amount: 3, currency_code: "bhd", received_at: new Date(), source: "manual", recorded_by: "user_it_owner", reverses_id: orig.id, note: "entered twice" })
        const r = await emitPaymentReversed(c(), rev.id, null, ON)
        expect(r.status).toBe("created")
        const row = await byId(`rev_${rev.id}:reversed`)
        expect(row).toMatchObject({ type: "payment.reversed", status: "held", last_error_reason: BOOKING, depends_on: [b.depositEventId] })
        expect(row.payload).toMatchObject({ order_id: b.id, original_event_id: b.depositEventId, amount: "3.000" })
        expect((await rows()).filter((x) => x.type === "order.invoiced" || x.type === "order.cancelled")).toHaveLength(0)
        // Replay: no second row.
        const n0 = (await rows()).length
        await emitPaymentReversed(c(), rev.id, null, ON)
        expect((await rows()).length).toBe(n0)
      })

      it("a completion timestamp comes from the booking's own status event, not updated_at", async () => {
        const b = await mkBooking({ status: "completed", price: 10, deposit: 3 })
        await pg().raw(`update foulad_booking_event set created_at = '2026-11-20T09:00:00Z' where booking_id = ?`, [b.id])
        await pg().raw(`update foulad_booking set updated_at = now() where id = ?`, [b.id])
        await emit(b.id)
        expect((await byId(`inv_${b.id}:invoiced`)).payload.date).toBe("2026-11-20")
      })
    })
  },
})
