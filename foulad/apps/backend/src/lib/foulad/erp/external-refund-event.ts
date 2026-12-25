import { MathBN } from "@medusajs/framework/utils"
import { addMoney, compareMoney, roundMoney, subMoney, sumMoney } from "../finance/money"

/**
 * Credit-note enrichment of `payment.refunded` for refunds recorded OUTSIDE Sedra (payments.refund_record_external).
 * ADDITIVE and only for those refunds: gateway and offline refund events keep exactly the five fields they always had.
 *
 * ERP issues the credit note from `invoice_ref` + `tax_lines`; Core issues none (Core's credit notes are for returns and
 * cancellations only). All amounts are decimal STRINGS with BHD's 3 decimals (never floats), computed with the exact-decimal
 * helpers of finance/money.
 *
 *   invoice_ref      the original sales invoice to reverse: the id of its order.invoiced event (`ord_<order id>:invoiced`)
 *   tax_lines        the refund's share of every invoiced line: { sku, rate, taxable_amount, tax_amount }; [] when the order
 *                    carries no tax data (never omitted, never guessed)
 *   external_refund  { provider, provider_refund_reference, confirmed_at, confirmation_source }
 */
export const EXTERNAL_REFUND_PROVIDERS = ["benefit", "tap", "credimax"] as const
export const CONFIRMATION_SOURCES = ["provider_verified", "person_confirmed"] as const
export type ConfirmationSource = (typeof CONFIRMATION_SOURCES)[number]

/**
 * Fail-closed gate of the STANDALONE refund path (invoice_ref + tax_lines without external_refund). ERP main still requires all three
 * of invoice_ref, tax_lines and external_refund on payment.refunded, so the pair-only shape is rejected until the ERP change is merged
 * and deployed. OFF unless explicitly set; while off a standalone refund is recorded as a `held` outbox row (reason erp_not_deployed),
 * never delivered. Refunds recorded outside Sedra (all three fields) are not affected.
 */
export const STANDALONE_REFUND_ENV = "SEDRA_ERP_STANDALONE_REFUND"
export const standaloneRefundEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[STANDALONE_REFUND_ENV] ?? "").trim())
export const HELD_NOT_DEPLOYED = "erp_not_deployed"
export const HELD_INVOICE_AMENDED = "invoice_amended"
export const HELD_INVOICE_UNVERIFIED = "invoice_unverified"
/**
 * Containment of a deployed ERP fault in the money-only refund credit note: a confirmed external refund (invoice_ref + tax_lines) is kept
 * as a `held` row with the event as built and is not sent. Never releasable (release-allowlist.ts); lifting it takes a code change once
 * the ERP fix is deployed.
 */
export const HELD_REFUND_CREDIT_FAULT = "erp_refund_credit_fault"

export type RefundTaxLine = { sku: string; rate: string; taxable_amount: string; tax_amount: string }
export type ExternalRefundInfo = { provider: string; provider_refund_reference: string; confirmed_at: string; confirmation_source: ConfirmationSource }
export type ExternalRefundEnrichment = { invoice_ref: string; tax_lines: RefundTaxLine[]; external_refund: ExternalRefundInfo }

const DEC3_RE = /^\d+\.\d{3}$/
const RATE_RE = /^\d+\.\d{2}$/
const SHORT_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const num = (v: unknown) => (v === undefined || v === null || v === "" ? 0 : v)
const dec = (v: unknown) => roundMoney(num(typeof v === "object" && v && "value" in (v as any) ? (v as any).value : v))

export type Basis = { sku: string; net: string; tax: string; gross: string; rate: string; qty: number }

/** The summed percent rate (2 decimals) of a line's persisted Medusa tax lines; null when none carries a rate. Shared with the invoice line treatment (line-tax-treatment.ts). */
export function persistedTaxRate(taxLines: any[] | undefined): string | null {
  const fromLines = (taxLines ?? []).filter((t) => t && t.rate !== undefined && t.rate !== null)
  return fromLines.length ? MathBN.add(0, ...fromLines.map((t) => t.rate)).toFixed(2) : null
}

/** The percent rate of a line: Medusa's own tax lines when loaded, otherwise tax over net (2 decimals). */
function rateOf(taxLines: any[] | undefined, net: string, tax: string): string {
  const persisted = persistedTaxRate(taxLines)
  if (persisted !== null) return persisted
  if (MathBN.eq(net, 0) || MathBN.eq(tax, 0)) return "0.00"
  return MathBN.div(MathBN.mult(tax, 100), net).toFixed(2, 4)
}

/**
 * What was invoiced, line by line: items and delivery, net of discounts, with Core's own tax. A line without a positive net or
 * tax is not part of the basis. Returns `hasTaxData: false` when no line carries any tax figure.
 */
export function basisOf(order: any, deliverySku: string): { lines: Basis[]; hasTaxData: boolean } {
  const lines: Basis[] = []
  let hasTaxData = false
  for (const i of order.items ?? []) {
    if (!(Number(num(i.quantity)) > 0)) continue
    const discount = i.discount_subtotal !== undefined && i.discount_subtotal !== null ? dec(i.discount_subtotal) : sumMoney((i.adjustments ?? []).map((a: any) => dec(a.amount)))
    const net = subMoney(dec(i.subtotal), discount)
    const tax = dec(i.tax_total)
    if (MathBN.gt(tax, 0) || (i.tax_lines ?? []).length) hasTaxData = true
    lines.push({ sku: String(i.variant_sku || i.variant_id || i.id), net, tax, gross: addMoney(net, tax), rate: rateOf(i.tax_lines, net, tax), qty: Number(num(i.quantity)) })
  }
  for (const m of order.shipping_methods ?? []) {
    const gross0 = m.subtotal !== undefined && m.subtotal !== null ? dec(m.subtotal) : dec(m.amount)
    const net = subMoney(gross0, dec(m.discount_subtotal))
    const tax = dec(m.tax_total)
    if (MathBN.gt(tax, 0) || (m.tax_lines ?? []).length) hasTaxData = true
    lines.push({ sku: deliverySku, net, tax, gross: addMoney(net, tax), rate: rateOf(m.tax_lines, net, tax), qty: 1 })
  }
  return { lines: lines.filter((l) => compareMoney(l.gross, 0) > 0), hasTaxData }
}

/** The gross total of the invoice basis as the order stands now (the figure to compare with what the posted invoice was built from). */
export function invoiceBasisTotal(order: any, deliverySku: string): string {
  return sumMoney(basisOf(order, deliverySku).lines.map((l) => l.gross))
}

/**
 * Does the order still match the invoice that was posted for it? `postedTotal` is the posted invoice's expected total (Core's own
 * figure stored with the order.invoiced outbox row). An order amended after invoicing (items or prices changed) no longer matches,
 * and tax_lines computed from it would not reverse the posted invoice. null = the posted total is unknown (cannot be verified).
 */
export function invoiceMatchesOrder(order: any, deliverySku: string, postedTotal: unknown): boolean | null {
  if (postedTotal === undefined || postedTotal === null || postedTotal === "") return null
  return compareMoney(invoiceBasisTotal(order, deliverySku), dec(postedTotal)) === 0
}

export type TaxLinesResult = { ok: true; tax_lines: RefundTaxLine[] } | { ok: false; reason: "invalid_amount" }

/**
 * The refund's share of the invoice, per line. `refund` is the gross amount given back (decimal). Every line gets
 * round(line x refund / invoice total) for its net and its tax (half away from zero); the rounding difference (a few fils at
 * most) goes to the largest line's taxable amount, so taxable + tax of all lines always adds up to exactly the refund. A full
 * refund reproduces the invoice's own figures. A refund above the invoice total cannot be split and is refused.
 */
export function refundTaxLines(order: any, refund: unknown, deliverySku: string, priorRefunded?: string): TaxLinesResult {
  const r = dec(refund)
  if (!MathBN.gt(r, 0)) return { ok: false, reason: "invalid_amount" }
  const { lines, hasTaxData } = basisOf(order, deliverySku)
  if (!lines.length) return { ok: true, tax_lines: [] }
  const total = sumMoney(lines.map((l) => l.gross))
  // The cap comes before the tax-data check: an order without VAT is capped at its invoice total too.
  if (compareMoney(r, total) > 0 || (priorRefunded !== undefined && compareMoney(addMoney(r, dec(priorRefunded)), total) > 0)) return { ok: false, reason: "invalid_amount" }
  if (!hasTaxData) return { ok: true, tax_lines: [] }
  const share = (amount: string) => roundMoney(MathBN.div(MathBN.mult(amount, r), total))
  const out = lines.map((l) => ({ sku: l.sku, rate: l.rate, taxable_amount: share(l.net), tax_amount: share(l.tax), gross: l.gross }))
  const residue = subMoney(r, sumMoney(out.flatMap((l) => [l.taxable_amount, l.tax_amount])))
  if (!MathBN.eq(residue, 0)) {
    const big = out.reduce((a, b) => (compareMoney(b.gross, a.gross) > 0 ? b : a))
    big.taxable_amount = addMoney(big.taxable_amount, residue)
    if (MathBN.lt(big.taxable_amount, 0)) return { ok: false, reason: "invalid_amount" }
  }
  return { ok: true, tax_lines: out.map(({ sku, rate, taxable_amount, tax_amount }) => ({ sku, rate, taxable_amount, tax_amount })) }
}

/** Core-side mirror of the contract for the three additive fields: the first violated rule as `field: reason`, or null. */
export function externalRefundViolation(ev: any): string | null {
  const has = ["invoice_ref", "tax_lines", "external_refund"].filter((k) => ev[k] !== undefined)
  if (!has.length) return null
  // invoice_ref and tax_lines always come together; external_refund is optional (a standalone offline or gateway refund omits it) but never alone.
  if (ev.invoice_ref === undefined || ev.tax_lines === undefined) return "external_refund: invoice_ref and tax_lines come together, with or without external_refund"
  if (typeof ev.invoice_ref !== "string" || !/^[A-Za-z0-9_.:-]{8,96}$/.test(ev.invoice_ref)) return "invoice_ref: invalid"
  if (!Array.isArray(ev.tax_lines) || ev.tax_lines.length > 400) return "tax_lines: array expected"
  for (const [i, l] of ev.tax_lines.entries()) {
    if (!l || Object.keys(l).sort().join() !== "rate,sku,tax_amount,taxable_amount") return `tax_lines[${i}]: sku, rate, taxable_amount and tax_amount`
    if (typeof l.sku !== "string" || !l.sku || l.sku.length > 64) return `tax_lines[${i}].sku: invalid`
    if (typeof l.rate !== "string" || !RATE_RE.test(l.rate)) return `tax_lines[${i}].rate: decimal string expected`
    if (typeof l.taxable_amount !== "string" || !DEC3_RE.test(l.taxable_amount)) return `tax_lines[${i}].taxable_amount: decimal string expected`
    if (typeof l.tax_amount !== "string" || !DEC3_RE.test(l.tax_amount)) return `tax_lines[${i}].tax_amount: decimal string expected`
  }
  const x = ev.external_refund
  if (x === undefined) return null
  if (!x || typeof x !== "object" || Object.keys(x).sort().join() !== "confirmation_source,confirmed_at,provider,provider_refund_reference") return "external_refund: provider, provider_refund_reference, confirmed_at, confirmation_source"
  if (!(EXTERNAL_REFUND_PROVIDERS as readonly string[]).includes(x.provider)) return "external_refund.provider: invalid"
  if (typeof x.provider_refund_reference !== "string" || !SHORT_RE.test(x.provider_refund_reference)) return "external_refund.provider_refund_reference: invalid"
  if (typeof x.confirmed_at !== "string" || Number.isNaN(Date.parse(x.confirmed_at))) return "external_refund.confirmed_at: ISO timestamp expected"
  if (!(CONFIRMATION_SOURCES as readonly string[]).includes(x.confirmation_source)) return "external_refund.confirmation_source: invalid"
  return null
}


export type CreditLine = { sku: string; qty: number }
/** The gross value of returned lines at the invoice's own prices (a line's gross x qty / ordered qty, rounded per sku; never above the line). Delivery is never returned by lines. */
export function returnedValue(order: any, lines: CreditLine[], deliverySku: string): string {
  const { lines: basis } = basisOf(order, deliverySku)
  const bySku = new Map<string, { gross: string; qty: number }>()
  for (const l of basis) if (l.sku !== deliverySku) { const p = bySku.get(l.sku); bySku.set(l.sku, { gross: addMoney(p?.gross ?? 0, l.gross), qty: (p?.qty ?? 0) + l.qty }) }
  return sumMoney(lines.map((r) => { const b = bySku.get(r.sku); if (!b || !(b.qty > 0)) return "0.000"; const q = Math.min(r.qty, b.qty); return roundMoney(MathBN.div(MathBN.mult(b.gross, q), b.qty)) }))
}

/**
 * What ONE credit note for these returned units comes to, rounded as the posted invoice is (events.ts buildInvoicedEvent): net per line,
 * tax once on the summed figure. Rounding tax line by line instead can exceed the invoice by a fils that was never charged.
 */
export function returnNoteValue(order: any, lines: CreditLine[]): string {
  const bySku = new Map<string, { net: string; tax: any; qty: number }>()
  for (const i of order.items ?? []) {
    const qty = Number(num(i.quantity))
    if (!(qty > 0)) continue
    const discount = i.discount_subtotal !== undefined && i.discount_subtotal !== null ? MathBN.convert(i.discount_subtotal) : MathBN.add(0, ...(i.adjustments ?? []).map((a: any) => a.amount))
    const sku = String(i.variant_sku || i.variant_id || i.id)
    const p = bySku.get(sku)
    bySku.set(sku, { net: addMoney(p?.net ?? 0, roundMoney(MathBN.sub(i.subtotal ?? 0, discount))), tax: MathBN.add(p?.tax ?? 0, i.tax_total ?? 0), qty: (p?.qty ?? 0) + qty })
  }
  const share = (v: any, sku: string, q: number) => MathBN.div(MathBN.mult(v, Math.min(q, bySku.get(sku)!.qty)), bySku.get(sku)!.qty)
  const known = lines.filter((l) => bySku.has(l.sku))
  const net = sumMoney(known.map((l) => roundMoney(share(bySku.get(l.sku)!.net, l.sku, l.qty))))
  return addMoney(net, roundMoney(MathBN.add(0, ...known.map((l) => share(bySku.get(l.sku)!.tax, l.sku, l.qty)))))
}

/**
 * Never credit an order's invoice twice: standalone refunds (money-only credit notes) + returns + a cancellation must stay within the invoice total.
 * `thisReturn` is the return being sent (null for a cancellation, which credits everything still returnable). A violation is held in Core
 * (never sent: ERP would answer a permanent 422 refund_exceeds_invoice).
 */
export function creditWithinInvoice(order: any, deliverySku: string, c: { standaloneRefunded: string; earlierReturns: CreditLine[][]; thisReturn: CreditLine[] | null }): { ok: boolean; invoiced: string; credited: string } {
  const { lines } = basisOf(order, deliverySku)
  const invoiced = sumMoney(lines.map((l) => l.gross))
  const returned = sumMoney(c.earlierReturns.map((r) => returnedValue(order, r, deliverySku)))
  const mine = c.thisReturn ? returnedValue(order, c.thisReturn, deliverySku) : subMoney(invoiced, returned)
  const credited = addMoney(addMoney(c.standaloneRefunded, returned), mine)
  return { ok: compareMoney(credited, invoiced) <= 0, invoiced, credited }
}
