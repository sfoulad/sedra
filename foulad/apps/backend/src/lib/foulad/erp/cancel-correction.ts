import { MathBN } from "@medusajs/framework/utils"
import { addMoney, compareMoney, roundMoney, subMoney, sumMoney } from "../finance/money"
import { basisOf, type CreditLine, type RefundTaxLine } from "./external-refund-event"

/**
 * Amount-aware cancellation (Core side of the proposal on sedra-internal-contracts issue 39, comment 7927062385).
 *
 * ERP's `order.cancelled` is a FULL credit note. After standalone partial refunds (or returns) that would credit the invoice a second
 * time. Proposed additive wire: `order.cancelled` with optional `credit_amount` (3dp decimal string, > 0) and `tax_lines` (same shape as
 * `payment.refunded`; always together; lines sum to credit_amount): the REMAINING correction only. Without them the event is the full
 * credit note as today.
 *
 * remaining = invoice (per sku: taxable + tax) - standalone refunds' tax_lines - the value of every return (qty share of the invoiced line),
 * floored at zero per sku and per component, exact decimals. MONEY ONLY: stock never moves here (returns keep order.returned / inventory path),
 * and the inputs are credit rows only, so a stock-only movement can never credit money.
 *
 * HELD until ERP confirms the fields: nothing carrying them is delivered (see outbox hold `erp_amount_cancel_unconfirmed`).
 */
export const CANCEL_AMOUNT_WIRE_CONFIRMED = false
export const HELD_CANCEL_AMOUNT = "erp_amount_cancel_unconfirmed"
/**
 * An earlier standalone refund recorded only its amount (an explicit empty `tax_lines`: the invoice carried no tax data), so what it credited per sku is unknown.
 * Core cannot compute the remainder exactly and must not send a FULL credit note on top of it (invoice 10.000, refund 4.000, full cancellation 10.000 = 14.000
 * credited): the cancellation is HELD with this reason for a person, with no event. Never released automatically (not in the release catalogue).
 */
export const HELD_CANCEL_UNPLACED = "held_cancel_prior_credit_unplaced"

export type CancelCorrection =
  | { kind: "full" }                                                    // nothing credited before: the plain event, today's wire
  | { kind: "none" }                                                    // the invoice is already fully credited: nothing to send
  | { kind: "unplaced" }                                                // an earlier standalone refund has no tax split: the remainder cannot be placed exactly (held, see HELD_CANCEL_UNPLACED)
  | { kind: "partial"; credit_amount: string; tax_lines: RefundTaxLine[] }

type Part = { taxable: string; tax: string }
const zero = (): Part => ({ taxable: "0.000", tax: "0.000" })

export function remainingCancelCorrection(
  order: any, deliverySku: string,
  prior: { standaloneTaxLines: RefundTaxLine[][]; returns: CreditLine[][]; /** The most that may still be credited (return-cap.ts cancelCap). */ cap?: string },
): CancelCorrection {
  const { lines } = basisOf(order, deliverySku)
  // One entry per sku (as returnedValue does): the invoiced net, tax and quantity; the rate of the first line.
  const inv = new Map<string, { rate: string; net: string; tax: string; qty: number }>()
  for (const l of lines) {
    const p = inv.get(l.sku)
    inv.set(l.sku, { rate: p?.rate ?? l.rate, net: addMoney(p?.net ?? 0, l.net), tax: addMoney(p?.tax ?? 0, l.tax), qty: (p?.qty ?? 0) + l.qty })
  }
  if (!inv.size) return { kind: "full" }
  const credited = new Map<string, Part>()
  const add = (sku: string, taxable: string, tax: string) => {
    const p = credited.get(sku) ?? zero()
    credited.set(sku, { taxable: addMoney(p.taxable, taxable), tax: addMoney(p.tax, tax) })
  }
  let any = false
  // A standalone refund of an invoice without tax data carries tax_lines [] (only its amount is known): it credited part of the invoice that no sku can be charged with.
  if (prior.standaloneTaxLines.some((refund) => refund.length === 0)) return { kind: "unplaced" }
  for (const refund of prior.standaloneTaxLines) for (const t of refund) { add(t.sku, t.taxable_amount, t.tax_amount); any = true }
  for (const ret of prior.returns) for (const r of ret) {
    const i = inv.get(r.sku)
    if (!i || r.sku === deliverySku || !(i.qty > 0)) continue
    const q = Math.min(r.qty, i.qty)
    add(r.sku, roundMoney(MathBN.div(MathBN.mult(i.net, q), i.qty)), roundMoney(MathBN.div(MathBN.mult(i.tax, q), i.qty)))
    any = true
  }
  if (!any) return { kind: "full" }
  const out: RefundTaxLine[] = []
  for (const [sku, i] of inv) {
    const c = credited.get(sku) ?? zero()
    const taxable = compareMoney(i.net, c.taxable) > 0 ? subMoney(i.net, c.taxable) : "0.000"
    const tax = compareMoney(i.tax, c.tax) > 0 ? subMoney(i.tax, c.tax) : "0.000"
    if (compareMoney(taxable, 0) > 0 || compareMoney(tax, 0) > 0) out.push({ sku, rate: i.rate, taxable_amount: taxable, tax_amount: tax })
  }
  // The cap is on the invoice TOTAL (ERP: refund_exceeds_invoice). A line credited beyond its own value by a refund spread across lines plus
  // a return of that line must not hand the surplus back to other lines: when the per-line remainders exceed total remaining, scale them down.
  const invoiced = sumMoney([...inv.values()].flatMap((i) => [i.net, i.tax]))
  const totalCredited = sumMoney([...credited.values()].flatMap((p) => [p.taxable, p.tax]))
  const left = compareMoney(invoiced, totalCredited) > 0 ? subMoney(invoiced, totalCredited) : "0.000"
  const target = prior.cap !== undefined && compareMoney(prior.cap, left) < 0 ? prior.cap : left
  if (!out.length || compareMoney(target, 0) <= 0) return { kind: "none" }
  const sumOf = (ls: RefundTaxLine[]) => sumMoney(ls.flatMap((l) => [l.taxable_amount, l.tax_amount]))
  let result = out
  const have = sumOf(out)
  if (compareMoney(have, target) > 0) {
    const scale = (v: string) => roundMoney(MathBN.div(MathBN.mult(v, target), have))
    result = out.map((l) => ({ ...l, taxable_amount: scale(l.taxable_amount), tax_amount: scale(l.tax_amount) }))
    const residue = subMoney(target, sumOf(result))
    if (!MathBN.eq(residue, 0)) {
      const big = result.reduce((a, b) => (compareMoney(b.taxable_amount, a.taxable_amount) > 0 ? b : a))
      big.taxable_amount = addMoney(big.taxable_amount, residue)
    }
    result = result.filter((l) => compareMoney(l.taxable_amount, 0) > 0 || compareMoney(l.tax_amount, 0) > 0)
  }
  return { kind: "partial", credit_amount: sumOf(result), tax_lines: result }
}

/** Mirror of the proposed ERP rule for the two additive fields of order.cancelled: the first violated rule or null. */
export function cancelAmountViolation(ev: any): string | null {
  if (ev.credit_amount === undefined && ev.tax_lines === undefined) return null
  if (ev.credit_amount === undefined || ev.tax_lines === undefined) return "credit_amount: credit_amount and tax_lines come together"
  if (typeof ev.credit_amount !== "string" || !/^\d{1,9}\.\d{3}$/.test(ev.credit_amount) || !/[1-9]/.test(ev.credit_amount)) return "credit_amount: positive 3dp decimal string expected"
  if (!Array.isArray(ev.tax_lines) || !ev.tax_lines.length || ev.tax_lines.length > 400) return "tax_lines: 1 to 400 lines"
  let sum = "0.000"
  for (const [i, l] of ev.tax_lines.entries()) {
    if (!l || Object.keys(l).sort().join() !== "rate,sku,tax_amount,taxable_amount") return `tax_lines[${i}]: sku, rate, taxable_amount and tax_amount`
    if (typeof l.sku !== "string" || !l.sku || l.sku.length > 64) return `tax_lines[${i}].sku: invalid`
    if (typeof l.rate !== "string" || !/^\d+\.\d{2}$/.test(l.rate)) return `tax_lines[${i}].rate: decimal string expected`
    for (const f of ["taxable_amount", "tax_amount"]) if (typeof l[f] !== "string" || !/^\d+\.\d{3}$/.test(l[f])) return `tax_lines[${i}].${f}: decimal string expected`
    sum = addMoney(addMoney(sum, l.taxable_amount), l.tax_amount)
  }
  return compareMoney(sum, ev.credit_amount) === 0 ? null : "tax_lines: lines must sum to credit_amount"
}
