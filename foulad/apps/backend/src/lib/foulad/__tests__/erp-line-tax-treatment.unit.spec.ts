import { buildInvoicedEvent, erpContractViolation, ORDER_FIELDS } from "../erp/events"
import { invoiceBasis, refundSplit } from "../erp/refund-basis"
import { basisInputOf } from "./erp-mixed-tax-helpers"
import { LINE_TAX_CLASS_ENV, LINE_TAX_ORDER_FIELDS_EXTRA, lineTaxClassEnabled, lineTaxTreatment, lineTaxViolation } from "../erp/line-tax-treatment"

const DEL = "SEDRA-DELIVERY"
const std = [{ code: "BH-VAT", description: "VAT", rate: 10 }]
const zero = [{ code: "BH-ZERO", description: "Zero rated", rate: 0 }]
const exempt = [{ code: "BH-EXEMPT", description: "Exempt supply", rate: 0 }]

const item = (id: string, sku: string, qty: number, subtotal: number, tax: number, tax_lines?: any[]) =>
  ({ id, quantity: qty, variant_sku: sku, subtotal, discount_subtotal: 0, tax_total: tax, ...(tax_lines ? { tax_lines } : {}) })
const ship = (net: number, tax: number, tax_lines?: any[]) => ({ amount: net, subtotal: net, discount_subtotal: 0, tax_total: tax, ...(tax_lines ? { tax_lines } : {}) })
const order = (items: any[], shipping: any[] = []) => ({ id: "order_01TAX", currency_code: "bhd", created_at: "2026-12-20T09:00:00Z", customer_id: "cus_1", customer: { first_name: "A", last_name: "B" }, total: 0, items, shipping_methods: shipping })
const build = (o: any, lineTaxClass = true) => buildInvoicedEvent(o, { vatRegistered: true, lineTaxClass }) as any
const fils = (v: string | number) => Math.round(Number(v) * 1000)
/** The split of a refund of `amount` over the ORIGINAL invoice (recorded by the real invoice builder, flag on), as the emitter does. */
const refundTaxLines = (o: any, amount: string, _deliverySku?: string) => {
  const input = basisInputOf(o, { lineTaxClass: true })!
  const b = invoiceBasis(input.invoice, input.live)
  return b.ok ? refundSplit(b, input.credits, fils(amount)) : b
}

// The six invoices of the brief.
const standardOnly = () => order([item("i1", "A-STD", 2, 10, 1, std), item("i2", "B-STD", 1, 5, 0.5, std)], [ship(1, 0.1, std)])
const zeroOnly = () => order([item("i1", "A-ZERO", 2, 10, 0, zero), item("i2", "B-ZERO", 1, 5, 0, zero)], [ship(1, 0, zero)])
const exemptOnly = () => order([item("i1", "A-EX", 2, 10, 0, exempt), item("i2", "B-EX", 1, 5, 0, exempt)], [ship(1, 0, exempt)])
const mixedStdZero = () => order([item("i1", "A-STD", 2, 10, 1, std), item("i2", "B-ZERO", 1, 5, 0, zero)], [ship(1, 0.1, std)])
const mixedStdExempt = () => order([item("i1", "A-STD", 2, 10, 1, std), item("i2", "B-EX", 1, 5, 0, exempt)], [ship(1, 0, exempt)])
const unregistered = () => order([item("i1", "A-NONE", 2, 10, 0), item("i2", "B-NONE", 1, 5, 0)], [ship(1, 0)])
const ALL: Record<string, () => any> = { standardOnly, zeroOnly, exemptOnly, mixedStdZero, mixedStdExempt, unregistered }

describe("lineTaxTreatment (pure derivation from persisted tax lines)", () => {
  it("total rate above 0 is standard with that rate, 2 decimals", () => {
    expect(lineTaxTreatment(std)).toEqual({ tax_class: "standard", rate: "10.00" })
    expect(lineTaxTreatment([{ rate: 5 }, { rate: "5" }])).toEqual({ tax_class: "standard", rate: "10.00" })
    expect(lineTaxTreatment([{ rate: 2.5 }])).toEqual({ tax_class: "standard", rate: "2.50" })
  })
  it("all rates 0: exempt when code, name or description says so, otherwise zero", () => {
    expect(lineTaxTreatment(zero)).toEqual({ tax_class: "zero", rate: "0.00" })
    expect(lineTaxTreatment(exempt)).toEqual({ tax_class: "exempt", rate: "0.00" })
    expect(lineTaxTreatment([{ code: "X", name: "VAT Exempt", rate: 0 }])).toEqual({ tax_class: "exempt", rate: "0.00" })
    expect(lineTaxTreatment([{ code: "x", rate: 0 }])).toEqual({ tax_class: "zero", rate: "0.00" })
  })
  it("no persisted tax line is unknown: nothing is stated", () => {
    expect(lineTaxTreatment(undefined)).toBeNull()
    expect(lineTaxTreatment([])).toBeNull()
    expect(lineTaxTreatment([{ code: "BH-VAT" }])).toBeNull()
  })
  it("the flag is off unless set, and loads the tax line fields only for itself", () => {
    expect(lineTaxClassEnabled({})).toBe(false)
    expect(lineTaxClassEnabled({ [LINE_TAX_CLASS_ENV]: "0" })).toBe(false)
    expect(lineTaxClassEnabled({ [LINE_TAX_CLASS_ENV]: "1" })).toBe(true)
    expect(lineTaxClassEnabled({ [LINE_TAX_CLASS_ENV]: "true" })).toBe(true)
    expect(ORDER_FIELDS.some((f) => f.includes("tax_lines"))).toBe(false)
    expect(LINE_TAX_ORDER_FIELDS_EXTRA).toEqual(expect.arrayContaining(["items.tax_lines.code", "items.tax_lines.rate", "shipping_methods.tax_lines.code", "shipping_methods.tax_lines.rate"]))
  })
})

describe("order.invoiced lines carry the original tax treatment (flag on)", () => {
  it("standard-only", () => {
    const r = build(standardOnly())
    expect(r.event.lines).toEqual([
      { sku: "A-STD", qty: 2, price: 5, tax_class: "standard", rate: "10.00" },
      { sku: "B-STD", qty: 1, price: 5, tax_class: "standard", rate: "10.00" },
      { sku: DEL, qty: 1, price: 1, tax_class: "standard", rate: "10.00" },
    ])
    expect(erpContractViolation(r.event)).toBeNull()
  })
  it("zero-only", () => {
    const r = build(zeroOnly())
    expect(r.event.lines.map((l: any) => [l.sku, l.tax_class, l.rate])).toEqual([["A-ZERO", "zero", "0.00"], ["B-ZERO", "zero", "0.00"], [DEL, "zero", "0.00"]])
    expect(r.core.item_tax_total).toBe(0)
    expect(erpContractViolation(r.event)).toBeNull()
  })
  it("exempt-only", () => {
    const r = build(exemptOnly())
    expect(r.event.lines.map((l: any) => [l.sku, l.tax_class, l.rate])).toEqual([["A-EX", "exempt", "0.00"], ["B-EX", "exempt", "0.00"], [DEL, "exempt", "0.00"]])
    expect(erpContractViolation(r.event)).toBeNull()
  })
  it("mixed 10 and 0: each line keeps its own class, delivery follows its shipping tax lines", () => {
    const r = build(mixedStdZero())
    expect(r.event.lines.map((l: any) => [l.sku, l.tax_class, l.rate])).toEqual([["A-STD", "standard", "10.00"], ["B-ZERO", "zero", "0.00"], [DEL, "standard", "10.00"]])
    expect(r.core.item_tax_total).toBe(1)
    expect(r.core.shipping_tax_total).toBe(0.1)
    expect(erpContractViolation(r.event)).toBeNull()
  })
  it("mixed 10 and exempt", () => {
    const r = build(mixedStdExempt())
    expect(r.event.lines.map((l: any) => [l.sku, l.tax_class, l.rate])).toEqual([["A-STD", "standard", "10.00"], ["B-EX", "exempt", "0.00"], [DEL, "exempt", "0.00"]])
    expect(erpContractViolation(r.event)).toBeNull()
  })
  it("a business without VAT registration (no tax lines) shows neither field and no VAT", () => {
    const r = build(unregistered())
    expect(r.event.lines).toEqual([{ sku: "A-NONE", qty: 2, price: 5 }, { sku: "B-NONE", qty: 1, price: 5 }, { sku: DEL, qty: 1, price: 1 }])
    expect(JSON.stringify(r.event)).not.toMatch(/tax_class|"rate"/)
    expect(r.core.item_tax_total + r.core.shipping_tax_total).toBe(0)
  })
  it("a line without persisted tax lines inside a taxed order states nothing, even when its tax_total is positive", () => {
    const r = build(order([item("i1", "A-STD", 1, 10, 1, std), item("i2", "NOTAX", 1, 5, 0.5)]))
    expect(r.event.lines[0]).toMatchObject({ tax_class: "standard", rate: "10.00" })
    expect(r.event.lines[1]).toEqual({ sku: "NOTAX", qty: 1, price: 5 })
  })
  it("the rounding residue split puts the same class on both lines of the sku", () => {
    // 10.000 over 3 units: 3.333 x 2 and a last unit of 3.334 (net adds up to 10.000 exactly).
    const r = build(order([item("i1", "SPLIT", 3, 10, 1, std)]))
    expect(r.event.lines).toEqual([
      { sku: "SPLIT", qty: 2, price: 3.333, tax_class: "standard", rate: "10.00" },
      { sku: "SPLIT", qty: 1, price: 3.334, tax_class: "standard", rate: "10.00" },
    ])
    expect(erpContractViolation(r.event)).toBeNull()
    const z = build(order([item("i1", "SPLIT", 3, 10, 0, exempt)]))
    expect(z.event.lines.map((l: any) => [l.tax_class, l.rate])).toEqual([["exempt", "0.00"], ["exempt", "0.00"]])
  })
  it("a discounted line keeps list_price together with its class", () => {
    const o = order([{ ...item("i1", "DISC", 1, 10, 0.9, std), discount_subtotal: 1 }])
    expect(build(o).event.lines).toEqual([{ sku: "DISC", qty: 1, price: 9, list_price: 10, tax_class: "standard", rate: "10.00" }])
  })
  it("delivery methods sharing one treatment become ONE line with the summed shipping", () => {
    const r = build(order([item("i1", "A", 1, 5, 0.5, std)], [ship(1, 0.1, std), ship(0.5, 0.05, std), ship(0, 0, zero)]))
    expect(r.event.lines.filter((l: any) => l.sku === DEL)).toEqual([{ sku: DEL, qty: 1, price: 1.5, tax_class: "standard", rate: "10.00" }])
    expect(r.core.shipping_total).toBe(1.5)
    expect(erpContractViolation(r.event)).toBeNull()
  })
  it("a free delivery method with another treatment does not split or hold the delivery", () => {
    const r = build(order([item("i1", "A", 1, 5, 0.5, std)], [ship(1, 0.1, std), ship(0, 0, exempt), ship(0, 0)]))
    expect(r.ok).toBe(true)
    expect(r.event.lines.filter((l: any) => l.sku === DEL)).toEqual([{ sku: DEL, qty: 1, price: 1, tax_class: "standard", rate: "10.00" }])
  })
  it("delivery methods taxed differently are HELD (the ERP accepts one class per sku): no event, a clear reason, nothing invented", () => {
    for (const methods of [[ship(1, 0.1, std), ship(2, 0, zero)], [ship(1, 0.1, std), ship(2, 0, exempt)], [ship(2, 0, zero), ship(1, 0, exempt)], [ship(1, 0.1, std), ship(2, 0)]]) {
      const r = build(order([item("i1", "A", 1, 5, 0.5, std)], methods))
      expect(r).toEqual({ ok: false, reason: "held_mixed_delivery_tax" })
    }
  })
  it("flag off: mixed delivery stays one line, exactly as before", () => {
    const r = build(order([item("i1", "A", 1, 5, 0.5, std)], [ship(1, 0.1, std), ship(2, 0, zero)]), false)
    expect(r.event.lines.filter((l: any) => l.sku === DEL)).toEqual([{ sku: DEL, qty: 1, price: 3 }])
  })
  it("one item sku with different (or missing) treatments on two lines is held", () => {
    const r = build(order([item("i1", "SAME", 1, 5, 0.5, std), item("i2", "SAME", 1, 5, 0, zero)]))
    expect(r).toEqual({ ok: false, reason: "held_sku_tax_conflict" })
    expect(build(order([item("i1", "SAME", 1, 5, 0.5, std), item("i2", "SAME", 1, 5, 0.5)]))).toEqual({ ok: false, reason: "held_sku_tax_conflict" })
    expect(build(order([item("i1", "SAME", 1, 5, 0.5, std), item("i2", "SAME", 2, 5, 0.5, std)])).ok).toBe(true)
  })
  it("a standard rate the ERP does not accept is held, never sent and never rewritten", () => {
    const five = [{ code: "BH-VAT5", description: "VAT 5", rate: 5 }]
    expect(build(order([item("i1", "A", 1, 10, 0.5, five)]))).toEqual({ ok: false, reason: "held_unsupported_tax_rate" })
    expect(build(order([item("i1", "A", 1, 10, 1, std)], [ship(1, 0.05, five)]))).toEqual({ ok: false, reason: "held_unsupported_tax_rate" })
    // Two persisted lines that add up to the accepted rate are the accepted rate.
    expect(build(order([item("i1", "A", 1, 10, 1, [{ rate: 5 }, { rate: 5 }])])).event.lines[0]).toMatchObject({ tax_class: "standard", rate: "10.00" })
    // Flag off: nothing is judged (the invoice carries no rate at all).
    expect(build(order([item("i1", "A", 1, 10, 0.5, five)]), false).ok).toBe(true)
  })
  it("prices_include_tax: false travels with the classes (lines are net) and never without them", () => {
    expect(build(standardOnly()).event.prices_include_tax).toBe(false)
    expect(build(unregistered()).event.prices_include_tax).toBeUndefined()
    expect(build(standardOnly(), false).event.prices_include_tax).toBeUndefined()
    expect(erpContractViolation({ ...build(standardOnly()).event, prices_include_tax: true })).toMatch(/prices_include_tax/)
  })
})

describe("flag off: the wire output is byte-identical to today", () => {
  it.each(Object.keys(ALL))("%s", (name) => {
    const withLines = ALL[name]()
    const stripped = JSON.parse(JSON.stringify(withLines))
    for (const i of stripped.items) delete i.tax_lines
    for (const m of stripped.shipping_methods) delete m.tax_lines
    const off = JSON.stringify(build(withLines, false))
    expect(off).toBe(JSON.stringify(build(stripped, false)))
    expect(off).toBe(JSON.stringify(buildInvoicedEvent(withLines, { vatRegistered: true })))
    expect(off).not.toMatch(/tax_class|"rate"/)
  })
  it("with the flag on, an order without tax lines is also unchanged", () => {
    const o = unregistered()
    expect(JSON.stringify(build(o, true))).toBe(JSON.stringify(build(o, false)))
  })
})

describe("Core's contract mirror for the two line fields", () => {
  const ev = (line: any) => ({ ...build(unregistered(), false).event, lines: [{ sku: "A", qty: 1, price: 5, ...line }] })
  it("accepts every consistent pair and a line with neither", () => {
    for (const l of [{}, { tax_class: "standard", rate: "10.00" }, { tax_class: "zero", rate: "0.00" }, { tax_class: "exempt", rate: "0.00" }]) expect(erpContractViolation(ev(l))).toBeNull()
  })
  it("rejects one field alone, a bad class, a bad rate format and an inconsistent pair", () => {
    expect(erpContractViolation(ev({ tax_class: "zero" }))).toMatch(/come together/)
    expect(erpContractViolation(ev({ rate: "0.00" }))).toMatch(/come together/)
    expect(erpContractViolation(ev({ tax_class: "reduced", rate: "5.00" }))).toMatch(/tax_class: invalid/)
    for (const rate of ["10", "10.0", "10.000", 10, "-1.00", "ten", null]) expect(erpContractViolation(ev({ tax_class: "standard", rate }))).toMatch(/rate: decimal string expected/)
    expect(erpContractViolation(ev({ tax_class: "standard", rate: "0.00" }))).toMatch(/inconsistent/)
    expect(erpContractViolation(ev({ tax_class: "zero", rate: "10.00" }))).toMatch(/inconsistent/)
    expect(erpContractViolation(ev({ tax_class: "exempt", rate: "0.01" }))).toMatch(/inconsistent/)
    // The ERP accepts only 10.00 as the standard rate (tax_treatment_mismatch otherwise).
    for (const rate of ["5.50", "10.01", "9.99", "15.00"]) expect(erpContractViolation(ev({ tax_class: "standard", rate }))).toMatch(/inconsistent/)
    expect(lineTaxViolation({ tax_class: "exempt", rate: "0.00" }, "l")).toBeNull()
  })
  it("other line-bearing events still refuse the new fields", () => {
    const purchase = { type: "purchase.invoiced", event_id: "pur_12345678:invoiced", date: "2026-12-20", supplier_id: "sup_1", bill_no: "B1", lines: [{ sku: "A", qty: 1, price: 5, tax_class: "standard", rate: "10.00" }] }
    expect(erpContractViolation(purchase)).toMatch(/lines\[0\]: invalid/)
  })
})

// ------------------------------------------------------------------------------------------------ refunds
const classOfSku = (ev: any) => new Map<string, string>(ev.lines.map((l: any) => [l.sku, l.rate]))
const netBySku = (ev: any) => { const m = new Map<string, number>(); for (const l of ev.lines) m.set(l.sku, (m.get(l.sku) ?? 0) + fils(l.price) * l.qty); return m }

describe.each(Object.keys(ALL))("refunds of the %s invoice", (name) => {
  const o = () => ALL[name]()
  const invoiceTotal = () => { const x = o(); return [...x.items, ...x.shipping_methods].reduce((s: number, l: any) => s + fils(l.subtotal ?? l.amount) + fils(l.tax_total), 0) }
  const taxed = name !== "unregistered"

  it("a full refund reproduces the invoice figures per sku, with the invoiced rate", () => {
    const total = (invoiceTotal() / 1000).toFixed(3)
    const r = refundTaxLines(o(), total, DEL) as any
    expect(r.ok).toBe(true)
    if (!taxed) return expect(r.tax_lines).toEqual([])
    const inv = build(o()).event
    const rates = classOfSku(inv)
    const x = o()
    const tax = new Map<string, number>([...x.items.map((i: any) => [i.variant_sku, fils(i.tax_total)]), [DEL, fils(x.shipping_methods[0].tax_total)]] as any)
    for (const l of r.tax_lines) {
      expect(l.rate).toBe(rates.get(l.sku))
      expect(fils(l.taxable_amount)).toBe(netBySku(inv).get(l.sku))
      expect(Math.abs(fils(l.tax_amount) - tax.get(l.sku)!)).toBeLessThanOrEqual(1)   // the VAT is the invoice's (ERP model) placed on the standard lines; Medusa's own per-line figure may differ by a rounding fil
      if (l.rate === "0.00") expect(l.tax_amount).toBe("0.000")
    }
    expect(r.tax_lines.reduce((t: number, l: any) => t + fils(l.tax_amount), 0)).toBe([...tax.values()].reduce((t, v) => t + v, 0))
    expect(r.tax_lines.length).toBe(3)
  })

  it("partial refunds add up to the refund exactly and keep each line's invoiced rate", () => {
    for (const amount of ["0.001", "1.000", "4.400", "5.555", "7.777", "13.337", ((invoiceTotal() - 1) / 1000).toFixed(3)]) {
      const r = refundTaxLines(o(), amount, DEL) as any
      expect(r.ok).toBe(true)
      if (!taxed) { expect(r.tax_lines).toEqual([]); continue }
      expect(r.tax_lines.reduce((s: number, l: any) => s + fils(l.taxable_amount) + fils(l.tax_amount), 0)).toBe(fils(amount))
      const rates = classOfSku(build(o()).event)
      for (const l of r.tax_lines) {
        expect(l.rate).toBe(rates.get(l.sku))
        expect(l.taxable_amount).toMatch(/^\d+\.\d{3}$/)
        expect(l.tax_amount).toMatch(/^\d+\.\d{3}$/)
        if (l.rate === "0.00") expect(l.tax_amount).toBe("0.000")
      }
    }
  })

  // An order without any tax data returns the explicit empty list before the total is checked (existing behaviour, unchanged).
  ;(taxed ? it : it.skip)("refuses a refund above the invoice", () => {
    expect(refundTaxLines(o(), ((invoiceTotal() + 1) / 1000).toFixed(3), DEL)).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
  })
})

describe("mixed invoice refund keeps the zero and exempt lines at no VAT", () => {
  it("10 and 0: half refund", () => {
    const r = refundTaxLines(mixedStdZero(), "8.000", DEL) as any // invoice: net 16.000 + tax 1.100 = 17.100
    expect(r.ok).toBe(true)
    const by = Object.fromEntries(r.tax_lines.map((l: any) => [l.sku, l]))
    expect(by["B-ZERO"]).toMatchObject({ rate: "0.00", tax_amount: "0.000" })
    expect(by["A-STD"].rate).toBe("10.00")
    expect(by[DEL].rate).toBe("10.00")
  })
  it("10 and exempt: delivery is exempt too", () => {
    const r = refundTaxLines(mixedStdExempt(), "5.000", DEL) as any
    const by = Object.fromEntries(r.tax_lines.map((l: any) => [l.sku, l]))
    expect(by["B-EX"]).toMatchObject({ rate: "0.00", tax_amount: "0.000" })
    expect(by[DEL]).toMatchObject({ rate: "0.00", tax_amount: "0.000" })
  })
})
