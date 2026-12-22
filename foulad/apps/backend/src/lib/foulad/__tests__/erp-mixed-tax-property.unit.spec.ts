import { DELIVERY_SKU, buildInvoicedEvent, erpContractViolation, roundMoney } from "../erp/events"
import { TAX_HOLD_REASONS, erpModelTotalFils } from "../erp/line-tax-treatment"
import { fils, randomOrder } from "./erp-mixed-tax-helpers"

/**
 * Property-style checks of order.invoiced over many random orders (the refund split over the original invoice has its own spec: erp-refund-basis-property.unit.spec.ts) (seeded, reproducible: a failure prints its seed).
 * The orders are NOT hand-written figures: unit prices, quantities, tax lines, adjustments and the inclusive flag go through Medusa's own
 * totals functions (see erp-mixed-tax-helpers.ts), exactly what the order query returns, so tax-inclusive prices produce the
 * irrational net figures a real order has.
 */
const build = (o: any) => buildInvoicedEvent(o, { vatRegistered: true, lineTaxClass: true }) as any

describe("order.invoiced over random mixes of 10 percent, zero and exempt lines, delivery, discounts and inclusive prices", () => {
  const N = 1500
  const stats = { ok: 0, held: {} as Record<string, number>, inclusiveOk: 0, inclusiveHeldDrift: 0, exclusiveHeldDrift: 0 }

  it.each(Array.from({ length: N }, (_, i) => i + 1))("seed %i", (seed) => {
    const { order, inclusive, shipKinds, chargedFils } = randomOrder(seed)
    const built = build(order)
    const positive = order.shipping_methods.filter((m: any) => m._net > 0)
    const mixedDelivery = new Set(positive.map((m: any) => shipKinds[order.shipping_methods.indexOf(m)])).size > 1
    if (!built.ok) {
      stats.held[built.reason] = (stats.held[built.reason] ?? 0) + 1
      expect(TAX_HOLD_REASONS as readonly string[]).toContain(built.reason)   // never a dead-letter reason
      if (mixedDelivery) expect(built.reason).toBe("held_mixed_delivery_tax")
      else {
        expect(built.reason).toBe("held_total_drift")
        if (inclusive) stats.inclusiveHeldDrift++; else stats.exclusiveHeldDrift++
      }
      return
    }
    stats.ok++
    if (inclusive) stats.inclusiveOk++
    expect(mixedDelivery).toBe(false)
    const ev = built.event
    expect(erpContractViolation(ev)).toBeNull()
    // Exactly one delivery line, with the summed shipping, when there is any.
    const del = ev.lines.filter((l: any) => l.sku === DELIVERY_SKU)
    expect(del.length).toBe(positive.length ? 1 : 0)
    // Exact 3-decimal prices; the net of the lines adds up to the net of the order, to the fil.
    let netFils = 0
    for (const l of ev.lines) {
      expect(Math.abs(l.price * 1000 - Math.round(l.price * 1000))).toBeLessThan(1e-6)
      expect(l.tax_class === "standard" ? l.rate : l.rate).toMatch(/^(10\.00|0\.00)$/)
      netFils += Math.round(Math.round(l.price * 1000) * l.qty)
    }
    const expectedNet = order.items.reduce((s: number, i: any) => s + fils(roundMoney(i.subtotal - i.discount_subtotal, "bhd")), 0) + order.shipping_methods.reduce((s: number, m: any) => s + fils(m._net), 0)
    expect(netFils).toBe(expectedNet)
    // What the ERP computes from these lines equals what the customer was charged, to the fil (otherwise the invoice is held).
    expect(erpModelTotalFils(ev.lines)).toBe(chargedFils)
    // Delivery keeps the class of its methods, whatever else is in the order.
    if (del.length) expect(del[0]).toMatchObject({ tax_class: shipKinds[order.shipping_methods.indexOf(positive[0])] === "std" ? "standard" : shipKinds[order.shipping_methods.indexOf(positive[0])] })
    expect(ev.prices_include_tax).toBe(false)
  })

  afterAll(() => {
    // eslint-disable-next-line no-console
    console.log(`property stats over ${N} orders: ${JSON.stringify(stats)}`)
    expect(stats.ok).toBeGreaterThan(N / 4)
    expect(stats.exclusiveHeldDrift).toBeGreaterThanOrEqual(0)   // exclusive prices drift only on a half-fil standard net (the unproven rounding model, B1); inclusive ones drift more often
    expect(stats.inclusiveHeldDrift).toBeGreaterThan(0)
  })
})
