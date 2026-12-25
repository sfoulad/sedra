import { buildCancelledEvent, erpContractViolation } from "../erp/events"
import { CANCEL_AMOUNT_WIRE_CONFIRMED, cancelAmountViolation, remainingCancelCorrection } from "../erp/cancel-correction"
import { refundTaxLines } from "../erp/external-refund-event"
import { heldCancelAmountViolation } from "../erp/outbox"

const D = "SEDRA-DELIVERY"
// SYNTHETIC order (no provider data): widget 2 x net 5 + 10%, gadget 1 x net 5 + 10%, delivery net 1 + 10%: invoice 17.600 BHD.
const order = () => ({
  id: "order_01ABC",
  items: [
    { id: "i1", quantity: 2, variant_sku: "SYN-WIDGET", subtotal: 10, discount_subtotal: 0, tax_total: 1, tax_lines: [{ rate: 10 }] },
    { id: "i2", quantity: 1, variant_sku: "SYN-GADGET", subtotal: 5, discount_subtotal: 0, tax_total: 0.5, tax_lines: [{ rate: 10 }] },
  ],
  shipping_methods: [{ amount: 1, subtotal: 1, discount_subtotal: 0, tax_total: 0.1, tax_lines: [{ rate: 10 }] }],
})
const cents = (l: any[]) => l.reduce((s, x) => s + Math.round(Number(x.taxable_amount) * 1000) + Math.round(Number(x.tax_amount) * 1000), 0)
const refund = (amount: string) => (refundTaxLines(order(), amount, D) as any).tax_lines
const run = (prior: any) => remainingCancelCorrection(order(), D, { standaloneTaxLines: [], returns: [], ...prior })

describe("amount-aware cancellation (synthetic)", () => {
  it("is the plain full event when nothing was credited before", () => {
    expect(run({})).toEqual({ kind: "full" })
    const ev = buildCancelledEvent({ id: "order_01ABC", currency_code: "bhd" }, {}) as any
    expect(Object.keys(ev.event).sort()).toEqual(["date", "event_id", "order_id", "type"])
  })

  it("a standalone refund with no tax split (an invoice without tax data: tax_lines []) leaves the remainder unplaceable: never a full credit note on top of it", () => {
    expect(run({ standaloneTaxLines: [[]] })).toEqual({ kind: "unplaced" })
    expect(run({ standaloneTaxLines: [refund("4.400"), []] })).toEqual({ kind: "unplaced" })
    expect(run({ standaloneTaxLines: [refund("4.400")] })).toMatchObject({ kind: "partial" })
  })

  it("refund + cancel never credits more than the invoice: refund and correction add up to 17.600 exactly", () => {
    const r = refund("4.400")
    const c = run({ standaloneTaxLines: [r] }) as any
    expect(c.kind).toBe("partial")
    expect(c.credit_amount).toBe("13.200")
    expect(cents(r) + cents(c.tax_lines)).toBe(17600)
    expect(cancelAmountViolation({ credit_amount: c.credit_amount, tax_lines: c.tax_lines })).toBeNull()
  })

  it("refund + return + cancel: total stays within the invoice (17.600 - 4.400 - 5.500 = 7.700), no line below zero", () => {
    const r = refund("4.400")
    const c = run({ standaloneTaxLines: [r], returns: [[{ sku: "SYN-GADGET", qty: 1 }]] }) as any
    expect(c.kind).toBe("partial")
    expect(c.credit_amount).toBe("7.700") // per-line remainders (9.075) are scaled down to the invoice-total cap
    expect(cents(c.tax_lines)).toBe(7700)
    expect(c.tax_lines.find((l: any) => l.sku === "SYN-GADGET")).toBeUndefined() // the returned line is fully credited
    for (const l of c.tax_lines) { expect(Number(l.taxable_amount)).toBeGreaterThanOrEqual(0); expect(Number(l.tax_amount)).toBeGreaterThanOrEqual(0) }
  })

  it("a return of a whole line after a refund of the same line is clamped, never negative", () => {
    const c = run({ standaloneTaxLines: [refund("17.600")] })
    expect(c).toEqual({ kind: "none" })
    // 11.000 refunded + the whole widget line returned (11.000) is already above the invoice: nothing is left, never negative.
    expect(run({ standaloneTaxLines: [refund("11.000")], returns: [[{ sku: "SYN-WIDGET", qty: 2 }]] })).toEqual({ kind: "none" })
  })

  it("a return alone is a credit: cancel after a return credits the rest of the lines, delivery included", () => {
    const c = run({ returns: [[{ sku: "SYN-WIDGET", qty: 1 }]] }) as any
    expect(c.credit_amount).toBe("12.100") // 17.600 - widget half (5.500)
    expect(c.tax_lines.find((l: any) => l.sku === D)).toBeTruthy()
  })

  it("rounds at 3dp half up per sku and keeps taxable + tax summing exactly to credit_amount", () => {
    for (const amount of ["0.001", "1.000", "5.555", "7.777", "13.337", "17.599"]) {
      const c = run({ standaloneTaxLines: [refund(amount)] }) as any
      if (c.kind === "none") continue
      expect(c.kind).toBe("partial")
      expect(cents(c.tax_lines)).toBe(Math.round(Number(c.credit_amount) * 1000))
      expect(c.credit_amount).toMatch(/^\d+\.\d{3}$/)
    }
    // 3 units at net 1.000: a return of 1 is 0.333 net + tax rounded, deterministic
    const o = { id: "o", items: [{ id: "i", quantity: 3, variant_sku: "SYN-X", subtotal: 1, discount_subtotal: 0, tax_total: 0.1, tax_lines: [{ rate: 10 }] }], shipping_methods: [] }
    const c = remainingCancelCorrection(o, D, { standaloneTaxLines: [], returns: [[{ sku: "SYN-X", qty: 1 }]] }) as any
    expect(c.tax_lines).toEqual([{ sku: "SYN-X", rate: "10.00", taxable_amount: "0.667", tax_amount: "0.067" }])
  })

  it("is deterministic and replay-safe: same inputs, same event id and payload; the id never changes", () => {
    const prior = { standaloneTaxLines: [refund("4.400")] }
    const a = run(prior) as any, b = run(prior) as any
    expect(a).toEqual(b)
    const e1 = buildCancelledEvent({ id: "order_01ABC", currency_code: "bhd" }, {}, a) as any
    const e2 = buildCancelledEvent({ id: "order_01ABC", currency_code: "bhd" }, {}, b) as any
    expect(e1.event).toEqual(e2.event)
    expect(e1.event.event_id).toBe("ord_order_01ABC:cancelled")
  })

  it("stock is separate: the correction reads credit rows only and carries no lines or qty", () => {
    const c = run({ standaloneTaxLines: [refund("4.400")] }) as any
    const ev = (buildCancelledEvent({ id: "order_01ABC", currency_code: "bhd" }, {}, c) as any).event
    expect(Object.keys(ev).sort()).toEqual(["credit_amount", "date", "event_id", "order_id", "tax_lines", "type"])
    expect(ev.lines).toBeUndefined()
  })

  it("holds the new fields: Core's mirror refuses them as unknown until ERP confirms (and mirrors the proposed rules)", () => {
    const c = run({ standaloneTaxLines: [refund("4.400")] }) as any
    const ev = (buildCancelledEvent({ id: "order_01ABC", currency_code: "bhd" }, {}, c) as any).event
    expect(CANCEL_AMOUNT_WIRE_CONFIRMED).toBe(false)
    expect(erpContractViolation(ev)).toMatch(/credit_amount: unknown field/)
    expect(cancelAmountViolation({ ...ev, credit_amount: "13.201" })).toMatch(/sum to credit_amount/)
    expect(cancelAmountViolation({ ...ev, tax_lines: undefined })).toMatch(/come together/)
    expect(cancelAmountViolation({ ...ev, credit_amount: "0.000" })).toMatch(/positive/)
  })

  it("the held row is validated as it will be once confirmed (proposed rules + plain cancel rules), while the real mirror still refuses it", () => {
    const c = run({ standaloneTaxLines: [refund("4.400")] }) as any
    const ev = (buildCancelledEvent({ id: "order_01ABC", currency_code: "bhd" }, {}, c) as any).event
    expect(heldCancelAmountViolation(ev)).toBeNull()
    expect(erpContractViolation(ev)).toMatch(/credit_amount: unknown field/)   // so it can be neither delivered nor released before confirmation
    expect(heldCancelAmountViolation({ ...ev, credit_amount: "13.201" })).toMatch(/sum to credit_amount/)
    expect(heldCancelAmountViolation({ ...ev, tax_lines: undefined })).toMatch(/credit_amount/)
    expect(heldCancelAmountViolation({ ...ev, date: "not-a-date" })).toMatch(/date/)
    expect(heldCancelAmountViolation({ ...ev, lines: [] })).toMatch(/lines: unknown field/)
  })
})
