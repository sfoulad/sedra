import { erpContractViolation } from "../erp/events"
import { HELD_BOOKING_UNCONFIRMED, bookingKey, bookingInvoicedEventId, bookingReceiptEventId, planBookingEvents, splitBookingPrice, type BookingPlanInput } from "../erp/booking-wire"

/** SYNTHETIC cases: invented booking amounts to exercise the mapping through the contract validator. No provider or ledger data. */
const booking = (over: Record<string, unknown> = {}) => ({
  id: "bkg_01SYNTH0000000000000000001", service_id: "bsvc_01SYNTH000000000000000001", customer_id: "cus_01SYNTH00000000000000001", guest: null,
  price: "20.000", currency_code: "bhd", tax_inclusive: true, starts_at: "2026-12-10T10:00:00Z", created_at: "2026-12-01T08:00:00Z", invoice_at: "2026-12-10T12:00:00Z", status: "completed", paid_amount: "5.000", ...over,
})
const input = (over: Partial<BookingPlanInput> = {}): BookingPlanInput => ({
  booking: booking() as any, retained: "0.000", depositAdvance: "5.000", depositEventIds: ["pay_pay_01SYNTH:deposit"], receipts: [], refunds: [], reversals: [], cancelledAt: "2026-12-05T09:00:00Z", ...over,
})
const registered = { timeZone: "Asia/Bahrain", vatRegistered: true }
const unregistered = { timeZone: "Asia/Bahrain", vatRegistered: false }
const plan = (i: BookingPlanInput, o = registered) => planBookingEvents(i, o)
const valid = (p: ReturnType<typeof plan>) => p.forEach((x) => { expect(x.built.ok).toBe(true); expect(erpContractViolation((x.built as any).event)).toBeNull() })

describe("booking financial lifecycle mapping (synthetic)", () => {
  it("the booking id is the key (already prefixed bkg_), and a bare id is prefixed once", () => {
    expect(bookingKey("bkg_abc")).toBe("bkg_abc")
    expect(bookingKey("abc")).toBe("bkg_abc")
    expect(bookingInvoicedEventId("bkg_abc")).toBe("inv_bkg_abc:invoiced")
  })

  it("completion: one order.invoiced on the key for the full price, net of VAT, with the deposit recorded as Core's own advance figure", () => {
    const p = plan(input())
    expect(p.map((x) => x.type)).toEqual(["order.invoiced"])
    valid(p)
    const ev = (p[0].built as any).event
    expect(ev).toMatchObject({ order_id: "bkg_01SYNTH0000000000000000001", event_id: "inv_bkg_01SYNTH0000000000000000001:invoiced", customer_id: "cus_01SYNTH00000000000000001", date: "2026-12-10" })
    expect(ev.lines).toEqual([{ sku: "bsvc_01SYNTH000000000000000001", qty: 1, price: 18.182 }])
    const core = (p[0].built as any).core
    expect(core).toMatchObject({ kind: "service", vat_treatment: "service_standard", deposit_advance: "5.000", item_tax_total: 1.818 })
    expect(p[0].meta.waits_on).toEqual(["Q3"])
  })

  it("an unregistered business invoices the price with no VAT; a guest booking is a walk-in", () => {
    const p = plan(input({ booking: booking({ customer_id: null }) as any }), unregistered)
    valid(p)
    const ev = (p[0].built as any).event
    expect(ev.lines[0].price).toBe(20)
    expect(ev.walkin_key).toBe("walkin")
    expect((p[0].built as any).core.item_tax_total).toBe(0)
  })

  it("splits an exclusive price on top, exactly (BHD 3 decimals)", () => {
    expect(splitBookingPrice("20.000", false, true)).toEqual({ net: 20, tax: 2 })
    expect(splitBookingPrice("11.000", true, true)).toEqual({ net: 10, tax: 1 })
    expect(splitBookingPrice("11.000", true, false)).toEqual({ net: 11, tax: 0 })
  })

  it("balance: each offline receipt is a payment.captured on the key after the invoice", () => {
    const p = plan(input({ receipts: [{ id: "payrec_01SYNTH0000000001", amount: "15.000", received_at: "2026-12-10T12:30:00Z", method: "cash", currency_code: "bhd" }] }))
    expect(p.map((x) => x.type)).toEqual(["order.invoiced", "payment.captured"])
    valid(p)
    expect((p[1].built as any).event).toMatchObject({ order_id: "bkg_01SYNTH0000000000000000001", event_id: bookingReceiptEventId("payrec_01SYNTH0000000001"), amount: 15, provider: "cash" })
    expect(p[1].dependsOn).toEqual([bookingInvoicedEventId("bkg_01SYNTH0000000000000000001")])
  })

  it("cancellation with a full refund: order.cancelled then payment.refunded, the refund after the deposit and the cancellation", () => {
    const p = plan(input({ booking: booking({ status: "cancelled" }) as any, refunds: [{ id: "ref_01SYNTH0000000001", amount: "5.000", created_at: "2026-12-05T09:01:00Z" }] }))
    expect(p.map((x) => x.type)).toEqual(["order.cancelled", "payment.refunded"])
    valid(p)
    expect(p[0].meta.waits_on).toEqual(["Q2"])
    expect(p[1].dependsOn).toEqual(["inv_bkg_01SYNTH0000000000000000001:cancelled", "pay_pay_01SYNTH:deposit"])
    expect((p[1].built as any).event).toMatchObject({ order_id: "bkg_01SYNTH0000000000000000001", amount: 5 })
  })

  it("cancellation with a retained fee: an invoice for the fee only (not the price), VAT treatment flagged for compliance, and no credit note of it", () => {
    const p = plan(input({ booking: booking({ status: "cancelled" }) as any, retained: "2.000", refunds: [{ id: "ref_01SYNTH0000000002", amount: "3.000", created_at: "2026-12-05T09:01:00Z" }] }))
    expect(p.map((x) => x.type)).toEqual(["order.invoiced", "payment.refunded"])
    valid(p)
    const core = (p[0].built as any).core
    expect(core).toMatchObject({ kind: "retained_fee", vat_treatment: "needs_compliance_validation", item_subtotal: 1.818 })
    expect(p[0].meta).toMatchObject({ vat_treatment: "needs_compliance_validation", waits_on: ["Q3", "Q5"] })
    expect(p.some((x) => x.type === "order.cancelled")).toBe(false)
  })

  it("no-show: the retained fee is invoiced, nothing when no fee is retained", () => {
    const fee = plan(input({ booking: booking({ status: "no_show" }) as any, retained: "5.000" }))
    expect(fee.map((x) => x.type)).toEqual(["order.invoiced"])
    valid(fee)
    expect((fee[0].built as any).core.kind).toBe("retained_fee")
    expect(plan(input({ booking: booking({ status: "no_show" }) as any, retained: "0.000" }))).toEqual([])
  })

  it("nothing is planned for a free cancellation with nothing paid, or for a non-financial status", () => {
    expect(plan(input({ booking: booking({ status: "cancelled", paid_amount: "0.000" }) as any }))).toEqual([])
    for (const status of ["hold", "confirmed", "expired", "rescheduled"]) expect(plan(input({ booking: booking({ status }) as any }))).toEqual([])
  })

  it("reversal: payment.reversed on the key, original = the receipt event (or the gateway deposit event), waits only for it", () => {
    const original = { record_id: "payrec_01SYNTH0000000001", amount: "15.000", currency: "bhd" }
    const p = plan(input({
      receipts: [{ id: original.record_id, amount: "15.000", received_at: "2026-12-10T12:30:00Z", method: "cash", currency_code: "bhd" }],
      reversals: [{ id: "payrec_01SYNTH0000000002", amount: "15.000", created_at: "2026-12-11T08:00:00Z", reason: "entered twice", original }],
    }))
    const rev = p.find((x) => x.type === "payment.reversed")!
    valid(p)
    expect((rev.built as any).event).toMatchObject({ order_id: "bkg_01SYNTH0000000000000000001", original_event_id: bookingReceiptEventId(original.record_id), amount: "15.000", authorized_by_role: "owner" })
    expect(rev.dependsOn).toEqual([bookingReceiptEventId(original.record_id)])
    expect(rev.meta.waits_on).toEqual(["Q4"])
    const gw = plan(input({ reversals: [{ id: "payrec_01SYNTH0000000003", amount: "5.000", created_at: "2026-12-11T08:00:00Z", reason: "mistake", original: { ...original, amount: "5.000", medusa_payment_id: "pay_01SYNTH" } }] }))
    expect(((gw.find((x) => x.type === "payment.reversed")!.built) as any).event.original_event_id).toBe("pay_pay_01SYNTH:deposit")
  })

  it("a reversal larger than its receipt cannot be built (no event is invented)", () => {
    const p = plan(input({ reversals: [{ id: "payrec_01SYNTH0000000004", amount: "9.000", created_at: "2026-12-11T08:00:00Z", reason: "x", original: { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd" } }] }))
    expect(p.find((x) => x.type === "payment.reversed")!.built.ok).toBe(false)
  })

  it("a refund after completion is planned but flagged as needing a credit note (ERP answer Q2)", () => {
    const p = plan(input({ refunds: [{ id: "ref_01SYNTH0000000005", amount: "2.000", created_at: "2026-12-12T08:00:00Z" }] }))
    expect(p.find((x) => x.type === "payment.refunded")!.meta).toMatchObject({ requires_credit_note: true, waits_on: ["Q2"] })
  })

  it("planning twice gives the same event ids (idempotent)", () => {
    const i = input({ receipts: [{ id: "payrec_01SYNTH0000000001", amount: "15.000", received_at: "2026-12-10T12:30:00Z", method: "bank_transfer", currency_code: "bhd" }] })
    const ids = (x: ReturnType<typeof plan>) => x.map((e) => (e.built as any).event.event_id)
    expect(ids(plan(i))).toEqual(ids(plan(i)))
  })

  it("a non-BHD booking is not built (dead letter, never sent)", () => {
    expect(plan(input({ booking: booking({ currency_code: "usd" }) as any }))[0].built).toEqual({ ok: false, reason: "unsupported_currency" })
  })

  it("every row is held under one reason: the delivery job picks only pending rows", () => {
    expect(HELD_BOOKING_UNCONFIRMED).toBe("erp_booking_unconfirmed")
  })
})
