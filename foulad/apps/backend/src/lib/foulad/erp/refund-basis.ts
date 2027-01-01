import { erpModelTotalFils } from "./line-tax-treatment"
import type { RefundTaxLine } from "./external-refund-event"

/**
 * The split of a refund over the ORIGINAL invoice (owner decision 2026-12-22): the lines, discounts and tax treatment recorded on the
 * `order.invoiced` row, less the splits of earlier refunds. Pure integer fils (BigInt products), no float decides a figure.
 *
 *   net     the recorded wire lines (qty x net unit price), exact
 *   VAT     classed lines: the total the ERP computes from them (erpModelTotalFils); classless lines: the recorded item + shipping VAT
 *   per sku classed: over the standard lines by net; classless: over the order's persisted per-sku tax, only when it is within one fil
 *           per taxed line of the recorded VAT
 *   refund  over what REMAINS of every net and tax part, largest remainder, lowest line wins a tie, never above a part: a refund of
 *           everything that remains is the remainder itself, so the credits of one invoice add up to it exactly and never pass it
 *
 * Anything that cannot be placed exactly is refused with a hold reason for a person; nothing is adjusted.
 */
type Line = { sku: string; qty: number; price: number; tax_class?: string; rate?: string }
export type RecordedInvoice = { lines: Line[]; item_tax_total: number; shipping_tax_total: number; expected_invoice_total: number }
/** The order as it stands: its lines rebuilt the way the invoice was (for the net check) and its persisted per-line tax and rate. */
export type OrderTax = { lines: Line[]; tax: { sku: string; tax: string; rate: string }[] }

export type OriginalSplit = { ok: true; tax_lines: RefundTaxLine[] } | { ok: false; reason: "invalid_amount" | "invoice_amended" | "invoice_unverified" }

const DECIMAL = /^(\d+)(?:\.(\d+))?$/

/**
 * A BHD amount as whole fils, read exactly from its decimal text (no float arithmetic, no rounding). A JSON number is first written
 * with six decimals, which removes binary float noise (0.30000000000000004) but keeps a real extra digit (1.0005). `null` when the value
 * is not a non-negative plain decimal or has a non-zero digit beyond the third decimal: such a figure is never rounded here.
 */
export function exactFils(v: unknown): number | null {
  const raw = typeof v === "number" ? (Number.isFinite(v) ? v.toFixed(6) : "") : typeof v === "string" ? v.trim() : ""
  const m = DECIMAL.exec(raw)
  if (!m) return null
  const frac = m[2] ?? ""
  if (/[1-9]/.test(frac.slice(3))) return null
  const fils = Number(m[1]) * 1000 + Number(frac.slice(0, 3).padEnd(3, "0"))
  return Number.isSafeInteger(fils) ? fils : null
}
/** Same as exactFils, with NaN for an inexact figure (the refund guards `!(refund > 0)` then refuse it). */
export const toFils = (v: unknown) => exactFils(v) ?? NaN

/** One recorded line's net in fils, exact: unit price in fils times quantity (at most 3 decimals); `null` when that is not a whole number of fils. */
function lineFils(l: Line): number | null {
  const unit = exactFils(l.price)
  const qty = exactFils(l.qty)
  if (unit === null || qty === null || qty <= 0) return null
  const product = BigInt(unit) * BigInt(qty)
  if (product % BigInt(1000) !== BigInt(0)) return null
  return Number(product / BigInt(1000))
}
const decimal = (fils: number) => `${Math.floor(fils / 1000)}.${String(fils % 1000).padStart(3, "0")}`
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0)

/** `amount` over `weights` (non-negative integers): floor shares, then one fil each to the largest remainders, ties to the lowest index. */
export function apportion(weights: number[], amount: number): number[] {
  const total = weights.reduce((s, w) => s + BigInt(w), BigInt(0))
  if (amount === 0 || total === BigInt(0)) return weights.map(() => 0)
  const out = weights.map((w) => Number((BigInt(w) * BigInt(amount)) / total))
  const rem = weights.map((w) => (BigInt(w) * BigInt(amount)) % total)
  const byRemainder = weights.map((_, i) => i).sort((a, b) => (rem[b] > rem[a] ? 1 : rem[b] < rem[a] ? -1 : a - b))
  for (let i = 0, left = amount - sum(out); i < left; i++) out[byRemainder[i]]++
  return out
}

const netBySku = (lines: Line[]) => lines.reduce((m, l) => m.set(l.sku, (m.get(l.sku) ?? 0) + (lineFils(l) ?? NaN)), new Map<string, number>())

/** `refunded` (fils): every earlier refund of the order, plain ones included. `priors`: the tax_lines of those that carried a split. */
export function splitOverOriginalInvoice(inv: RecordedInvoice, order: OrderTax, priors: RefundTaxLine[][], refund: number, refunded: number): OriginalSplit {
  const unverified: OriginalSplit = { ok: false, reason: "invoice_unverified" }
  if (!Number.isSafeInteger(refund) || !Number.isSafeInteger(refunded) || !(refund > 0) || refunded < 0) return { ok: false, reason: "invalid_amount" }
  // Every recorded figure that is credited must be an exact whole number of fils. One that is not (a fourth decimal, a fractional fil) is never rounded: it is held for a person.
  const lineNets = inv.lines.map(lineFils)
  const taxTotals = [exactFils(inv.item_tax_total), exactFils(inv.shipping_tax_total)]
  if (lineNets.includes(null) || taxTotals.includes(null)) return unverified
  const net = sum(lineNets as number[])
  const model = erpModelTotalFils(inv.lines)
  const vat = model !== null ? model - net : sum(taxTotals as number[])
  if (refund + refunded > net + vat) return { ok: false, reason: "invalid_amount" }
  // An invoice without tax is credited with an explicit empty list, as the contract says.
  if (vat === 0 && !order.tax.some((t) => toFils(t.tax) > 0 || t.rate !== "")) return { ok: true, tax_lines: [] }

  const invoiced = netBySku(inv.lines), now = netBySku(order.lines)
  if ([...now.values()].some((n) => Number.isNaN(n))) return unverified
  if (invoiced.size !== now.size || [...invoiced].some(([sku, n]) => now.get(sku) !== n)) return { ok: false, reason: "invoice_amended" }

  // One group per (sku, rate): what the ERP finds an invoice row by.
  const groups: { sku: string; rate: string; net: number; tax: number }[] = []
  for (const l of inv.lines) {
    const rate = l.rate ?? order.tax.find((t) => t.sku === l.sku && t.rate !== "")?.rate ?? "0.00"
    let g = groups.find((x) => x.sku === l.sku && x.rate === rate)
    if (!g) groups.push((g = { sku: l.sku, rate, net: 0, tax: 0 }))
    g.net += lineFils(l) as number
  }
  let weights: number[]
  if (model !== null) weights = groups.map((g) => (Number(g.rate) > 0 ? g.net : 0))
  else {
    weights = groups.map((g) => sum(order.tax.filter((t) => t.sku === g.sku).map((t) => toFils(t.tax))))
    const taxed = order.tax.filter((t) => toFils(t.tax) > 0)
    if (Math.abs(sum(weights) - vat) > taxed.length || taxed.some((t) => t.rate === "" || groups.find((g) => g.sku === t.sku)!.rate !== t.rate)) return unverified
  }
  if (vat > 0 && sum(weights) === 0) return unverified
  apportion(weights, vat).forEach((tax, i) => { groups[i].tax = tax })

  const rem = groups.flatMap((g) => [g.net, g.tax])
  for (const prior of priors) {
    if (!prior.length && vat > 0) return unverified
    for (const p of prior) {
      const i = groups.findIndex((g) => g.sku === p.sku && g.rate === p.rate)
      if (i < 0) return unverified
      const taxable = exactFils(p.taxable_amount), tax = exactFils(p.tax_amount)
      if (taxable === null || tax === null) return unverified
      rem[2 * i] -= taxable
      rem[2 * i + 1] -= tax
      if (rem[2 * i] < 0 || rem[2 * i + 1] < 0) return unverified
    }
  }
  if (refund > sum(rem)) return { ok: false, reason: "invalid_amount" }
  const share = apportion(rem, refund)
  return {
    ok: true,
    tax_lines: groups
      .map((g, i) => ({ sku: g.sku, rate: g.rate, taxable_amount: decimal(share[2 * i]), tax_amount: decimal(share[2 * i + 1]) }))
      .filter((_, i) => share[2 * i] > 0 || share[2 * i + 1] > 0),
  }
}
