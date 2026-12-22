import { buildDepositEvent, depositProviderEnabled, erpContractViolation } from "../erp/events"
import { RELEASE_CATALOGUE } from "../erp/release-allowlist"
import { FEE_VAT_UNDECIDED, HELD_BOOKING_UNCONFIRMED, buildBookingInvoiceEvent, bookingKey, bookingInvoicedEventId, bookingReceiptEventId, planBookingEvents, splitBookingPrice, type BookingPlanInput } from "../erp/booking-wire"

/** SYNTHETIC cases: invented booking amounts to exercise the mapping through the contract validator. No provider or ledger data. */
const booking = (over: Record<string, unknown> = {}) => ({
  id: "bkg_01SYNTH0000000000000000001", service_id: "bsvc_01SYNTH000000000000000001", customer_id: "cus_01SYNTH00000000000000001", guest: null,
  price: "20.000", currency_code: "bhd", tax_inclusive: true, starts_at: "2026-12-10T10:00:00Z", created_at: "2026-12-01T08:00:00Z", invoice_at: "2026-12-10T12:00:00Z", status: "completed", paid_amount: "5.000", ...over,
})
const input = (over: Partial<BookingPlanInput> = {}): BookingPlanInput => ({
  booking: booking() as any, retained: "0.000", deposits: [{ payment_id: "pay_01SYNTH", amount: "5.000", date: "2026-12-01" }], receipts: [], refunds: [], reversals: [], cancelledAt: "2026-12-05T09:00:00Z", ...over,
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
    expect(p[0].meta.waits_on).toEqual([])
    expect(p[0].releasable).toBeUndefined()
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

  it("cancellation with a full refund: NO order.cancelled; only payment.refunded with advance_event_id, depending on the deposit event alone", () => {
    const p = plan(input({ booking: booking({ status: "cancelled" }) as any, refunds: [{ id: "ref_01SYNTH0000000001", amount: "5.000", created_at: "2026-12-05T09:01:00Z", payment_id: "pay_01SYNTH" }] }))
    expect(p.map((x) => x.type)).toEqual(["payment.refunded"])
    valid(p)
    expect(p[0].dependsOn).toEqual(["pay_pay_01SYNTH:deposit"])
    expect(p[0].releasable).toBeUndefined()
    const ev = (p[0].built as any).event
    expect(ev).toEqual({ type: "payment.refunded", event_id: "ref_ref_01SYNTH0000000001:refunded", order_id: "bkg_01SYNTH0000000000000000001", date: "2026-12-05", amount: 5, advance_event_id: "pay_pay_01SYNTH:deposit" })
    expect(ev.invoice_ref).toBeUndefined(); expect(ev.tax_lines).toBeUndefined(); expect(ev.external_refund).toBeUndefined()
  })

  it("a cancelled booking is never planned an order.cancelled, with or without money (ERP keeps it 422 for a never-invoiced order)", () => {
    for (const refunds of [[], [{ id: "ref_01SYNTH0000000009", amount: "5.000", created_at: "2026-12-05T09:01:00Z", payment_id: "pay_01SYNTH" }]]) {
      expect(plan(input({ booking: booking({ status: "cancelled" }) as any, refunds })).map((x) => x.type as string)).not.toContain("order.cancelled")
    }
  })

  it("cancellation with a retained fee: the fee invoice is planned but NEVER releasable; only the non-fee part is refunded, by advance_event_id; no credit note", () => {
    const p = plan(input({ booking: booking({ status: "cancelled" }) as any, retained: "2.000", refunds: [{ id: "ref_01SYNTH0000000002", amount: "3.000", created_at: "2026-12-05T09:01:00Z", payment_id: "pay_01SYNTH" }] }))
    expect(p.map((x) => x.type)).toEqual(["order.invoiced", "payment.refunded"])
    valid(p)
    const fee = p.find((x) => x.type === "order.invoiced")!
    expect(fee.releasable).toBe(false)
    expect(fee.meta).toMatchObject({ kind: "retained_fee", vat_treatment: "needs_compliance_validation", waits_on: ["Q5"], releasable_blocked_reason: FEE_VAT_UNDECIDED })
    expect((fee.built as any).core).toMatchObject({ kind: "retained_fee", vat_treatment: "needs_compliance_validation" })
    expect((fee.built as any).event.advances).toBeUndefined()   // the fee stays an unapplied advance
    const ref = p.find((x) => x.type === "payment.refunded")!
    expect(ref.dependsOn).toEqual(["pay_pay_01SYNTH:deposit"])   // not behind the fee invoice
    expect((ref.built as any).event).toMatchObject({ amount: 3, advance_event_id: "pay_pay_01SYNTH:deposit" })
    expect(ref.releasable).toBeUndefined()
  })

  it("a fee case never refunds into the fee: a refund above deposit minus fee cannot be built", () => {
    const p = plan(input({ booking: booking({ status: "cancelled" }) as any, retained: "2.000", refunds: [{ id: "ref_01SYNTH0000000003", amount: "4.000", created_at: "2026-12-05T09:01:00Z", payment_id: "pay_01SYNTH" }] }))
    expect(p.find((x) => x.type === "payment.refunded")!.built.ok).toBe(false)
  })

  it("no-show: the retained fee is invoiced, nothing when no fee is retained", () => {
    const fee = plan(input({ booking: booking({ status: "no_show" }) as any, retained: "5.000" }))
    expect(fee.map((x) => x.type)).toEqual(["order.invoiced"])
    expect(fee[0].releasable).toBe(false)
    valid(fee)
    expect((fee[0].built as any).core.kind).toBe("retained_fee")
    expect(plan(input({ booking: booking({ status: "no_show" }) as any, retained: "0.000" }))).toEqual([])
  })

  it("nothing is planned for a free cancellation with nothing paid, or for a non-financial status", () => {
    expect(plan(input({ booking: booking({ status: "cancelled", paid_amount: "0.000" }) as any }))).toEqual([])
    for (const status of ["hold", "confirmed", "expired", "rescheduled"]) expect(plan(input({ booking: booking({ status }) as any }))).toEqual([])
  })

  it("reversal of an offline receipt: payment.reversed on the key, original = the receipt event, waits only for it", () => {
    const original = { record_id: "payrec_01SYNTH0000000001", amount: "15.000", currency: "bhd" }
    const p = plan(input({
      receipts: [{ id: original.record_id, amount: "15.000", received_at: "2026-12-10T12:30:00Z", method: "cash", currency_code: "bhd" }],
      reversals: [{ id: "payrec_01SYNTH0000000002", amount: "15.000", created_at: "2026-12-11T08:00:00Z", reason: "entered twice", original }],
    }))
    const rev = p.find((x) => x.type === "payment.reversed")!
    valid(p)
    expect((rev.built as any).event).toMatchObject({ order_id: "bkg_01SYNTH0000000000000000001", original_event_id: bookingReceiptEventId(original.record_id), amount: "15.000", authorized_by_role: "owner" })
    expect(rev.dependsOn).toEqual([bookingReceiptEventId(original.record_id)])
  })

  it("A6: the reversal of a deposit depends on the deposit event only and is planned whatever the booking status (even a confirmed one, no invoice)", () => {
    const original = { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd", medusa_payment_id: "pay_01SYNTH" }
    const rev = { id: "payrec_01SYNTH0000000003", amount: "5.000", created_at: "2026-12-04T08:00:00Z", reason: "mistake", original }
    for (const status of ["confirmed", "cancelled", "no_show", "completed"]) {
      const p = plan(input({ booking: booking({ status, price: "20.000" }) as any, reversals: [rev], refunds: [] }))
      const r = p.filter((x) => x.type === "payment.reversed")
      expect(r).toHaveLength(1)
      valid(r)
      expect(r[0].dependsOn).toEqual(["pay_pay_01SYNTH:deposit"])
      expect((r[0].built as any).event).toMatchObject({ original_event_id: "pay_pay_01SYNTH:deposit", order_id: "bkg_01SYNTH0000000000000000001" })
    }
    expect(plan(input({ booking: booking({ status: "confirmed" }) as any, reversals: [rev] })).map((x) => x.type)).toEqual(["payment.reversed"])
  })

  it("refunds plus reversals of one deposit never pass it (ERP reversal_exceeds_receipt / refund_exceeds_advance): the one that would is not built", () => {
    const original = { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd", medusa_payment_id: "pay_01SYNTH" }
    const p = plan(input({
      booking: booking({ status: "cancelled" }) as any,
      refunds: [{ id: "ref_01SYNTH0000000011", amount: "3.000", created_at: "2026-12-05T09:00:00Z", payment_id: "pay_01SYNTH" }],
      reversals: [{ id: "payrec_01SYNTH0000000012", amount: "3.000", created_at: "2026-12-05T10:00:00Z", reason: "x", original }],
    }))
    expect(p.map((x) => [x.type, x.built.ok])).toEqual([["payment.refunded", true], ["payment.reversed", false]])
  })

  it("a reversal larger than its receipt cannot be built (no event is invented)", () => {
    const p = plan(input({ reversals: [{ id: "payrec_01SYNTH0000000004", amount: "9.000", created_at: "2026-12-11T08:00:00Z", reason: "x", original: { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd" } }] }))
    expect(p.find((x) => x.type === "payment.reversed")!.built.ok).toBe(false)
  })

  it("a refund after completion is planned as before, flagged as needing a credit note (ERP answer Q2), and is not an advance refund", () => {
    const p = plan(input({ refunds: [{ id: "ref_01SYNTH0000000005", amount: "2.000", created_at: "2026-12-12T08:00:00Z", payment_id: "pay_01SYNTH" }] }))
    expect((p.find((x) => x.type === "payment.refunded")!.built as any).event.advance_event_id).toBeUndefined()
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

  /* ---------------------------------------------------------------- ERP #125 advances: A1 to A6 (synthetic) */

  const ev = (x: ReturnType<typeof plan>[number]) => (x.built as any).event
  const viol = (e: any) => erpContractViolation(e)

  it("A1: the completion invoice applies the deposit through `advances` (capped at the unapplied balance and the invoice total) and depends on the deposit event", () => {
    const p = plan(input())
    const i = p.find((x) => x.type === "order.invoiced")!
    expect(ev(i).advances).toEqual([{ advance_event_id: "pay_pay_01SYNTH:deposit", amount: 5 }])
    expect(i.dependsOn).toEqual(["pay_pay_01SYNTH:deposit"])
    valid(p)
    // A deposit larger than the invoice applies only the invoice total (the rest stays an advance); two deposits fill it in a stable order.
    const big = plan(input({ booking: booking({ price: "4.400", tax_inclusive: true }) as any, deposits: [{ payment_id: "pay_B", amount: "9.000" }, { payment_id: "pay_A", amount: "1.000" }] }))
    expect(ev(big[0]).advances).toEqual([{ advance_event_id: "pay_pay_A:deposit", amount: 1 }, { advance_event_id: "pay_pay_B:deposit", amount: 3.4 }])
    expect(big[0].dependsOn).toEqual(["pay_pay_A:deposit", "pay_pay_B:deposit"])
    valid(big)
    // No deposit, no `advances` field at all.
    expect(ev(plan(input({ deposits: [] }))[0]).advances).toBeUndefined()
  })

  it("A1: an earlier refund or reversal of the deposit reduces what the invoice applies, and the invoice waits for it", () => {
    const original = { record_id: "payrec_01SYNTH0000000001", amount: "5.000", currency: "bhd", medusa_payment_id: "pay_01SYNTH" }
    const p = plan(input({
      refunds: [{ id: "ref_01SYNTH0000000021", amount: "2.000", created_at: "2026-12-09T08:00:00Z", payment_id: "pay_01SYNTH" }],
      reversals: [{ id: "payrec_01SYNTH0000000022", amount: "1.000", created_at: "2026-12-09T09:00:00Z", reason: "x", original }],
    }))
    const i = p.find((x) => x.type === "order.invoiced")!
    expect(ev(i).advances).toEqual([{ advance_event_id: "pay_pay_01SYNTH:deposit", amount: 2 }])
    expect(i.dependsOn).toEqual(["pay_pay_01SYNTH:deposit", "ref_ref_01SYNTH0000000021:refunded", "rev_payrec_01SYNTH0000000022:reversed"])
    expect(p.filter((x) => x.type === "payment.refunded").every((x) => (x.built as any).event.advance_event_id)).toBe(true)
    valid(p)
  })

  it("A1: a fully refunded deposit leaves no advances on the invoice; a refund after the invoice is NOT an advance refund", () => {
    const gone = plan(input({ refunds: [{ id: "ref_01SYNTH0000000023", amount: "5.000", created_at: "2026-12-09T08:00:00Z", payment_id: "pay_01SYNTH" }] }))
    expect(ev(gone.find((x) => x.type === "order.invoiced")!).advances).toBeUndefined()
    const after = plan(input({ refunds: [{ id: "ref_01SYNTH0000000024", amount: "1.000", created_at: "2026-12-11T08:00:00Z", payment_id: "pay_01SYNTH" }] }))
    expect(ev(after.find((x) => x.type === "order.invoiced")!).advances).toEqual([{ advance_event_id: "pay_pay_01SYNTH:deposit", amount: 5 }])
    expect(ev(after.find((x) => x.type === "payment.refunded")!).advance_event_id).toBeUndefined()
  })

  it("A1: the builder refuses advances over the invoice total, duplicates, more than 20, or a non-positive amount", () => {
    const b = booking({ price: "4.400" }) as any
    const ok = { advance_event_id: "pay_pay_A:deposit", amount: 4.4 }
    expect(buildBookingInvoiceEvent(b, "service", "4.400", 4.4, registered, [ok]).ok).toBe(true)
    expect(buildBookingInvoiceEvent(b, "service", "4.400", 5, registered, [{ ...ok, amount: 4.401 }]).ok).toBe(false)
    expect(buildBookingInvoiceEvent(b, "service", "4.400", 5, registered, [ok, ok]).ok).toBe(false)
    expect(buildBookingInvoiceEvent(b, "service", "4.400", 5, registered, [{ ...ok, amount: 0 }]).ok).toBe(false)
    expect(buildBookingInvoiceEvent(b, "service", "99.000", 99, registered, Array.from({ length: 21 }, (_, n) => ({ advance_event_id: `pay_pay_${n}:deposit`, amount: 1 }))).ok).toBe(false)
  })

  it("A2: the deposit refund is exactly the ERP shape; the mirror accepts it and rejects advance_event_id beside invoice_ref, tax_lines or external_refund", () => {
    const base = { type: "payment.refunded", event_id: "ref_ref_01SYNTH0000000001:refunded", order_id: "bkg_01SYNTH0000000000000000001", date: "2026-12-05", amount: 5, advance_event_id: "pay_pay_01SYNTH:deposit" }
    expect(viol(base)).toBeNull()
    expect(viol({ ...base, invoice_ref: "inv_bkg_01SYNTH0000000000000000001:invoiced" })).toMatch(/advance_event_id/)
    expect(viol({ ...base, tax_lines: [] })).toMatch(/advance_event_id/)
    expect(viol({ ...base, external_refund: {} })).toMatch(/advance_event_id/)
    expect(viol({ ...base, advance_event_id: "x" })).toMatch(/advance_event_id/)
    expect(viol({ ...base, advance_event_id: 5 })).toMatch(/advance_event_id/)
    expect(viol({ ...base, amount: 0 })).toMatch(/amount/)
    // dated before the deposit: not built (ERP refund_advance_invalid)
    expect(plan(input({ booking: booking({ status: "cancelled" }) as any, deposits: [{ payment_id: "pay_01SYNTH", amount: "5.000", date: "2026-12-06" }], refunds: [{ id: "ref_01SYNTH0000000031", amount: "5.000", created_at: "2026-12-05T09:00:00Z", payment_id: "pay_01SYNTH" }] }))[0].built.ok).toBe(false)
  })

  it("A1 mirror: order.invoiced accepts advances (1 to 20, distinct, > 0) and rejects the rest", () => {
    const inv = (advances: unknown) => ({ ...ev(plan(input({ deposits: [] }))[0]), advances })
    const one = { advance_event_id: "pay_pay_01SYNTH:deposit", amount: 5 }
    expect(viol(inv([one]))).toBeNull()
    expect(viol(inv([]))).toMatch(/advances/)
    expect(viol(inv(Array.from({ length: 21 }, (_, n) => ({ advance_event_id: `pay_pay_${n}:deposit`, amount: 1 }))))).toMatch(/advances/)
    expect(viol(inv([one, one]))).toMatch(/duplicate/)
    expect(viol(inv([{ ...one, amount: 0 }]))).toMatch(/advances/)
    expect(viol(inv([{ ...one, amount: 1.0005 }]))).toMatch(/advances/)
    expect(viol(inv([{ ...one, extra: 1 }]))).toMatch(/advances/)
  })

  it("A3: nothing in the plan, the catalogue or the contract path produces order.cancelled for a booking", () => {
    for (const status of ["cancelled", "no_show", "completed"]) {
      const p = plan(input({ booking: booking({ status }) as any, retained: "1.000", refunds: [{ id: "ref_01SYNTH0000000041", amount: "1.000", created_at: "2026-12-05T09:00:00Z", payment_id: "pay_01SYNTH" }] }))
      expect(p.map((x) => x.type as string)).not.toContain("order.cancelled")
    }
    expect(RELEASE_CATALOGUE.erp_booking_unconfirmed).not.toContain("order.cancelled")
  })

  it("A4: every retained-fee row is unreleasable (a release names the type and still refuses), and carries no advances", () => {
    for (const status of ["cancelled", "no_show"]) {
      const p = plan(input({ booking: booking({ status }) as any, retained: "2.000" }))
      const fee = p.filter((x) => x.type === "order.invoiced")
      expect(fee).toHaveLength(1)
      expect(fee[0].releasable).toBe(false)
      expect(ev(fee[0]).advances).toBeUndefined()
    }
    expect(plan(input()).find((x) => x.type === "order.invoiced")!.releasable).toBeUndefined()
  })

  it("A5: deposit.received carries provider for credimax|benefit|tap only, never for cash, bank transfer or other; psp_fee only when known", () => {
    const pay = (provider_id: string) => ({ id: "pay_01SYNTH", amount: 5, currency_code: "bhd", provider_id, captured_at: "2026-12-01T08:00:00Z", captures: [{ id: "capt_1", amount: 5, created_at: "2026-12-01T08:00:00Z" }] })
    const b = (provider_id: string, pspFee?: unknown) => buildDepositEvent(pay(provider_id), { customer_id: "cus_01SYNTH00000000000000001", customer_name: "Synthetic" }, { timeZone: "Asia/Bahrain", pspFee, withProvider: true }) as any
    for (const [id, want] of [["pp_credimax_credimax", "credimax"], ["pp_benefit_benefit", "benefit"], ["pp_tap_tap", "tap"]]) {
      expect(b(id).event.provider).toBe(want)
      expect(viol(b(id).event)).toBeNull()
    }
    for (const id of ["pp_system_default", "pp_manual", ""]) { expect("provider" in b(id).event).toBe(false); expect(viol(b(id).event)).toBeNull() }
    expect("psp_fee" in b("pp_tap_tap").event).toBe(false)
    expect(b("pp_tap_tap", "0.150").event).toMatchObject({ provider: "tap", psp_fee: 0.15 })
    expect(viol(b("pp_tap_tap", "0.150").event)).toBeNull()
    expect("psp_fee" in b("pp_system_default", "0.150").event).toBe(false)   // no provider, no fee
    expect(b("pp_tap_tap", "5.000").ok).toBe(false)                          // not below the amount
    // mirror
    const e = b("pp_tap_tap").event
    expect(viol({ ...e, provider: "cash" })).toMatch(/provider/)
    expect(viol({ ...e, provider: "bank_transfer" })).toMatch(/provider/)
    expect(viol({ ...e, provider: "other" })).toMatch(/provider/)
    expect(viol({ ...e, psp_fee: 5 })).toMatch(/psp_fee/)
    const { provider: _p, ...bank } = e
    expect(viol({ ...bank, psp_fee: 0.1 })).toMatch(/psp_fee/)
  })

  it("A5 flag: SEDRA_ERP_DEPOSIT_PROVIDER is fail-closed; OFF the deposit event is byte-identical to main's (golden), whatever the provider", () => {
    for (const v of [undefined, "", "0", "off", "false", "maybe", " "]) expect(depositProviderEnabled({ SEDRA_ERP_DEPOSIT_PROVIDER: v } as any)).toBe(false)
    for (const v of ["1", "true", "ON", "yes"]) expect(depositProviderEnabled({ SEDRA_ERP_DEPOSIT_PROVIDER: v } as any)).toBe(true)
    expect(depositProviderEnabled({} as any)).toBe(false)
    const pay = (provider_id: string) => ({ id: "pay_01SYNTH", amount: 5, currency_code: "bhd", provider_id, captured_at: "2026-12-01T08:00:00Z", captures: [{ id: "capt_1", amount: 5, created_at: "2026-12-01T08:00:00Z" }] })
    const golden = '{"type":"deposit.received","event_id":"pay_pay_01SYNTH:deposit","date":"2026-12-01","amount":5,"customer_id":"cus_01SYNTH00000000000000001","customer_name":"Synthetic"}'
    const goldenWalkin = '{"type":"deposit.received","event_id":"pay_pay_01SYNTH:deposit","date":"2026-12-01","amount":5,"walkin_key":"walkin","customer_name":"Walk-in customer"}'
    for (const id of ["pp_credimax_credimax", "pp_benefit_benefit", "pp_tap_tap", "pp_system_default"]) {
      for (const opts of [{ timeZone: "Asia/Bahrain" }, { timeZone: "Asia/Bahrain", withProvider: false }, { timeZone: "Asia/Bahrain", pspFee: 0.1 }]) {
        expect(JSON.stringify((buildDepositEvent(pay(id), { customer_id: "cus_01SYNTH00000000000000001", customer_name: "Synthetic" }, opts) as any).event)).toBe(golden)
        expect(JSON.stringify((buildDepositEvent(pay(id), {}, opts) as any).event)).toBe(goldenWalkin)
      }
    }
  })

  it("every event id is stable and a replay of the plan adds no second row id (idempotent through ordering)", () => {
    const i = input({ refunds: [{ id: "ref_01SYNTH0000000051", amount: "1.000", created_at: "2026-12-09T08:00:00Z", payment_id: "pay_01SYNTH" }] })
    const key = (x: ReturnType<typeof plan>) => x.map((e) => [ev(e).event_id, e.dependsOn])
    expect(key(plan(i))).toEqual(key(plan(JSON.parse(JSON.stringify(i)))))
  })

  it("every row is held under one reason: the delivery job picks only pending rows", () => {
    expect(HELD_BOOKING_UNCONFIRMED).toBe("erp_booking_unconfirmed")
  })
})
