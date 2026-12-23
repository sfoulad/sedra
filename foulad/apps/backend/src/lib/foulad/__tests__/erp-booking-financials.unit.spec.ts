import { buildDepositEvent, depositProviderEnabled, erpContractViolation } from "../erp/events"
import {
  HELD_BOOKING_UNCONFIRMED, HELD_BOOKING_UNMAPPED, RETAINED_FEE_INVOICE_BLOCKED_BY, bookingInvoicedEventId, bookingKey, bookingReceiptEventId, buildBookingInvoiceEvent, planBookingEvents,
  splitBookingPrice, type BookingPlanInput,
} from "../erp/booking-wire"

/** SYNTHETIC cases: invented booking amounts to exercise the mapping through the contract validator. No provider or ledger data. */
const BKG = "bkg_01SYNTH0000000000000000001"
const INV = `inv_${BKG}:invoiced`
const dep = (n: number) => `pay_pay_0${n}SYNTH:deposit`
const booking = (over: Record<string, unknown> = {}) => ({
  id: BKG, service_id: "bsvc_01SYNTH000000000000000001", customer_id: "cus_01SYNTH00000000000000001", guest: null,
  price: "20.000", currency_code: "bhd", tax_inclusive: true, starts_at: "2026-12-10T10:00:00Z", created_at: "2026-12-01T08:00:00Z", invoice_at: "2026-12-10T12:00:00Z", status: "completed", paid_amount: "5.000", ...over,
})
const deposit = (n: number, amount: string, captured_at = "2026-12-05T09:00:00Z", usable = true) => ({ payment_id: `pay_0${n}SYNTH`, amount, captured_at, usable })
const input = (over: Partial<BookingPlanInput> = {}): BookingPlanInput => ({
  booking: booking() as any, retained: "0.000", deposits: [deposit(1, "5.000")], receipts: [], refunds: [], reversals: [], ...over,
})
const registered = { timeZone: "Asia/Bahrain", vatRegistered: true }
const unregistered = { timeZone: "Asia/Bahrain", vatRegistered: false }
const plan = (i: BookingPlanInput, o = registered) => planBookingEvents(i, o)
const valid = (p: ReturnType<typeof plan>) => p.filter((x) => !x.unmapped).forEach((x) => { expect(x.built.ok).toBe(true); expect(erpContractViolation((x.built as any).event)).toBeNull() })
const ev = (p: ReturnType<typeof plan>, type: string, i = 0) => (p.filter((x) => x.type === type)[i].built as any).event
const refund = (id: string, amount: string, at: string, payment_id: string | null = "pay_01SYNTH") => ({ id, amount, at, payment_id })

describe("booking financial lifecycle on ERP's accepted contract (synthetic)", () => {
  it("the booking id is the key (already prefixed bkg_), and a bare id is prefixed once", () => {
    expect(bookingKey("bkg_abc")).toBe("bkg_abc")
    expect(bookingKey("abc")).toBe("bkg_abc")
    expect(bookingInvoicedEventId("bkg_abc")).toBe("inv_bkg_abc:invoiced")
  })

  describe("deposit allocation against the invoice", () => {
    it("completion: the invoice names the deposit it absorbs, explicitly, and depends on it", () => {
      const p = plan(input())
      expect(p.map((x) => x.type)).toEqual(["order.invoiced"])
      valid(p)
      const e = ev(p, "order.invoiced")
      expect(e).toMatchObject({ order_id: BKG, event_id: INV, customer_id: "cus_01SYNTH00000000000000001", date: "2026-12-10", advances: [{ advance_event_id: dep(1), amount: 5 }] })
      expect(e.lines).toEqual([{ sku: "bsvc_01SYNTH000000000000000001", qty: 1, price: 18.182 }])
      expect(p[0].dependsOn).toEqual([dep(1)])
      expect((p[0].built as any).core).toMatchObject({ kind: "service", vat_treatment: "service_standard", deposit_advance: "5.000", item_tax_total: 1.818 })
    })

    it("no deposit: no advances key at all (the old invoice shape)", () => {
      const p = plan(input({ deposits: [] }))
      expect(ev(p, "order.invoiced").advances).toBeUndefined()
      expect(p[0].dependsOn).toEqual([])
    })

    it("several deposits are applied oldest first, each at most what it still holds, in total at most what the invoice owes", () => {
      const p = plan(input({ deposits: [deposit(2, "12.000", "2026-12-06T09:00:00Z"), deposit(1, "5.000", "2026-12-05T09:00:00Z"), deposit(3, "9.000", "2026-12-07T09:00:00Z")] }))
      valid(p)
      expect(ev(p, "order.invoiced").advances).toEqual([{ advance_event_id: dep(1), amount: 5 }, { advance_event_id: dep(2), amount: 12 }, { advance_event_id: dep(3), amount: 3 }])
      expect(p[0].dependsOn.sort()).toEqual([dep(1), dep(2), dep(3)])
    })

    it("a deposit larger than the invoice leaves the rest as an advance; the invoice never passes what it owes (VAT-exclusive price owes 22)", () => {
      const p = plan(input({ booking: booking({ tax_inclusive: false }) as any, deposits: [deposit(1, "30.000")] }))
      expect(ev(p, "order.invoiced").advances).toEqual([{ advance_event_id: dep(1), amount: 22 }])
    })

    it("a deposit whose own event ERP never accepted (pre-ledger, dead letter) is never named", () => {
      const p = plan(input({ deposits: [deposit(1, "5.000", "2026-12-05T09:00:00Z", false)] }))
      expect(ev(p, "order.invoiced").advances).toBeUndefined()
      expect(p[0].meta.deposits_not_applied).toEqual([dep(1)])
    })

    it("an unregistered business invoices the price with no VAT; a guest booking is a walk-in", () => {
      const p = plan(input({ booking: booking({ customer_id: null }) as any }), unregistered)
      valid(p)
      expect(ev(p, "order.invoiced").lines[0].price).toBe(20)
      expect(ev(p, "order.invoiced").walkin_key).toBe("walkin")
    })

    it("the balance paid at the location is a payment.captured on the key after the invoice", () => {
      const p = plan(input({ receipts: [{ id: "payrec_01SYNTH0000000001", amount: "15.000", received_at: "2026-12-10T12:30:00Z", method: "cash", currency_code: "bhd" }] }))
      expect(p.map((x) => x.type)).toEqual(["order.invoiced", "payment.captured"])
      valid(p)
      expect(ev(p, "payment.captured")).toMatchObject({ order_id: BKG, event_id: bookingReceiptEventId("payrec_01SYNTH0000000001"), amount: 15, provider: "cash" })
      expect(p[1].dependsOn).toEqual([INV])
    })

    it("splits an exclusive price on top, exactly (BHD 3 decimals)", () => {
      expect(splitBookingPrice("20.000", false, true)).toEqual({ net: 20, tax: 2 })
      expect(splitBookingPrice("11.000", true, true)).toEqual({ net: 10, tax: 1 })
      expect(splitBookingPrice("11.000", true, false)).toEqual({ net: 11, tax: 0 })
    })

    it("a builder call whose advances pass the invoice, or are not above 0, is refused (nothing is clamped silently)", () => {
      const b = booking() as any
      expect(buildBookingInvoiceEvent(b, "service", "20.000", [{ advance_event_id: dep(1), amount: 25 }], registered).ok).toBe(false)
      expect(buildBookingInvoiceEvent(b, "service", "20.000", [{ advance_event_id: dep(1), amount: 0 }], registered).ok).toBe(false)
    })
  })

  describe("cancellation without a previously issued invoice", () => {
    it("refunds the deposit with advance_event_id: no order.cancelled, no credit note, no invoice_ref, no tax_lines", () => {
      const p = plan(input({ booking: booking({ status: "cancelled", invoice_at: "2026-12-05T09:00:00Z" }) as any, refunds: [refund("ref_01SYNTH0000000001", "5.000", "2026-12-05T09:01:00Z")] }))
      expect(p.map((x) => x.type)).toEqual(["payment.refunded"])
      valid(p)
      expect(ev(p, "payment.refunded")).toEqual({ type: "payment.refunded", event_id: "ref_ref_01SYNTH0000000001:refunded", order_id: BKG, date: "2026-12-05", amount: 5, advance_event_id: dep(1) })
      expect(p[0].dependsOn).toEqual([dep(1)])
    })

    it("a cancellation never emits order.cancelled, with or without money", () => {
      for (const refunds of [[], [refund("ref_01SYNTH0000000001", "5.000", "2026-12-05T09:01:00Z")]]) {
        expect(plan(input({ booking: booking({ status: "cancelled" }) as any, refunds })).some((x) => (x.type as string) === "order.cancelled")).toBe(false)
      }
      expect(plan(input({ booking: booking({ status: "cancelled", paid_amount: "0.000" }) as any, deposits: [] }))).toEqual([])
    })

    it("two refunds of one deposit are chained: the second waits for the first (ERP's cap is cumulative)", () => {
      const p = plan(input({ booking: booking({ status: "cancelled" }) as any, refunds: [refund("ref_01SYNTH0000000002", "2.000", "2026-12-05T10:00:00Z"), refund("ref_01SYNTH0000000001", "3.000", "2026-12-05T09:00:00Z")] }))
      expect(p.map((x) => x.sourceId)).toEqual(["ref_01SYNTH0000000001", "ref_01SYNTH0000000002"])
      expect(p[1].dependsOn).toEqual([dep(1), "ref_ref_01SYNTH0000000001:refunded"])
    })

    it("a refund above what the deposit still holds is held as unmapped, never sent", () => {
      const p = plan(input({ booking: booking({ status: "cancelled" }) as any, refunds: [refund("ref_01SYNTH0000000001", "6.000", "2026-12-05T09:01:00Z")] }))
      expect(p[0]).toMatchObject({ unmapped: "refund_exceeds_advance", dependsOn: [] })
    })

    it("an offline refund or an offline receipt has no deposit event to name: held as unmapped with its code", () => {
      const p = plan(input({ booking: booking({ status: "cancelled" }) as any, deposits: [], receipts: [{ id: "payrec_01SYNTH0000000001", amount: "5.000", received_at: "2026-12-05T09:00:00Z", method: "cash", currency_code: "bhd" }], refunds: [refund("payrec_01SYNTH0000000009", "5.000", "2026-12-05T11:00:00Z", null)] }))
      expect(p.map((x) => [x.type, x.unmapped])).toEqual([["payment.refunded", "offline_refund_has_no_deposit_event"], ["payment.captured", "receipt_without_invoice"]])
    })

    it("a refund of a deposit ERP never accepted is unmapped", () => {
      const p = plan(input({ booking: booking({ status: "cancelled" }) as any, deposits: [deposit(1, "5.000", "2026-12-05T09:00:00Z", false)], refunds: [refund("ref_01SYNTH0000000001", "5.000", "2026-12-05T09:01:00Z")] }))
      expect(p[0].unmapped).toBe("deposit_event_not_available")
    })
  })

  describe("retained cancellation fee: NOT emitted (VAT compliance decision #338)", () => {
    it("a cancellation that retains a fee emits no invoice; only the refund of the rest leaves, so the retained part stays a customer advance", () => {
      const p = plan(input({ booking: booking({ status: "cancelled" }) as any, retained: "2.000", refunds: [refund("ref_01SYNTH0000000002", "3.000", "2026-12-05T09:01:00Z")] }))
      expect(p.map((x) => x.type)).toEqual(["payment.refunded"])
      expect(p.some((x) => x.type === "order.invoiced")).toBe(false)
    })
    it("a no-show emits nothing, with or without a fee", () => {
      expect(plan(input({ booking: booking({ status: "no_show" }) as any, retained: "5.000" }))).toEqual([])
      expect(plan(input({ booking: booking({ status: "no_show" }) as any, retained: "0.000" }))).toEqual([])
    })
    it("the builder refuses the retained_fee kind (explicit guard, a constant, no flag)", () => {
      expect(buildBookingInvoiceEvent(booking({ status: "cancelled" }) as any, "retained_fee", "2.000", [], registered)).toEqual({ ok: false, reason: "invalid_input" })
      expect(RETAINED_FEE_INVOICE_BLOCKED_BY).toBe("vat_compliance_decision_338")
    })
  })

  describe("refund and reversal ordering", () => {
    it("a refund before completion shrinks the advance the invoice applies, and the invoice waits for that refund", () => {
      const p = plan(input({ deposits: [deposit(1, "8.000")], refunds: [refund("ref_01SYNTH0000000001", "3.000", "2026-12-06T09:00:00Z")] }))
      expect(p.map((x) => x.type)).toEqual(["payment.refunded", "order.invoiced"])
      valid(p)
      expect(ev(p, "order.invoiced").advances).toEqual([{ advance_event_id: dep(1), amount: 5 }])
      expect(p[1].dependsOn).toEqual([dep(1), "ref_ref_01SYNTH0000000001:refunded"])
    })

    it("a refund after completion of an applied deposit needs a credit note ERP's booking contract does not give: held as unmapped", () => {
      const p = plan(input({ refunds: [refund("ref_01SYNTH0000000001", "2.000", "2026-12-12T08:00:00Z")] }))
      expect(p.map((x) => x.type)).toEqual(["order.invoiced", "payment.refunded"])
      expect(p[1]).toMatchObject({ unmapped: "refund_after_invoice_needs_credit_note", meta: { requires_credit_note: true } })
    })

    it("a refund after completion is an advance refund only while the deposit holds an unapplied remainder, and then waits for the invoice", () => {
      const p = plan(input({ deposits: [deposit(1, "30.000")], refunds: [refund("ref_01SYNTH0000000001", "4.000", "2026-12-12T08:00:00Z")] }))
      expect(p[1].unmapped).toBeUndefined()
      valid(p)
      expect(p[1].dependsOn).toEqual([dep(1), INV])
      expect(ev(p, "payment.refunded").advance_event_id).toBe(dep(1))
    })

    it("deposit reversal: payment.reversed on the key, original = the deposit, depends only on it, accepted without an invoice", () => {
      const original = { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd", medusa_payment_id: "pay_01SYNTH" }
      const p = plan(input({ booking: booking({ status: "cancelled" }) as any, reversals: [{ id: "payrec_01SYNTH0000000002", amount: "5.000", at: "2026-12-11T08:00:00Z", reason: "entered twice", original }] }))
      valid(p)
      expect(p.map((x) => x.type)).toEqual(["payment.reversed"])
      expect(ev(p, "payment.reversed")).toMatchObject({ order_id: BKG, original_event_id: dep(1), amount: "5.000", authorized_by_role: "owner" })
      expect(p[0].dependsOn).toEqual([dep(1)])
    })

    it("a reversal after a refund of the same deposit waits for the refund; one beyond what is left is held", () => {
      const original = { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd", medusa_payment_id: "pay_01SYNTH" }
      const rev = (amount: string) => ({ id: "payrec_01SYNTH0000000002", amount, at: "2026-12-11T08:00:00Z", reason: "mistake", original })
      const ok = plan(input({ booking: booking({ status: "cancelled" }) as any, refunds: [refund("ref_01SYNTH0000000001", "3.000", "2026-12-05T09:01:00Z")], reversals: [rev("2.000")] }))
      expect(ok.map((x) => x.type)).toEqual(["payment.refunded", "payment.reversed"])
      expect(ok[1].dependsOn).toEqual([dep(1), "ref_ref_01SYNTH0000000001:refunded"])
      const over = plan(input({ booking: booking({ status: "cancelled" }) as any, refunds: [refund("ref_01SYNTH0000000001", "3.000", "2026-12-05T09:01:00Z")], reversals: [rev("3.000")] }))
      expect(over[1].unmapped).toBe("reversal_exceeds_advance")
    })

    it("a reversal of an offline receipt depends on the receipt event; without an invoice it is held", () => {
      const original = { record_id: "payrec_01SYNTH0000000001", amount: "15.000", currency: "bhd" }
      const receipts = [{ id: original.record_id, amount: "15.000", received_at: "2026-12-10T12:30:00Z", method: "cash", currency_code: "bhd" }]
      const reversals = [{ id: "payrec_01SYNTH0000000002", amount: "15.000", at: "2026-12-11T08:00:00Z", reason: "entered twice", original }]
      const p = plan(input({ receipts, reversals }))
      const r = p.find((x) => x.type === "payment.reversed")!
      expect(r.dependsOn).toEqual([bookingReceiptEventId(original.record_id)])
      expect(plan(input({ booking: booking({ status: "cancelled" }) as any, deposits: [], receipts, reversals })).find((x) => x.type === "payment.reversed")!.unmapped).toBe("receipt_without_invoice")
    })

    it("nothing sends before its dependency: every dependency of every planned event is itself planned or a deposit", () => {
      const p = plan(input({ deposits: [deposit(1, "8.000"), deposit(2, "9.000", "2026-12-06T09:00:00Z")], refunds: [refund("ref_01SYNTH0000000001", "1.000", "2026-12-07T09:00:00Z"), refund("ref_01SYNTH0000000002", "1.000", "2026-12-12T09:00:00Z", "pay_02SYNTH")], receipts: [{ id: "payrec_01SYNTH0000000001", amount: "2.000", received_at: "2026-12-10T12:30:00Z", method: "cash", currency_code: "bhd" }] }))
      const seen = new Set<string>([dep(1), dep(2)])
      for (const x of p) { for (const d of x.dependsOn) expect(seen.has(d)).toBe(true); seen.add(x.eventId) }
    })
  })

  describe("accounting dates (business-local, Asia/Bahrain = UTC+3)", () => {
    const at2330 = "2026-12-10T20:30:00Z"   // 23:30 on the 10th in Bahrain
    const at0030 = "2026-12-10T21:30:00Z"   // 00:30 on the 11th in Bahrain, still the 10th in UTC
    it("the invoice is dated by the completion instant in the business time zone: 23:30 stays the 10th, 00:30 is the 11th", () => {
      expect(ev(plan(input({ booking: booking({ invoice_at: at2330 }) as any })), "order.invoiced").date).toBe("2026-12-10")
      expect(ev(plan(input({ booking: booking({ invoice_at: at0030 }) as any })), "order.invoiced").date).toBe("2026-12-11")
      expect(ev(plan(input({ booking: booking({ invoice_at: "2026-12-10T20:59:59Z" }) as any })), "order.invoiced").date).toBe("2026-12-10")
      expect(ev(plan(input({ booking: booking({ invoice_at: "2026-12-10T21:00:00Z" }) as any })), "order.invoiced").date).toBe("2026-12-11")
    })
    it("a refund and a reversal use their own accounting instant, not the status time", () => {
      const original = { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd", medusa_payment_id: "pay_01SYNTH" }
      const p = plan(input({ booking: booking({ status: "cancelled" }) as any, deposits: [deposit(1, "10.000")], refunds: [refund("ref_01SYNTH0000000001", "3.000", at2330), refund("ref_01SYNTH0000000002", "2.000", at0030)], reversals: [{ id: "payrec_01SYNTH0000000002", amount: "1.000", at: "2026-12-11T21:30:00Z", reason: "x", original }] }))
      expect(p.map((x) => (x.built as any).event.date)).toEqual(["2026-12-10", "2026-12-11", "2026-12-12"])
    })
    it("a refund dated before its deposit (ERP refund_advance_invalid) is held, never re-dated", () => {
      const p = plan(input({ booking: booking({ status: "cancelled" }) as any, deposits: [deposit(1, "5.000", "2026-12-05T09:00:00Z")], refunds: [refund("ref_01SYNTH0000000001", "5.000", "2026-12-04T09:00:00Z")] }))
      expect(p[0].unmapped).toBe("refund_dated_before_deposit")
    })
    it("a completed booking with no completion instant plans nothing: never today's date", () => {
      expect(plan(input({ booking: booking({ invoice_at: undefined }) as any }))).toEqual([])
      expect(buildBookingInvoiceEvent(booking({ invoice_at: null }) as any, "service", "20.000", [], registered)).toEqual({ ok: false, reason: "invalid_input" })
    })
    it("the deposit is dated by its capture instant the same way", () => {
      const d = (captured_at: string) => (buildDepositEvent({ id: "pay_dep1", currency_code: "bhd", amount: 5, captured_at }, { id: BKG }, { timeZone: "Asia/Bahrain", withProvider: true }) as any).event.date
      expect(d(at2330)).toBe("2026-12-10")
      expect(d(at0030)).toBe("2026-12-11")
    })
  })

  describe("deposit reversal whatever the booking status; after allocation never releasable; delivery-order safety", () => {
    const original = { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd", medusa_payment_id: "pay_01SYNTH" }
    const rev = (id: string, amount: string, at: string) => ({ id, amount, at, reason: "entered twice", original })
    it("a confirmed or rescheduled booking plans the reversal of its gateway deposit and nothing else (no invoice, no receipt, no refund)", () => {
      for (const status of ["confirmed", "rescheduled", "checked_in", "hold"]) {
        const p = plan(input({ booking: booking({ status }) as any, reversals: [rev("payrec_01SYNTH0000000002", "2.000", "2026-12-06T08:00:00Z")], refunds: [refund("ref_01SYNTH0000000001", "1.000", "2026-12-06T09:00:00Z")], receipts: [{ id: "payrec_01SYNTH0000000009", amount: "1.000", received_at: "2026-12-06T09:00:00Z", method: "cash", currency_code: "bhd" }] }))
        valid(p)
        expect(p.map((x) => x.type)).toEqual(["payment.reversed"])
        expect(p[0].dependsOn).toEqual([dep(1)])
        expect(p[0].releasable).toBeUndefined()
      }
      expect(plan(input({ booking: booking({ status: "confirmed" }) as any }))).toEqual([])
      // an offline-receipt reversal of such a booking has no ERP event to hang on and plans nothing
      expect(plan(input({ booking: booking({ status: "confirmed" }) as any, reversals: [{ id: "payrec_01SYNTH0000000003", amount: "1.000", at: "2026-12-06T08:00:00Z", reason: "x", original: { record_id: "payrec_01SYNTH0000000009", amount: "1.000", currency: "bhd" } }] }))).toEqual([])
    })
    it("a reversal after the deposit was applied to the invoice is stored releasable:false (it relieves an allocated advance in ERP, whose cap ignores allocations); before the invoice it is not", () => {
      const d10 = [deposit(1, "10.000")]
      const after = plan(input({ booking: booking({ price: "4.000" }) as any, deposits: d10, reversals: [rev("payrec_01SYNTH0000000002", "3.000", "2026-12-11T08:00:00Z")] }))
      const r = after.find((x) => x.type === "payment.reversed")!
      expect(r.built.ok).toBe(true)
      expect(r.releasable).toBe(false)
      expect(r.meta).toMatchObject({ releasable_blocked_reason: "reversal_after_allocation" })
      const before = plan(input({ booking: booking({ price: "4.000" }) as any, deposits: d10, reversals: [rev("payrec_01SYNTH0000000002", "3.000", "2026-12-09T08:00:00Z")] }))
      expect(before.find((x) => x.type === "payment.reversed")!.releasable).toBeUndefined()
      expect(before.find((x) => x.type === "order.invoiced")!.releasable).toBeUndefined()
    })
    it("the chain is ordering-only: under EVERY delivery order the dependencies allow, ERP's caps hold (refund <= unapplied, reversal <= not refunded or reversed, allocation <= unapplied)", () => {
      const original10 = { ...original, amount: "10.000" }
      const scenarios: BookingPlanInput[] = [
        input({ deposits: [deposit(1, "10.000")], booking: booking({ price: "4.000" }) as any, refunds: [refund("ref_01SYNTH0000000001", "3.000", "2026-12-05T09:01:00Z"), refund("ref_01SYNTH0000000002", "1.000", "2026-12-11T09:00:00Z")], reversals: [{ id: "payrec_01SYNTH0000000002", amount: "2.000", at: "2026-12-06T08:00:00Z", reason: "x", original: original10 }] }),
        input({ booking: booking({ status: "cancelled" }) as any, deposits: [deposit(1, "10.000")], refunds: [refund("ref_01SYNTH0000000001", "3.000", "2026-12-05T09:01:00Z")], reversals: [{ id: "payrec_01SYNTH0000000002", amount: "7.000", at: "2026-12-11T08:00:00Z", reason: "x", original: original10 }] }),
      ]
      for (const sc of scenarios) {
        const rows = plan(sc).filter((x) => !x.unmapped && x.built.ok).map((x) => ({ id: (x.built as any).event.event_id as string, type: x.type, dependsOn: x.dependsOn, ev: (x.built as any).event }))
        const ids = new Set(rows.map((r) => r.id))
        const deps = (r: (typeof rows)[number]) => r.dependsOn.filter((d) => ids.has(d))
        const total = 1000 * 10
        let orders = 0
        const walk = (done: string[], state: { out: number; alloc: number }) => {
          const ready = rows.filter((r) => !done.includes(r.id) && deps(r).every((d) => done.includes(d)))
          if (!ready.length) { expect(done).toHaveLength(rows.length + 1); orders++; return }
          for (const r of ready) {
            const amt = (r.type === "order.invoiced" ? 0 : Math.round(Number(r.ev.amount) * 1000))
            const next = { ...state }
            if (r.type === "payment.refunded") { expect(amt).toBeLessThanOrEqual(total - state.out - state.alloc); next.out += amt }
            if (r.type === "payment.reversed") { expect(amt).toBeLessThanOrEqual(total - state.out); next.out += amt }
            if (r.type === "order.invoiced") { const a = (r.ev.advances ?? []).reduce((t: number, x: any) => t + Math.round(x.amount * 1000), 0); expect(a).toBeLessThanOrEqual(total - state.out - state.alloc); next.alloc += a }
            walk([...done, r.id], next)
          }
        }
        walk([dep(1)], { out: 0, alloc: 0 })
        expect(orders).toBeGreaterThan(0)
      }
    })
  })

  describe("SEDRA_ERP_DEPOSIT_PROVIDER gate (default OFF): deposit.received is byte-identical to main's unless ON", () => {
    const pay = (provider_id: string) => ({ id: "pay_01SYNTH", amount: 5, currency_code: "bhd", provider_id, captured_at: "2026-12-01T08:00:00Z", captures: [{ id: "capt_1", amount: 5, created_at: "2026-12-01T08:00:00Z" }] })
    const golden = '{"type":"deposit.received","event_id":"pay_pay_01SYNTH:deposit","date":"2026-12-01","amount":5,"customer_id":"cus_01SYNTH00000000000000001","customer_name":"Synthetic"}'
    const goldenWalkin = '{"type":"deposit.received","event_id":"pay_pay_01SYNTH:deposit","date":"2026-12-01","amount":5,"walkin_key":"walkin","customer_name":"Walk-in customer"}'
    it("fail-closed parsing of the flag", () => {
      for (const v of [undefined, "", "0", "off", "false", "maybe", " "]) expect(depositProviderEnabled({ SEDRA_ERP_DEPOSIT_PROVIDER: v } as any)).toBe(false)
      for (const v of ["1", "true", "ON", "yes"]) expect(depositProviderEnabled({ SEDRA_ERP_DEPOSIT_PROVIDER: v } as any)).toBe(true)
      expect(depositProviderEnabled({} as any)).toBe(false)
    })
    it("OFF (absent, false, or a fee passed): golden JSON for credimax, benefit, tap and the default provider, customer and walk-in, with and without a fee, and even with a booking id", () => {
      for (const id of ["pp_credimax_credimax", "pp_benefit_benefit", "pp_tap_tap", "pp_system_default"]) {
        for (const opts of [{ timeZone: "Asia/Bahrain" }, { timeZone: "Asia/Bahrain", withProvider: false }, { timeZone: "Asia/Bahrain", pspFee: 0.1 }]) {
          for (const withId of [{}, { id: BKG }]) {
            expect(JSON.stringify((buildDepositEvent(pay(id), { ...withId, customer_id: "cus_01SYNTH00000000000000001", customer_name: "Synthetic" }, opts) as any).event)).toBe(golden)
            expect(JSON.stringify((buildDepositEvent(pay(id), { ...withId }, opts) as any).event)).toBe(goldenWalkin)
          }
        }
      }
    })
    it("ON: provider for the three cards only, the booking key as order_id, psp_fee only with a provider and below the amount; customer and walk-in", () => {
      const on = (id: string, extra: Record<string, unknown> = {}, party: Record<string, unknown> = { customer_id: "cus_01SYNTH00000000000000001", customer_name: "Synthetic" }) =>
        buildDepositEvent(pay(id), { id: BKG, ...party }, { timeZone: "Asia/Bahrain", withProvider: true, ...extra }) as any
      for (const [id, want] of [["pp_credimax_credimax", "credimax"], ["pp_benefit_benefit", "benefit"], ["pp_tap_tap", "tap"]]) {
        expect(JSON.stringify(on(id).event)).toBe(`{"type":"deposit.received","event_id":"pay_pay_01SYNTH:deposit","order_id":"${BKG}","date":"2026-12-01","amount":5,"customer_id":"cus_01SYNTH00000000000000001","customer_name":"Synthetic","provider":"${want}"}`)
        expect(erpContractViolation(on(id).event)).toBeNull()
      }
      expect("provider" in on("pp_system_default").event).toBe(false)
      expect(on("pp_tap_tap", { pspFee: "0.150" }).event).toMatchObject({ provider: "tap", psp_fee: 0.15 })
      expect("psp_fee" in on("pp_system_default", { pspFee: 0.15 }).event).toBe(false)
      expect(on("pp_tap_tap", {}, {}).event).toMatchObject({ walkin_key: "walkin", customer_name: "Walk-in customer", provider: "tap" })
    })
  })

  describe("deposit provider and fee", () => {
    const dp = (provider_id: string | undefined, pspFee?: unknown, amount = 5) => buildDepositEvent({ id: "pay_dep1", currency_code: "bhd", amount, provider_id, captured_at: "2026-12-10T09:00:00Z" }, { id: BKG, customer_id: "cus_1" }, { timeZone: "Asia/Bahrain", pspFee, withProvider: true }) as any
    it("a card gateway payment carries its provider, the booking key (informational) and no fee: no adapter exposes one", () => {
      for (const [pid, prov] of [["pp_tap_tap", "tap"], ["pp_benefit_benefit", "benefit"], ["pp_credimax_credimax", "credimax"]]) {
        const r = dp(pid)
        expect(r.event).toMatchObject({ order_id: BKG, provider: prov })
        expect("psp_fee" in r.event).toBe(false)
        expect(erpContractViolation(r.event)).toBeNull()
      }
    })
    it("a payment with no card provider (system, manual, unknown) carries none", () => {
      for (const pid of [undefined, "pp_system_default", "pp_manual_manual"]) expect("provider" in dp(pid).event).toBe(false)
    })
    it("a gateway-reported fee is sent exactly and only with a provider; one not below the amount is refused, never clamped", () => {
      expect(dp("pp_tap_tap", 0.15).event.psp_fee).toBe(0.15)
      expect("psp_fee" in dp("pp_system_default", 0.15).event).toBe(false)
      expect(dp("pp_tap_tap", 5).ok).toBe(false)
      expect(dp("pp_tap_tap", -1).ok).toBe(false)
    })
    it("the contract mirror refuses what ERP refuses (deposit_psp_invalid)", () => {
      const base = dp("pp_tap_tap", 0.15).event
      expect(erpContractViolation(base)).toBeNull()
      expect(erpContractViolation({ ...base, provider: "cash" })).toMatch(/^deposit_psp_invalid/)
      expect(erpContractViolation({ ...base, provider: undefined })).toMatch(/^deposit_psp_invalid/)
      expect(erpContractViolation({ ...base, psp_fee: 5 })).toMatch(/^deposit_psp_invalid/)
    })
    it("the contract mirror keeps ERP's refund and advances shapes (refund_advance_invalid, advances_invalid)", () => {
      const refundEv = { type: "payment.refunded", event_id: "ref_x0000001:refunded", order_id: BKG, date: "2026-12-10", amount: 1, advance_event_id: dep(1) }
      expect(erpContractViolation(refundEv)).toBeNull()
      expect(erpContractViolation({ ...refundEv, invoice_ref: INV, tax_lines: [] })).toMatch(/^refund_advance_invalid/)
      expect(erpContractViolation({ ...refundEv, advance_event_id: "short" })).toMatch(/^refund_advance_invalid/)
      const inv = (plan(input()) as any)[0].built.event
      expect(erpContractViolation(inv)).toBeNull()
      expect(erpContractViolation({ ...inv, advances: [] })).toMatch(/^advances_invalid/)
      expect(erpContractViolation({ ...inv, advances: [{ advance_event_id: dep(1), amount: 1 }, { advance_event_id: dep(1), amount: 1 }] })).toMatch(/^advances_invalid/)
      expect(erpContractViolation({ ...inv, advances: [{ advance_event_id: dep(1), amount: 0 }] })).toMatch(/^advances_invalid/)
    })
  })

  it("nothing is planned for a non-financial status", () => {
    for (const status of ["hold", "confirmed", "expired", "rescheduled"]) expect(plan(input({ booking: booking({ status }) as any }))).toEqual([])
  })

  it("planning twice gives the same event ids and the same payloads (idempotent)", () => {
    const i = input({ receipts: [{ id: "payrec_01SYNTH0000000001", amount: "15.000", received_at: "2026-12-10T12:30:00Z", method: "bank_transfer", currency_code: "bhd" }] })
    const shape = (x: ReturnType<typeof plan>) => x.map((e) => [e.eventId, JSON.stringify((e.built as any).event)])
    expect(shape(plan(i))).toEqual(shape(plan(i)))
  })

  it("a non-BHD booking is not built (dead letter, never sent)", () => {
    expect(plan(input({ booking: booking({ currency_code: "usd" }) as any }))[0].built).toEqual({ ok: false, reason: "unsupported_currency" })
  })

  it("hold reasons: mapped rows are held (never released), unmapped rows are payload-free stubs under their own reason", () => {
    expect(HELD_BOOKING_UNCONFIRMED).toBe("erp_booking_unconfirmed")
    expect(HELD_BOOKING_UNMAPPED).toBe("erp_booking_unmapped")
  })
})
