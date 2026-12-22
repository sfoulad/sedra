import { BigNumber, getLineItemTotals, getShippingMethodTotals } from "@medusajs/framework/utils"
import { DELIVERY_SKU, buildInvoicedEvent, liveTaxOf, roundMoney, type RefundBasisInput } from "../erp/events"
import { NO_CREDITS, type RefundContext } from "../erp/refund-basis"

/**
 * Orders for the property and conformance specs (seeded, reproducible). The orders are NOT hand-written figures: unit prices, quantities, tax lines, adjustments and the inclusive flag go through Medusa's own
 * totals functions (getLineItemTotals, getShippingMethodTotals), exactly what the order query returns, so tax-inclusive prices produce the
 * irrational net figures a real order has.
 */
export const STD = [{ code: "BH-VAT", description: "VAT", rate: 10 }]
export const ZERO = [{ code: "BH-ZERO", description: "Zero rated", rate: 0 }]
export const EXEMPT = [{ code: "BH-EXEMPT", description: "Exempt supply", rate: 0 }]
export const KINDS = ["std", "zero", "exempt"] as const
export type Kind = (typeof KINDS)[number]
export const taxLinesOf = (k: Kind) => (k === "std" ? STD : k === "zero" ? ZERO : EXEMPT)

export function prng(seed: number) {
  let s = seed >>> 0
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const numOf = (b: any) => Number(b?.numeric ?? b?.value ?? b)
export const fils = (v: number | string) => Math.round(Number(v) * 1000)

export type Spec = { inclusive: boolean; items: number; shipping: number; discounts: boolean; sameDelivery: boolean; dupSku: boolean }
export function randomOrder(seed: number, spec: Partial<Spec> = {}) {
  const r = prng(seed)
  const inclusive = spec.inclusive ?? r() < 0.5
  const nItems = spec.items ?? 1 + Math.floor(r() * 7)
  const items: any[] = []
  const kinds: Kind[] = []
  let total = 0
  for (let k = 0; k < nItems; k++) {
    const qty = 1 + Math.floor(r() * 4)
    const unit = Math.round(r() * 30000) / 1000 + 0.001
    const kind = KINDS[Math.floor(r() * 3)]
    const incl = inclusive
    const tl = taxLinesOf(kind)
    const adjustments = (spec.discounts ?? r() < 0.3) ? [{ amount: Math.round(r() * unit * qty * 400) / 1000, is_tax_inclusive: incl }] : []
    const t: any = getLineItemTotals({ id: `i${k}`, unit_price: new BigNumber(unit), quantity: new BigNumber(qty), is_tax_inclusive: incl, tax_lines: tl as any, adjustments: adjustments as any } as any, {})
    total += numOf(t.total)
    kinds.push(kind)
    items.push({ id: `i${k}`, quantity: qty, variant_sku: spec.dupSku && k === 1 ? "SKU0" : `SKU${k}`, subtotal: numOf(t.subtotal), discount_subtotal: numOf(t.discount_subtotal), tax_total: numOf(t.tax_total), tax_lines: tl })
  }
  const nShip = spec.shipping ?? Math.floor(r() * 3)
  const shipping: any[] = []
  const shipKinds: Kind[] = []
  const base = KINDS[Math.floor(r() * 3)]
  for (let k = 0; k < nShip; k++) {
    const kind = spec.sameDelivery ? base : KINDS[Math.floor(r() * 3)]
    const amount = Math.round(r() * 5000) / 1000
    const tl = taxLinesOf(kind)
    const t: any = getShippingMethodTotals({ id: `s${k}`, amount: new BigNumber(amount), is_tax_inclusive: inclusive, tax_lines: tl as any, adjustments: [] } as any, {})
    total += numOf(t.total)
    shipKinds.push(kind)
    shipping.push({ amount, subtotal: numOf(t.subtotal), discount_subtotal: numOf(t.discount_subtotal), tax_total: numOf(t.tax_total), tax_lines: tl, _net: roundMoney(numOf(t.subtotal) - numOf(t.discount_subtotal), "bhd") })
  }
  const order = { id: "order_01PROP", currency_code: "bhd", created_at: "2026-12-20T09:00:00Z", customer_id: "cus_1", customer: { first_name: "A", last_name: "B" }, total, items, shipping_methods: shipping }
  return { order, inclusive, kinds, shipKinds, chargedFils: fils(roundMoney(total, "bhd")) }
}

/** One explicit order line through Medusa's real totals: gross unit price when `inclusive`, net otherwise. `discount` is a fixed amount in the same terms as the price. */
export function lineThroughMedusa(id: string, sku: string, qty: number, unit: number, kind: Kind, inclusive: boolean, discount = 0) {
  const tl = taxLinesOf(kind)
  const adjustments = discount ? [{ amount: discount, is_tax_inclusive: inclusive }] : []
  const t: any = getLineItemTotals({ id, unit_price: new BigNumber(unit), quantity: new BigNumber(qty), is_tax_inclusive: inclusive, tax_lines: tl as any, adjustments: adjustments as any } as any, {})
  return { item: { id, quantity: qty, variant_sku: sku, subtotal: numOf(t.subtotal), discount_subtotal: numOf(t.discount_subtotal), tax_total: numOf(t.tax_total), tax_lines: tl }, total: numOf(t.total) }
}
export function shippingThroughMedusa(id: string, amount: number, kind: Kind, inclusive: boolean) {
  const tl = taxLinesOf(kind)
  const t: any = getShippingMethodTotals({ id, amount: new BigNumber(amount), is_tax_inclusive: inclusive, tax_lines: tl as any, adjustments: [] } as any, {})
  return { method: { amount, subtotal: numOf(t.subtotal), discount_subtotal: numOf(t.discount_subtotal), tax_total: numOf(t.tax_total), tax_lines: tl, _net: roundMoney(numOf(t.subtotal) - numOf(t.discount_subtotal), "bhd") }, total: numOf(t.total) }
}

/**
 * What the refund basis is built from, produced by Core's REAL invoice builder: the stored `order.invoiced` row is its event (lines) and its `core` totals,
 * and the order's persisted tax lines are read for an invoice that recorded no class. `lineTaxClass` is the SEDRA_ERP_LINE_TAX_CLASS flag of the invoice.
 * `null` when the builder holds the invoice (then there is no invoice to refund against).
 */
export function basisInputOf(order: any, opts: { lineTaxClass?: boolean; credits?: Partial<RefundContext> } = {}): RefundBasisInput | null {
  const b: any = buildInvoicedEvent(order, { vatRegistered: true, lineTaxClass: !!opts.lineTaxClass })
  if (!b.ok) return null
  return {
    invoice: { lines: b.event.lines, item_tax_total: b.core.item_tax_total, shipping_tax_total: b.core.shipping_tax_total, expected_invoice_total: b.core.expected_invoice_total },
    credits: { ...NO_CREDITS, ...(opts.credits ?? {}) },
    live: liveTaxOf(order, DELIVERY_SKU),
  }
}
