import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { cancelBooking, transition } from "../../src/lib/foulad/booking/engine"
import { recordPayment, reversePayment } from "../../src/lib/foulad/offline-payments"
import { deliverDue, type Sender } from "../../src/lib/foulad/erp/outbox"
import { wireActor, wireCorrelation } from "../../src/lib/foulad/erp/client"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitPaymentCaptured } from "../../src/lib/foulad/erp/emit"
import { emitBookingFinancials } from "../../src/lib/foulad/erp/booking-emit"
import { sweepMissingFacts } from "../../src/lib/foulad/erp/sweep"
import { erpContractViolation } from "../../src/lib/foulad/erp/events"
import { RELEASE_ALLOWLIST_ENV, releaseAllowlistActive } from "../../src/lib/foulad/erp/release-allowlist"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/**
 * Booking financial lifecycle on real PostgreSQL, driven through Core's real code and asserted on the ACTUAL outbox rows
 * (types, depends_on, dates, held reasons, payload immutability): the real deposit emitter (emitPaymentCaptured), the real booking
 * engine (transition, cancelBooking: real Medusa refunds), the real offline payments (recordPayment, reversePayment), the real
 * booking emitter and sweep, the real deliverDue with a recording sender. Synthetic business (test_business flag, VAT registered),
 * invented amounts, no provider is ever called. Gateway payment, capture and booking rows are prepared directly, as the existing
 * integration specs do, with pinned instants so the Bahrain midnight cases are exact.
 *
 * Every instant below is UTC; Bahrain is UTC+3: 20:30Z is 23:30 on the same day, 21:30Z is 00:30 on the next day.
 * Set SEDRA_EXCHANGE_OUT=<dir> to also write the rows as foulad/qa/erp-exchange/booking-lifecycle.jsonl.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("booking lifecycle to the ERP outbox (real flows)", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      // SEDRA_ERP_DEPOSIT_PROVIDER is OFF by default (deposit byte-identical to main's); ON_PROVIDER is the shape ERP #125 accepts, recorded as its own variant.
      const ON_PROVIDER = { ...ON, SEDRA_ERP_DEPOSIT_PROVIDER: "1" } as NodeJS.ProcessEnv
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const erp = () => c().resolve(ERP_MODULE) as any
      let n = 0
      let biz: any
      const raw = (v: number) => JSON.stringify({ value: String(v), precision: 20 })
      const md5 = (v: unknown) => crypto.createHash("md5").update(JSON.stringify(v)).digest("hex")
      const recorded: Record<string, any[]> = {}
      /** One exchange row per STORED outbox row (payload as stored, never rebuilt), in an order where every dependency comes first. */
      const record = async (flow: string, bookingId: string, extra: any[] = []) => {
        const pool: any[] = [...extra, ...(await bookingRows(bookingId))]
        const ordered: any[] = []
        const have = new Set<string>()
        while (pool.length) {
          const i = pool.findIndex((r) => (r.depends_on ?? []).every((d: string) => have.has(d)))
          const [r] = pool.splice(i < 0 ? 0 : i, 1)
          ordered.push(r); have.add(r.event_id)
        }
        recorded[flow] = ordered.map((r) => ({ event_id: r.event_id, type: r.type, depends_on: [...(r.depends_on ?? [])], envelope: { tenant: r.tenant_id, erp_business: r.erp_business_id, actor: wireActor(r.actor_id, r.actor_type), correlation_id: wireCorrelation(r.correlation_id, r.event_id) }, payload: r.payload }))
      }

      const outbox = async () => (await erp().listErpOutboxEvents({ tenant_id: biz.tenant.id }, { take: 200 })) as any[]
      const bookingRows = async (bookingId: string) => (await outbox()).filter((r: any) => r.meta?.booking_lifecycle?.booking === bookingId).sort((a: any, b: any) => String(a.event_id).localeCompare(String(b.event_id)))
      const byType = (rows: any[], type: string) => rows.filter((r) => r.type === type)

      /** A confirmed booking (price 20, VAT-inclusive) whose gateway deposit is captured at `capturedAt` on a payment of the given provider. */
      const booking = async (o: { deposit?: number; provider?: string; capturedAt?: string; price?: number; policy?: any; startsInHours?: number; customer?: boolean } = {}) => {
        n += 1
        const deposit = o.deposit ?? 5
        const paymentId = `pay_bl${n}`
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: deposit }])
        const provider = o.provider ?? "pp_system_default"
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, ?, '{}', '{}', 'authorized', ?, now(), now())`, [`payses_bl${n}`, deposit, raw(deposit), provider, pc.id])
        const capturedAt = o.capturedAt ?? "2026-12-10T09:00:00Z"
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', ?, '{}', ?, ?, ?, ?, ?)`, [paymentId, deposit, raw(deposit), provider, pc.id, `payses_bl${n}`, capturedAt, capturedAt, capturedAt])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', ?, ?)`, [`capt_bl${n}`, deposit, raw(deposit), paymentId, capturedAt, capturedAt])
        const at = new Date(Date.now() + (o.startsInHours ?? 72) * 3_600_000)
        const bk = await (c().resolve(BOOKING_MODULE) as any).createBookings({
          tenant_id: biz.tenant.id, reference: `BK-BL-${Date.now()}-${n}`, location_id: "loc_it", service_id: "svc_it", customer_id: o.customer === false ? null : "cus_bl_syn", guest: { name: "Synthetic Customer" },
          starts_at: at, ends_at: at, block_starts_at: at, block_ends_at: at, status: "confirmed", price: o.price ?? 20, currency_code: "bhd", deposit_amount: deposit, paid_amount: deposit,
          payment_mode: "deposit", payment_status: "deposit_paid", payment_collection_id: pc.id, policy_snapshot: o.policy ?? {},
        })
        return { bookingId: bk.id as string, paymentId }
      }
      const bctx = () => ({ container: c(), tenantId: biz.tenant.id } as any)
      const owner = () => ({ type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [biz.tenant.id]: "owner" as const } })
      const octx = (): any => ({ container: c(), actor: owner(), tenantId: biz.tenant.id, channel: "app", requestId: `req_bl${++n}`, idempotencyKey: `idem-bl-${n}`, approvedExecution: null })
      /** Pin the transition's own record, the way a real clock would have written it. */
      const pinStatus = (bookingId: string, to: string, iso: string) => pg().raw(`update foulad_booking_event set created_at = ? where booking_id = ? and type = 'status' and to_status = ?`, [iso, bookingId, to])
      /**
       * For a transition whose money or status instants the test pins AFTERWARDS: the status event is not delivered to the background
       * subscriber (erp-booking-financials), which would otherwise race the pinning and store a row dated from the real clock first
       * (the first stored row stands). Each test calls emitBookingFinancials itself once the instants are pinned.
       */
      const unobserved = async (fn: () => Promise<unknown>) => {
        const spy = jest.spyOn(c().resolve(Modules.EVENT_BUS) as any, "emit").mockResolvedValue(undefined)
        try { await fn() } finally { spy.mockRestore() }
      }
      const complete = async (bookingId: string, iso: string) => {
        await unobserved(async () => { await transition(bctx(), bookingId, "checked_in", "user_it_owner"); await transition(bctx(), bookingId, "completed", "user_it_owner") })
        await pinStatus(bookingId, "completed", iso)
      }
      const deposit = (paymentId: string, env: NodeJS.ProcessEnv = ON) => emitPaymentCaptured(c(), paymentId, null, env)

      beforeEach(async () => {
        biz = await provisionTenant(c(), { handle: `erp-booking-it-${Date.now()}-${++n}`, name: "ERP Booking IT" })
        const tenants: any = c().resolve(TENANT_MODULE)
        await tenants.updateTenants({ id: biz.tenant.id, settings: { ...(biz.tenant.settings ?? {}), test_business: true, vat: { registered: true, number: "123456789012345" } } })
        await ensureErpBusiness(c(), biz.tenant.id, { booksStartAt: new Date("2026-01-01T00:00:00Z") })
        await setErpProvisioningState(c(), biz.tenant.id, "ready")
      })

      afterAll(() => {
        const out = process.env.SEDRA_EXCHANGE_OUT
        if (!out) return
        for (const [flow, rows] of Object.entries(recorded)) {
          const header = { exchange: 1, synthetic: true, source: `sfoulad/sedra ${process.env.SEDRA_EXCHANGE_SHA ?? "unreleased"} ${flow} held-booking-rows-stored-payloads` }
          fs.writeFileSync(path.join(out, `${flow}.jsonl`), [JSON.stringify(header), ...rows.map((r) => JSON.stringify(r))].join("\n") + "\n")
        }
      })

      const noBookingRowIsEverClaimed = async (extra: string[] = []) => {
        const sent: string[] = []
        const send: Sender = async (_cfg, _b, req) => { sent.push(String(req.event.event_id)); return { kind: "applied", document: "ACC-SYN-1", status: 200, duplicate: false } }
        await deliverDue(c(), { env: ON, config: { url: "http://erp-gateway.invalid", keyId: "k", secret: "not-a-real-secret", timeoutMs: 1000 }, send })
        const rows = await outbox()
        for (const r of rows.filter((x: any) => x.meta?.booking_lifecycle)) {
          expect(r.status).toBe("held")
          expect(sent).not.toContain(r.event_id)
        }
        for (const e of extra) expect(sent).toContain(e)
        return sent
      }

      it("completion: card deposit then invoice with explicit advances, dated in Bahrain time, cash balance after it; a rerun changes no byte", async () => {
        // Deposit captured at 23:30 Bahrain on the 10th (20:30Z); the visit completes at 00:30 on the 11th (21:30Z, still the 10th in UTC).
        const { bookingId, paymentId } = await booking({ provider: "pp_tap_tap", capturedAt: "2026-12-10T20:30:00Z" })
        const [dep] = (await deposit(paymentId)) as any[]
        expect(dep).toMatchObject({ status: "created", row: { type: "deposit.received", status: "pending", event_id: `pay_${paymentId}:deposit`, depends_on: [] } })
        // Flag OFF (default): no provider, no order_id, no psp_fee. The ON variant is the next test.
        expect(Object.keys((dep as any).row.payload).sort()).toEqual(["amount", "customer_id", "customer_name", "date", "event_id", "type"])
        expect((dep as any).row.payload).toMatchObject({ amount: 5, date: "2026-12-10", customer_id: "cus_bl_syn" })
        await complete(bookingId, "2026-12-10T21:30:00Z")
        await recordPayment(octx(), { target: { type: "booking", id: bookingId }, amount: 15, method: "cash_in_store", reference: "cash-bl-1", allow_duplicate: true })
        await pg().raw(`update foulad_payment_record set received_at = ? where target_id = ? and kind = 'payment'`, ["2026-12-10T21:45:00Z", bookingId])
        await emitBookingFinancials(c(), bookingId, null, ON)

        const rows = await bookingRows(bookingId)
        const inv = byType(rows, "order.invoiced")[0]
        const cap = byType(rows, "payment.captured")[0]
        expect(inv).toMatchObject({ event_id: `inv_${bookingId}:invoiced`, status: "held", last_error_reason: "erp_booking_unconfirmed", depends_on: [`pay_${paymentId}:deposit`] })
        expect(inv.payload).toMatchObject({ order_id: bookingId, date: "2026-12-11", advances: [{ advance_event_id: `pay_${paymentId}:deposit`, amount: 5 }] })
        expect(cap).toMatchObject({ status: "held", depends_on: [inv.event_id] })
        expect(cap.payload).toMatchObject({ order_id: bookingId, date: "2026-12-11", amount: 15, provider: "cash" })
        for (const r of [inv, cap]) expect(erpContractViolation(r.payload)).toBeNull()
        expect(rows.some((r: any) => r.type === "order.cancelled")).toBe(false)

        // Immutable: planning again writes nothing and changes no payload byte.
        const before = rows.map((r: any) => [r.event_id, md5(r.payload), r.status])
        await emitBookingFinancials(c(), bookingId, null, ON)
        expect((await bookingRows(bookingId)).map((r: any) => [r.event_id, md5(r.payload), r.status])).toEqual(before)

        // A held booking row is never claimed: only the (pending) deposit is delivered, and the allowlist cannot name the booking reason.
        expect(await noBookingRowIsEverClaimed([`pay_${paymentId}:deposit`])).toEqual([`pay_${paymentId}:deposit`])
        expect(releaseAllowlistActive({ ...ON, [RELEASE_ALLOWLIST_ENV]: "erp_booking_unconfirmed:order.invoiced|payment.captured" })).toBe(false)

        // The cash receipt is reversed through the real reversal: payment.reversed on the key, original = the receipt event, after it.
        const rec = (await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).listPaymentRecords({ target_id: bookingId, kind: "payment" }, { take: 1 }))[0]
        await reversePayment(octx(), rec.id, "entered twice")
        await emitBookingFinancials(c(), bookingId, null, ON)
        const rev = byType(await bookingRows(bookingId), "payment.reversed")[0]
        expect(rev).toMatchObject({ status: "held", depends_on: [cap.event_id] })
        expect(rev.payload).toMatchObject({ order_id: bookingId, original_event_id: cap.event_id, amount: "15.000" })
        expect(erpContractViolation(rev.payload)).toBeNull()
        await record("booking-lifecycle", bookingId, [dep.row])
      })

      it("provider flag ON variant (SEDRA_ERP_DEPOSIT_PROVIDER=1, only after ERP #125 is deployed): the deposit carries provider and the booking order_id; the rest of the chain is unchanged", async () => {
        const { bookingId, paymentId } = await booking({ provider: "pp_tap_tap", capturedAt: "2026-12-10T20:30:00Z" })
        const [dep] = (await deposit(paymentId, ON_PROVIDER)) as any[]
        expect(dep.row.payload).toMatchObject({ amount: 5, provider: "tap", order_id: bookingId, date: "2026-12-10", customer_id: "cus_bl_syn" })
        expect("psp_fee" in dep.row.payload).toBe(false)
        expect(erpContractViolation(dep.row.payload)).toBeNull()
        await complete(bookingId, "2026-12-10T21:30:00Z")
        await emitBookingFinancials(c(), bookingId, null, ON)
        const inv = byType(await bookingRows(bookingId), "order.invoiced")[0]
        expect(inv).toMatchObject({ status: "held", depends_on: [`pay_${paymentId}:deposit`] })
        expect(inv.payload.advances).toEqual([{ advance_event_id: `pay_${paymentId}:deposit`, amount: 5 }])
        await record("booking-lifecycle-provider-on", bookingId, [dep.row])
      })

      it("cancellation with no invoice: the real refund of the deposit is payment.refunded with advance_event_id; no order.cancelled, no credit, no invoice", async () => {
        const { bookingId, paymentId } = await booking()
        await deposit(paymentId)
        await cancelBooking(bctx(), bookingId, "user_it_owner", { byMerchant: false, reason: "test" })
        await emitBookingFinancials(c(), bookingId, null, ON)
        const rows = await bookingRows(bookingId)
        expect(rows.map((r: any) => r.type)).toEqual(["payment.refunded"])
        const [r] = rows
        expect(r).toMatchObject({ status: "held", last_error_reason: "erp_booking_unconfirmed", depends_on: [`pay_${paymentId}:deposit`] })
        expect(r.payload).toMatchObject({ order_id: bookingId, amount: 5, advance_event_id: `pay_${paymentId}:deposit` })
        expect(Object.keys(r.payload).sort()).toEqual(["advance_event_id", "amount", "date", "event_id", "order_id", "type"])
        expect(erpContractViolation(r.payload)).toBeNull()
        expect((await outbox()).some((x: any) => x.type === "order.cancelled" || x.type === "order.invoiced")).toBe(false)
        await noBookingRowIsEverClaimed()
        // The sweep finds the cancellation by its refund row, and a rerun creates nothing.
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).bookingFinancials).toBe(0)
        const again = (await bookingRows(bookingId)).map((x: any) => md5(x.payload))
        await emitBookingFinancials(c(), bookingId, null, ON)
        expect((await bookingRows(bookingId)).map((x: any) => md5(x.payload))).toEqual(again)
        await record("booking-cancel-no-invoice", bookingId, [(await outbox()).find((x: any) => x.event_id === `pay_${paymentId}:deposit`)])
      })

      it("cancellation that retains a fee: only the refund of the rest leaves; NO retained-fee invoice is emitted (VAT compliance decision #338)", async () => {
        const { bookingId, paymentId } = await booking({ startsInHours: 1, policy: { cancellation: { free_until_hours: 24, fee_type: "fixed", fee_value: 2 } } })
        await deposit(paymentId)
        await cancelBooking(bctx(), bookingId, "user_it_owner", { byMerchant: false, reason: "late" })
        await emitBookingFinancials(c(), bookingId, null, ON)
        const rows = await bookingRows(bookingId)
        expect(rows.map((r: any) => r.type)).toEqual(["payment.refunded"])
        expect(rows[0].payload.amount).toBe(3)
        expect((await outbox()).some((x: any) => x.type === "order.invoiced")).toBe(false)
        await record("booking-cancel-retained-fee-not-emitted", bookingId, [(await outbox()).find((x: any) => x.event_id === `pay_${paymentId}:deposit`)])
      })

      it("no-show with a retained fee emits nothing; the deposit stays an advance", async () => {
        const { bookingId, paymentId } = await booking({ startsInHours: -2, policy: { cancellation: { free_until_hours: 24, fee_type: "fixed", fee_value: 5 } } })
        await deposit(paymentId)
        await transition(bctx(), bookingId, "no_show", "user_it_owner")
        await emitBookingFinancials(c(), bookingId, null, ON)
        expect(await bookingRows(bookingId)).toEqual([])
        expect((await outbox()).filter((x: any) => x.type !== "deposit.received")).toEqual([])
      })

      it("deposit reversal and refund ordering: the reversal waits for the refund of the same deposit; a refund of an ERP-unknown deposit is held as unmapped, never released", async () => {
        const { bookingId, paymentId } = await booking({ deposit: 10 })
        await deposit(paymentId)
        // A gateway refund of 3 (real Medusa refund row, prepared), then the booking is cancelled with the rest, then a mirrored reversal record of 2.
        await pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_at, updated_at) values (?, 3, ?::jsonb, ?, ?, ?)`, [`refund_bl${n}`, raw(3), paymentId, "2026-12-10T20:30:00Z", "2026-12-10T20:30:00Z"])
        await unobserved(() => transition(bctx(), bookingId, "cancelled", "user_it_owner", undefined, { cancellation: { at: "2026-12-11T09:00:00Z" } }))
        const recs = c().resolve(MERCHANT_PAYMENTS_MODULE) as any
        const orig = await recs.createPaymentRecords({ tenant_id: biz.tenant.id, target_type: "booking", target_id: bookingId, kind: "payment", method: "other", amount: 2, currency_code: "bhd", received_at: new Date("2026-12-10T10:00:00Z"), source: "manual", recorded_by: "user_it_owner", medusa_payment_id: paymentId })
        const rev = await recs.createPaymentRecords({ tenant_id: biz.tenant.id, target_type: "booking", target_id: bookingId, kind: "reversal", method: "other", amount: 2, currency_code: "bhd", received_at: new Date("2026-12-11T10:00:00Z"), note: "entered twice", source: "manual", recorded_by: "user_it_owner", reverses_id: orig.id, medusa_payment_id: paymentId })
        await pg().raw(`update foulad_payment_record set created_at = ? where id = ?`, ["2026-12-11T10:00:00Z", rev.id])
        await emitBookingFinancials(c(), bookingId, null, ON)
        const rows = await bookingRows(bookingId)
        const refundRows = byType(rows, "payment.refunded")
        const revRow = byType(rows, "payment.reversed")[0]
        expect(revRow).toMatchObject({ status: "held", last_error_reason: "erp_booking_unconfirmed" })
        expect(revRow.depends_on).toContain(`pay_${paymentId}:deposit`)
        expect(refundRows).toHaveLength(1)
        expect(refundRows[0]).toMatchObject({ status: "held", depends_on: [`pay_${paymentId}:deposit`] })
        expect(refundRows[0].payload).toMatchObject({ amount: 3, advance_event_id: `pay_${paymentId}:deposit`, date: "2026-12-10" })
        expect(revRow.depends_on).toEqual([`pay_${paymentId}:deposit`, refundRows[0].event_id])
        expect(revRow.payload).toMatchObject({ order_id: bookingId, original_event_id: `pay_${paymentId}:deposit`, amount: "2.000", date: "2026-12-11" })
        expect(erpContractViolation(revRow.payload)).toBeNull()
        await noBookingRowIsEverClaimed()
        await record("booking-deposit-reversal", bookingId, [(await outbox()).find((x: any) => x.event_id === `pay_${paymentId}:deposit`)])
      })
    })
  },
})
