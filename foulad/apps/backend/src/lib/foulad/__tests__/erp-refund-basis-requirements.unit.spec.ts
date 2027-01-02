import { buildInvoicedEvent, buildRefundedEvent } from "../erp/events"
import { exactFils, splitOverOriginalInvoice, type OrderTax, type RecordedInvoice } from "../erp/refund-basis"
import type { RefundTaxLine } from "../erp/external-refund-event"
import { prng, randomOrder } from "./erp-mixed-tax-helpers"

/**
 * Refund basis regression tests (contracts: docs/contracts/refund-basis.md). The orders go through Medusa's own totals (see
 * erp-mixed-tax-helpers.ts); the recorded invoice is what buildInvoicedEvent stores, the refunds go through buildRefundedEvent.
 */
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0)
const dec = (fils: number) => `${Math.floor(fils / 1000)}.${String(fils % 1000).padStart(3, "0")}`
const filsOf = (l: RefundTaxLine[]) => sum(l.map((x) => (exactFils(x.taxable_amount) as number) + (exactFils(x.tax_amount) as number)))
const info = { provider: "benefit", provider_refund_reference: "BNF-RF-2001", confirmed_at: "2026-12-20T09:00:00.000Z", confirmation_source: "person_confirmed" as const }
const at = "2026-12-21T09:00:00Z"

/** The invoice a classed order records (null when the order is held at invoicing, which is not what these tests are about). */
function recorded(order: any) {
  const built = buildInvoicedEvent(order, { vatRegistered: true, lineTaxClass: true }) as any
  if (!built.ok) return null
  const core = built.core
  const invoice: RecordedInvoice = { lines: built.event.lines, item_tax_total: core.item_tax_total, shipping_tax_total: core.shipping_tax_total, expected_invoice_total: core.expected_invoice_total }
  return { invoice, total: exactFils(core.total) as number }
}

/** One refund through the event builder, standalone or external, over the recorded invoice and the tax_lines of the earlier refunds. */
function refund(order: any, invoice: RecordedInvoice, priors: RefundTaxLine[][], amountFils: number, refundedFils: number, kind: "standalone" | "external" = "standalone", id = "refund_x", currency = "bhd") {
  const original = { invoice, priorLines: priors }
  const opts = kind === "external" ? { external: { order, info, priorRefunded: dec(refundedFils), original } } : { standalone: { order, priorRefunded: dec(refundedFils), original } }
  return buildRefundedEvent({ id, amount: dec(amountFils), created_at: at }, order.id, currency, opts) as any
}

describe("refund basis: the original invoice, mixed tax, discounts, exact fils", () => {
  const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1)

  it("partial refunds over mixed 10 percent, zero and exempt lines, delivery, discounts and tax-inclusive prices credit the invoice to the fil and never past it", () => {
    let checked = 0
    for (const seed of SEEDS) {
      const { order } = randomOrder(seed, { discounts: seed % 2 === 0, sameDelivery: true })
      const rec = recorded(order)
      if (!rec || rec.total < 2) continue
      checked++
      const r = prng(seed * 7919)
      const priors: RefundTaxLine[][] = []
      let refunded = 0
      while (refunded < rec.total) {
        const left = rec.total - refunded
        const amount = priors.length >= 5 ? left : 1 + Math.floor(r() * left)
        const out = refund(order, rec.invoice, priors, amount, refunded, priors.length % 2 ? "external" : "standalone", `refund_${seed}_${priors.length}`)
        if (!out.ok) throw new Error(`seed ${seed}: ${out.reason}`)
        // Each refund is placed over the lines in whole fils and adds up to the amount refunded.
        expect(out.event.tax_lines.length === 0 ? amount : filsOf(out.event.tax_lines)).toBe(amount)
        priors.push(out.event.tax_lines)
        refunded += amount
      }
      // Lines credited by all refunds are exactly the invoice lines: nothing invented, nothing above a line.
      const whole = refund(order, rec.invoice, [], rec.total, 0)
      const byKey = (ls: RefundTaxLine[]) => ls.reduce((m, l) => m.set(`${l.sku}|${l.rate}`, (m.get(`${l.sku}|${l.rate}`) ?? 0) + (exactFils(l.taxable_amount) as number) * 1000000 + (exactFils(l.tax_amount) as number)), new Map<string, number>())
      expect([...byKey(priors.flat())].sort()).toEqual([...byKey(whole.event.tax_lines)].sort())
      // Above what remains: refused, never held, never adjusted.
      expect(refund(order, rec.invoice, priors, 1, refunded)).toMatchObject({ ok: false, reason: "invalid_amount" })
    }
    expect(checked).toBeGreaterThan(100)
  })

  it("a refund above the invoice total, or above what earlier refunds left, is invalid_amount", () => {
    const { order } = randomOrder(11, { discounts: true, sameDelivery: true })
    const rec = recorded(order)!
    expect(refund(order, rec.invoice, [], rec.total + 1, 0)).toMatchObject({ ok: false, reason: "invalid_amount" })
    const half = Math.floor(rec.total / 2)
    const first = refund(order, rec.invoice, [], half, 0)
    expect(refund(order, rec.invoice, [first.event.tax_lines], rec.total - half + 1, half)).toMatchObject({ ok: false, reason: "invalid_amount" })
    expect(refund(order, rec.invoice, [first.event.tax_lines], rec.total - half, half).ok).toBe(true)
  })

  it("a discounted line is credited at the recorded net price, never at the list price", () => {
    const inv: RecordedInvoice = { lines: [{ sku: "a", qty: 2, price: 8.5, tax_class: "standard", rate: "10.00" }], item_tax_total: 1.7, shipping_tax_total: 0, expected_invoice_total: 18.7 }
    const ord: OrderTax = { lines: inv.lines, tax: [{ sku: "a", tax: "1.700", rate: "10.00" }] }
    // Half of the recorded 18.700 (net 17.000 + VAT 1.700), not half of a 20.000 list price.
    expect(splitOverOriginalInvoice(inv, ord, [], 9350, 0)).toEqual({ ok: true, tax_lines: [{ sku: "a", rate: "10.00", taxable_amount: "8.500", tax_amount: "0.850" }] })
    expect(splitOverOriginalInvoice(inv, ord, [], 18701, 0)).toEqual({ ok: false, reason: "invalid_amount" })
  })

  it("reads the tax treatment recorded on each invoice line, not a rate it derives", () => {
    const inv: RecordedInvoice = {
      lines: [{ sku: "a", qty: 1, price: 10, tax_class: "standard", rate: "10.00" }, { sku: "b", qty: 1, price: 10, tax_class: "zero", rate: "0.00" }],
      item_tax_total: 1, shipping_tax_total: 0, expected_invoice_total: 21,
    }
    const ord: OrderTax = { lines: inv.lines, tax: [{ sku: "a", tax: "1.000", rate: "10.00" }, { sku: "b", tax: "0.000", rate: "0.00" }] }
    // The whole VAT sits on the standard line; the zero-rated line is credited without any.
    expect(splitOverOriginalInvoice(inv, ord, [], 10500, 0)).toEqual({ ok: true, tax_lines: [{ sku: "a", rate: "10.00", taxable_amount: "5.000", tax_amount: "0.500" }, { sku: "b", rate: "0.00", taxable_amount: "5.000", tax_amount: "0.000" }] })
  })
})

describe("refund basis: exact monetary precision, no float, no silent rounding", () => {
  const inv = (price: number, qty = 1, vat = 0): RecordedInvoice => ({ lines: [{ sku: "a", qty, price }], item_tax_total: vat, shipping_tax_total: 0, expected_invoice_total: price * qty + vat })
  const plain = (i: RecordedInvoice): OrderTax => ({ lines: i.lines, tax: [{ sku: "a", tax: "0.000", rate: "" }] })

  it("reads decimals exactly: float noise is gone, a real fourth decimal is not", () => {
    expect(exactFils(0.1 + 0.2)).toBe(300)
    expect(exactFils("1.0000")).toBe(1000)
    expect(exactFils("12.345")).toBe(12345)
    expect(exactFils(4.03)).toBe(4030)
    for (const bad of [1.0005, "1.0005", "abc", "", -1, Number.NaN, undefined, "1e3"]) expect(exactFils(bad)).toBeNull()
  })

  it("an amount with a digit beyond the fil is refused, never rounded", () => {
    const i = inv(10)
    const out = buildRefundedEvent({ id: "refund_p", amount: "1.0004", created_at: at }, "order_p", "bhd", { standalone: { order: { id: "order_p", items: [] }, priorRefunded: "0.000", original: { invoice: i, priorLines: [] } } }) as any
    expect(out).toMatchObject({ ok: false, reason: "invalid_amount" })
    const prior = buildRefundedEvent({ id: "refund_p", amount: "1.000", created_at: at }, "order_p", "bhd", { standalone: { order: { id: "order_p", items: [] }, priorRefunded: "0.0005", original: { invoice: i, priorLines: [] } } }) as any
    expect(prior).toMatchObject({ ok: false, reason: "invoice_unverified" })
  })

  it("a recorded figure that is not whole fils is held for a person: a fourth-decimal price, a fractional fil, a VAT total, an earlier credit", () => {
    const held = { ok: false, reason: "invoice_unverified" }
    expect(splitOverOriginalInvoice(inv(10.0004), plain(inv(10.0004)), [], 1000, 0)).toEqual(held)
    expect(splitOverOriginalInvoice(inv(1.001, 0.5), plain(inv(1.001, 0.5)), [], 100, 0)).toEqual(held)
    expect(splitOverOriginalInvoice(inv(10, 1, 1.0004), { lines: inv(10).lines, tax: [{ sku: "a", tax: "1.000", rate: "10.00" }] }, [], 1000, 0)).toEqual(held)
    const taxed = inv(10, 1, 1)
    const ord: OrderTax = { lines: taxed.lines, tax: [{ sku: "a", tax: "1.000", rate: "10.00" }] }
    expect(splitOverOriginalInvoice(taxed, ord, [[{ sku: "a", rate: "10.00", taxable_amount: "1.0004", tax_amount: "0.100" }]], 1000, 1100)).toEqual(held)
  })

  it("a fractional quantity that is a whole number of fils is exact; a line with a non-positive quantity is held", () => {
    const i = inv(1.5, 0.5, 0)
    expect(splitOverOriginalInvoice(i, plain(i), [], 750, 0)).toEqual({ ok: true, tax_lines: [] })
    expect(splitOverOriginalInvoice(i, plain(i), [], 751, 0)).toEqual({ ok: false, reason: "invalid_amount" })
    expect(splitOverOriginalInvoice(inv(1, 0), plain(inv(1, 0)), [], 1, 0)).toEqual({ ok: false, reason: "invoice_unverified" })
  })

  it("refuses a refund amount that is not a positive whole number of fils", () => {
    const i = inv(10)
    for (const bad of [0, -5, 1.5, Number.NaN]) expect(splitOverOriginalInvoice(i, plain(i), [], bad, 0)).toEqual({ ok: false, reason: "invalid_amount" })
  })

  it("half-fil shares go to the largest remainder, ties to the lowest line, and the sum is exact", () => {
    const i: RecordedInvoice = {
      lines: [{ sku: "a", qty: 1, price: 1.001, tax_class: "standard", rate: "10.00" }, { sku: "b", qty: 1, price: 1.001, tax_class: "standard", rate: "10.00" }, { sku: "c", qty: 1, price: 1.001, tax_class: "standard", rate: "10.00" }],
      item_tax_total: 0.3, shipping_tax_total: 0, expected_invoice_total: 3.303,
    }
    const o: OrderTax = { lines: i.lines, tax: ["a", "b", "c"].map((sku) => ({ sku, tax: "0.100", rate: "10.00" })) }
    for (const amount of [1, 2, 3, 1101, 2202, 3303]) {
      const out = splitOverOriginalInvoice(i, o, [], amount, 0) as any
      expect(out.ok).toBe(true)
      expect(filsOf(out.tax_lines)).toBe(amount)
    }
  })
})

describe("refund basis: currency, replay and earlier held refunds", () => {
  const { order } = randomOrder(3, { discounts: false, sameDelivery: true, inclusive: false })
  const rec = recorded(order) ?? recorded(randomOrder(5, { discounts: false, sameDelivery: true, inclusive: false }).order)!

  it("only the BHD ledger is served: another currency is refused with no split and no conversion, whatever its decimals", () => {
    for (const cur of ["usd", "sar", "kwd", "jpy", "eur"]) {
      expect(refund(order, rec.invoice, [], 1000, 0, "standalone", "refund_c", cur)).toEqual({ ok: false, reason: "unsupported_currency" })
      expect(refund(order, rec.invoice, [], 1000, 0, "external", "refund_c", cur)).toEqual({ ok: false, reason: "unsupported_currency" })
    }
    expect(refund(order, rec.invoice, [], 1000, 0, "standalone", "refund_c", "BHD").ok).toBe(true)
  })

  it("a replay of the same refund builds the same event and the same id, and is not counted against itself", () => {
    const a = refund(order, rec.invoice, [], 1000, 0, "standalone", "refund_r")
    const b = refund(order, rec.invoice, [], 1000, 0, "standalone", "refund_r")
    expect(b).toEqual(a)
    expect(a.event.event_id).toBe("ref_refund_r:refunded")
    // Earlier refund in place (its own row excluded by the caller): the second refund is identical on replay too.
    const second = refund(order, rec.invoice, [a.event.tax_lines], 700, 1000, "standalone", "refund_s")
    expect(refund(order, rec.invoice, [a.event.tax_lines], 700, 1000, "standalone", "refund_s")).toEqual(second)
    expect(second.event.event_id).toBe("ref_refund_s:refunded")
  })

  it("a standalone and an externally recorded refund place the same amount over the same lines; only the external one carries its provider record", () => {
    const s = refund(order, rec.invoice, [], 1234, 0, "standalone", "refund_a")
    const e = refund(order, rec.invoice, [], 1234, 0, "external", "refund_a")
    expect(e.event.tax_lines).toEqual(s.event.tax_lines)
    expect(e.event.external_refund).toEqual(info)
    expect(s.event.external_refund).toBeUndefined()
  })

  it("an earlier refund that carried no split (held, or plain) blocks a later split of a taxed invoice until a person reconciles it", () => {
    const i: RecordedInvoice = { lines: [{ sku: "a", qty: 1, price: 10, tax_class: "standard", rate: "10.00" }], item_tax_total: 1, shipping_tax_total: 0, expected_invoice_total: 11 }
    const o: OrderTax = { lines: i.lines, tax: [{ sku: "a", tax: "1.000", rate: "10.00" }] }
    expect(splitOverOriginalInvoice(i, o, [[]], 1000, 1000)).toEqual({ ok: false, reason: "invoice_unverified" })
    // An earlier credit on a line the invoice does not have is not guessed at either.
    expect(splitOverOriginalInvoice(i, o, [[{ sku: "zz", rate: "10.00", taxable_amount: "1.000", tax_amount: "0.100" }]], 1000, 1100)).toEqual({ ok: false, reason: "invoice_unverified" })
    // An earlier credit above a line's remaining part is not guessed at either.
    expect(splitOverOriginalInvoice(i, o, [[{ sku: "a", rate: "10.00", taxable_amount: "10.001", tax_amount: "0.000" }]], 1000, 1000)).toEqual({ ok: false, reason: "invoice_unverified" })
  })

  it("an order that no longer matches its recorded invoice is held, with the recorded figures untouched", () => {
    const i: RecordedInvoice = { lines: [{ sku: "a", qty: 1, price: 10, tax_class: "standard", rate: "10.00" }], item_tax_total: 1, shipping_tax_total: 0, expected_invoice_total: 11 }
    const amended: OrderTax = { lines: [{ sku: "a", qty: 1, price: 10.001, tax_class: "standard", rate: "10.00" }], tax: [{ sku: "a", tax: "1.000", rate: "10.00" }] }
    expect(splitOverOriginalInvoice(i, amended, [], 1000, 0)).toEqual({ ok: false, reason: "invoice_amended" })
  })
})
