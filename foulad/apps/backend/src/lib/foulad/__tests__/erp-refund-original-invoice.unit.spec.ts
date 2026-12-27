import { apportion, splitOverOriginalInvoice, toFils, type OrderTax, type RecordedInvoice } from "../erp/refund-basis"
import type { RefundTaxLine } from "../erp/external-refund-event"

const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0)
const d = (f: number) => (f / 1000).toFixed(3)

/** Small deterministic generator (mulberry32): failures are reproducible from the seed. */
const rng = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5)
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

function scenario(seed: number, classed: boolean) {
  const r = rng(seed)
  const lines = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => {
    const standard = r() > 0.25
    return { sku: `s${i}`, qty: 1 + Math.floor(r() * 3), price: (1 + Math.floor(r() * 20000)) / 1000, ...(classed ? { tax_class: standard ? "standard" : "zero", rate: standard ? "10.00" : "0.00" } : {}), standard }
  })
  const nets = lines.map((l) => toFils(l.price) * l.qty)
  const taxes = lines.map((l, i) => (l.standard ? Math.round(nets[i] / 10) : 0))
  const std = sum(nets.filter((_, i) => lines[i].standard))
  const vat = classed ? Math.floor((std * 1000 + 5000) / 10000) : sum(taxes)
  const invoice: RecordedInvoice = { lines: lines.map(({ standard, ...l }) => l), item_tax_total: vat / 1000, shipping_tax_total: 0, expected_invoice_total: (sum(nets) + vat) / 1000 }
  const order: OrderTax = { lines: invoice.lines, tax: lines.map((l, i) => ({ sku: l.sku, tax: d(taxes[i]), rate: l.standard ? "10.00" : "0.00" })) }
  return { r, invoice, order, net: sum(nets), vat }
}

describe("refund split over the original invoice", () => {
  it.each([true, false])("any sequence of partial refunds never exceeds a line and closes the invoice to the fil (classed %s)", (classed) => {
    for (let seed = 1; seed <= 600; seed++) {
      const { r, invoice, order, net, vat } = scenario(seed, classed)
      const full = splitOverOriginalInvoice(invoice, order, [], net + vat, 0)
      if (!full.ok) throw new Error(`seed ${seed}: ${full.reason}`)
      const priors: RefundTaxLine[][] = []
      let refunded = 0
      while (refunded < net + vat) {
        const amount = priors.length > 6 ? net + vat - refunded : 1 + Math.floor(r() * (net + vat - refunded))
        const out = splitOverOriginalInvoice(invoice, order, priors, amount, refunded)
        if (!out.ok) throw new Error(`seed ${seed}: ${out.reason}`)
        if (vat > 0) expect(sum(out.tax_lines.map((l) => toFils(l.taxable_amount) + toFils(l.tax_amount)))).toBe(amount)
        priors.push(out.tax_lines)
        refunded += amount
      }
      for (const line of full.tax_lines) {
        const credited = priors.flat().filter((p) => p.sku === line.sku && p.rate === line.rate)
        expect([sum(credited.map((p) => toFils(p.taxable_amount))), sum(credited.map((p) => toFils(p.tax_amount)))]).toEqual([toFils(line.taxable_amount), toFils(line.tax_amount)])
      }
      expect(splitOverOriginalInvoice(invoice, order, priors, 1, refunded)).toEqual({ ok: false, reason: "invalid_amount" })
    }
  })

  const invoice: RecordedInvoice = { lines: [{ sku: "a", qty: 1, price: 10 }], item_tax_total: 1, shipping_tax_total: 0, expected_invoice_total: 11 }
  const order: OrderTax = { lines: invoice.lines, tax: [{ sku: "a", tax: "1.000", rate: "10.00" }] }

  it("takes the figures of the invoice, never of an amended order", () => {
    expect(splitOverOriginalInvoice(invoice, order, [], 5500, 0)).toEqual({ ok: true, tax_lines: [{ sku: "a", rate: "10.00", taxable_amount: "5.000", tax_amount: "0.500" }] })
    // same total, another line: nothing is built
    expect(splitOverOriginalInvoice(invoice, { ...order, lines: [{ sku: "b", qty: 1, price: 10 }] }, [], 5500, 0)).toEqual({ ok: false, reason: "invoice_amended" })
    expect(splitOverOriginalInvoice(invoice, order, [], 11001, 0)).toEqual({ ok: false, reason: "invalid_amount" })
  })

  it("holds what it cannot place: tax that is not the recorded VAT, an unknown prior line, no persisted rate", () => {
    for (const tax of [{ sku: "a", tax: "0.900", rate: "10.00" }, { sku: "a", tax: "1.000", rate: "" }]) {
      expect(splitOverOriginalInvoice(invoice, { ...order, tax: [tax] }, [], 1000, 0)).toEqual({ ok: false, reason: "invoice_unverified" })
    }
    expect(splitOverOriginalInvoice(invoice, order, [[{ sku: "z", rate: "10.00", taxable_amount: "1.000", tax_amount: "0.100" }]], 1000, 1100)).toEqual({ ok: false, reason: "invoice_unverified" })
  })

  it("an invoice without tax is credited with an empty list, capped at its total", () => {
    const plain: RecordedInvoice = { ...invoice, item_tax_total: 0, expected_invoice_total: 10 }
    const bare: OrderTax = { lines: plain.lines, tax: [{ sku: "a", tax: "0.000", rate: "" }] }
    expect(splitOverOriginalInvoice(plain, bare, [[]], 6000, 4000)).toEqual({ ok: true, tax_lines: [] })
    expect(splitOverOriginalInvoice(plain, bare, [[]], 6001, 4000)).toEqual({ ok: false, reason: "invalid_amount" })
  })

  it("apportions exactly, ties to the lowest index", () => {
    expect(apportion([1, 1, 1], 2)).toEqual([1, 1, 0])
    expect(sum(apportion([909, 91, 909, 91], 1999))).toBe(1999)
  })
})
