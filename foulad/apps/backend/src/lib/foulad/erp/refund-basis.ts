import { ERP_ACCEPTED_STANDARD_RATE, erpModelVatFils } from "./line-tax-treatment"

/**
 * The refund basis of an order (owner decision 2026-12-22, item 1): the ORIGINAL invoice's recorded line amounts, discounts and tax
 * treatment, NOT the live order and NOT the customer charge. Pure, exact, integer minor units (fils, BHD 3 decimals): no float arithmetic
 * decides a figure here, products are done in BigInt, and every input is parsed from its decimal text.
 *
 * What the basis is built from (the stored `order.invoiced` outbox row, never from current product or order data except where the invoice
 * recorded no per-line tax):
 *   - the wire lines (sku, qty, net unit price after discounts, optional tax_class and rate) give each line's NET exactly (price x qty; Core
 *     already carries any rounding residue as a second line of the same sku, so the lines add up to the invoice net to the fil);
 *   - an invoice whose every line states its class (SEDRA_ERP_LINE_TAX_CLASS): the VAT is the ERP model (erpModelVatFils, rounding UNPROVEN, B1)
 *     of the standard-rated nets, placed on the standard lines only, never across classes, by largest remainder with a fixed tie-break;
 *   - an invoice with no class on any line: the VAT is the recorded `item_tax_total + shipping_tax_total` and the per-sku split comes from the
 *     order's PERSISTED tax lines (rate never derived from tax over net), accepted only when it equals the recorded VAT to within one fil per
 *     taxed sku (the rounding of the per-line figures), which is then resolved deterministically; any other difference is not rounding.
 *
 * Anything Core cannot place exactly is returned as a refusal with a reason; the caller HOLDS the refund for a person (never sends it, never
 * dead-letters it, never adjusts a figure). The ERP keeps its own `refund_exceeds_invoice` and credit-note total rule as the backstop.
 */

/** Held refunds (outbox `held` rows with the reason as last_error_reason). None is ever released automatically (not in RELEASABLE_HOLDS, not in the release catalogue). */
export const REFUND_HOLD_REASONS = ["held_refund_basis_unrecorded", "held_refund_basis_unresolved", "held_refund_exceeds_invoice"] as const
export type RefundHoldReason = (typeof REFUND_HOLD_REASONS)[number]
export const isRefundHoldReason = (r: unknown): r is RefundHoldReason => (REFUND_HOLD_REASONS as readonly string[]).includes(r as string)

/** The order changed after it was invoiced (kept as its own reason: the posted invoice no longer matches the order's persisted tax lines). */
export const HELD_INVOICE_AMENDED = "invoice_amended"

export type RecordedLine = { sku: string; qty: number; price: number | string; tax_class?: string; rate?: string }
/** The stored `order.invoiced` row: `lines` from its payload, the totals from `meta.core`. */
export type RecordedInvoice = { lines: RecordedLine[]; item_tax_total?: unknown; shipping_tax_total?: unknown; expected_invoice_total?: unknown }
/** The order's persisted per-sku figures in fils, used ONLY for an invoice that recorded no class (never for a figure the invoice recorded). */
export type LiveTax = { bySku: Map<string, { net: number; tax: number; rate: string | null }>; hasTaxData: boolean }

export type Group = { sku: string; rate: string; cls: string | null; net: number; tax: number }
export type Basis = { groups: Group[]; net: number; tax: number; gross: number; classed: boolean; taxData: boolean; qtyBySku: Map<string, number> }
export type Refusal = { ok: false; reason: RefundHoldReason | typeof HELD_INVOICE_AMENDED; detail: string }
const refuse = (reason: Refusal["reason"], detail: string): Refusal => ({ ok: false, reason, detail })

export type PriorCredit = { sku: string; rate: string; net: number; tax: number }
export type RefundContext = {
  priors: PriorCredit[]
  /** An earlier refund of the order is itself held or unsplit (money may have moved without a recorded split): a person decides, nothing is guessed. */
  priorUnsplit: boolean
  returns: { sku: string; qty: number }[][]
  cancelled: boolean
  /** Earlier refunds that carried an explicit empty `tax_lines` (an invoice with no tax data): only their amount is known. Counted against the cap of an untaxed invoice; unresolvable beside tax data. */
  amountOnlyFils?: number
}
export const NO_CREDITS: RefundContext = { priors: [], priorUnsplit: false, returns: [], cancelled: false }

export type SplitLine = { sku: string; rate: string; taxable_amount: string; tax_amount: string }
export type SplitResult = { ok: true; tax_lines: SplitLine[] } | Refusal | { ok: false; reason: "invalid_amount"; detail: string }

/** Exact fils of a decimal string or a number that carries at most 3 decimals; null otherwise (never rounds). */
export function exactFils(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null
  let s: string
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null
    s = v.toFixed(3)
    if (Math.abs(Number(s) - v) > 1e-9) return null
  } else if (typeof v === "string") s = v.trim()
  else return null
  const m = /^(-?)(\d{1,12})(?:\.(\d{1,3}))?$/.exec(s)
  if (!m) return null
  const n = Number(m[2]) * 1000 + Number((m[3] ?? "").padEnd(3, "0"))
  return m[1] ? -n : n
}
export const decimalOf = (fils: number) => `${Math.floor(fils / 1000)}.${String(fils % 1000).padStart(3, "0")}`
const rateHundredths = (rate: string) => Math.round(Number(rate) * 100)

/**
 * `amount` split over `weights` (non-negative integers), exactly: floor shares, then the leftover fils one each to the largest remainders, ties to the
 * lowest index. Never gives a part more than its weight when `cap` is set. `null` when it cannot (amount above the cap, no weight).
 */
export function apportion(weights: number[], amount: number, cap?: number[]): number[] | null {
  const W = weights.reduce((s, w) => s + BigInt(w), BigInt(0))
  if (amount < 0 || (W === BigInt(0) && amount !== 0)) return null
  if (amount === 0) return weights.map(() => 0)
  const a = BigInt(amount)
  const shares = weights.map((w) => (BigInt(w) * a) / W)
  const rems = weights.map((w) => (BigInt(w) * a) % W)
  let left = Number(a - shares.reduce((s, x) => s + x, BigInt(0)))
  const order = weights.map((_, i) => i).filter((i) => rems[i] > BigInt(0)).sort((x, y) => (rems[y] > rems[x] ? 1 : rems[y] < rems[x] ? -1 : x - y))
  const out = shares.map(Number)
  for (const i of order) {
    if (left === 0) break
    if (cap && out[i] + 1 > cap[i]) continue
    out[i]++; left--
  }
  return left === 0 ? out : null
}

/** The basis of one invoice. `live` is read only for an invoice that recorded no class on any line. */
export function invoiceBasis(inv: RecordedInvoice | null | undefined, live?: LiveTax | null): ({ ok: true } & Basis) | Refusal {
  if (!inv || !Array.isArray(inv.lines) || !inv.lines.length) return refuse("held_refund_basis_unrecorded", "the invoice row records no lines")
  const wire: { sku: string; qty: number; net: number; cls: string | null; rate: string | null }[] = []
  const qtyBySku = new Map<string, number>()
  for (const l of inv.lines) {
    const price = exactFils(l.price)
    if (!l || typeof l.sku !== "string" || price === null || price < 0 || !Number.isInteger(l.qty) || l.qty <= 0) return refuse("held_refund_basis_unresolved", "an invoiced line has no exact price or whole quantity")
    const net = price * l.qty
    if (!Number.isSafeInteger(net)) return refuse("held_refund_basis_unresolved", "an invoiced line amount is out of range")
    wire.push({ sku: l.sku, qty: l.qty, net, cls: l.tax_class ?? null, rate: l.rate ?? null })
    qtyBySku.set(l.sku, (qtyBySku.get(l.sku) ?? 0) + l.qty)
  }
  const classed = wire.every((l) => l.cls)
  if (!classed && wire.some((l) => l.cls)) return refuse("held_refund_basis_unresolved", "the invoice states a class on some lines and not on others")
  const net = wire.reduce((s, l) => s + l.net, 0)

  // Groups: one per (sku, class, rate); the ERP credits a refund line against the invoice row found by (sku, rate).
  const groups: Group[] = []
  const at = new Map<string, number>()
  for (const l of wire) {
    if (l.net === 0) continue
    const rate = classed ? l.rate : null
    const key = `${l.sku}|${l.cls ?? "-"}|${rate ?? "-"}`
    const i = at.get(key)
    if (i === undefined) { at.set(key, groups.length); groups.push({ sku: l.sku, rate: rate ?? "", cls: l.cls, net: l.net, tax: 0 }) } else groups[i].net += l.net
  }
  if (!groups.length) return refuse("held_refund_basis_unrecorded", "the invoice has no amount")

  let vat: number
  let taxData: boolean
  if (classed) {
    taxData = true
    for (const g of groups) if (g.rate !== (g.cls === "standard" ? ERP_ACCEPTED_STANDARD_RATE : "0.00") || !["standard", "zero", "exempt"].includes(g.cls ?? "")) return refuse("held_refund_basis_unresolved", "a line carries a class or rate the invoice cannot have")
    const std = groups.map((g, i) => (g.cls === "standard" ? i : -1)).filter((i) => i >= 0)
    const stdNet = std.reduce((s, i) => s + groups[i].net, 0)
    vat = erpModelVatFils(stdNet)
    if (vat > 0) {
      const part = apportion(std.map((i) => groups[i].net * rateHundredths(groups[i].rate)), vat)
      if (!part) return refuse("held_refund_basis_unresolved", "the VAT cannot be placed on the standard lines")
      std.forEach((gi, k) => { groups[gi].tax = part[k] })
    }
  } else {
    const itemTax = exactFils(inv.item_tax_total), shipTax = exactFils(inv.shipping_tax_total), expected = exactFils(inv.expected_invoice_total)
    if (itemTax === null || shipTax === null || expected === null) return refuse("held_refund_basis_unrecorded", "the invoice row records no exact totals")
    vat = itemTax + shipTax
    if (net + vat !== expected) return refuse("held_refund_basis_unresolved", "the recorded invoice total is not its lines plus its recorded VAT")
    taxData = !!live?.hasTaxData
    if (vat === 0 && !taxData) return { ok: true, groups: groups.map((g) => ({ ...g, rate: "0.00" })), net, tax: 0, gross: net, classed, taxData: false, qtyBySku }
    if (!live) return refuse("held_refund_basis_unrecorded", "the invoice recorded no per-line tax and the order's tax lines were not loaded")
    const skuNet = new Map<string, number>()
    for (const g of groups) skuNet.set(g.sku, (skuNet.get(g.sku) ?? 0) + g.net)
    for (const [sku, n] of skuNet) if (live.bySku.get(sku)?.net !== n) return refuse(HELD_INVOICE_AMENDED, `the net of ${sku} is not the net that was invoiced`)
    for (const sku of live.bySku.keys()) if (!skuNet.has(sku) && (live.bySku.get(sku)!.net !== 0 || live.bySku.get(sku)!.tax !== 0)) return refuse(HELD_INVOICE_AMENDED, `${sku} is not on the invoice`)
    for (const g of groups) {
      const l = live.bySku.get(g.sku)!
      if (!Number.isFinite(l.net) || !Number.isFinite(l.tax)) return refuse("held_refund_basis_unresolved", `${g.sku} has a persisted amount that is not exact`)
      if (l.tax > 0 && (l.rate === null || l.rate === "mixed")) return refuse("held_refund_basis_unresolved", `${g.sku} was taxed with no single persisted rate`)
      g.tax = l.tax; g.rate = l.rate === null || l.rate === "mixed" ? "0.00" : l.rate
    }
    const placed = groups.reduce((s, g) => s + g.tax, 0)
    let d = vat - placed
    const taxed = groups.map((g, i) => i).filter((i) => groups[i].tax > 0).sort((x, y) => groups[y].tax - groups[x].tax || x - y)
    if (d !== 0) {
      if (!taxed.length || Math.abs(d) > taxed.length) return refuse("held_refund_basis_unresolved", `the persisted tax differs from the recorded VAT by ${decimalOf(Math.abs(d))}, which is not a rounding difference`)
      for (const i of taxed) { if (d === 0) break; const step = d > 0 ? 1 : -1; if (groups[i].tax + step < 0) continue; groups[i].tax += step; d -= step }
      if (d !== 0) return refuse("held_refund_basis_unresolved", "the recorded VAT cannot be placed on the taxed lines")
    }
  }
  // A (sku, rate) names ONE invoice row for the ERP: two groups with the same pair cannot be told apart in a credit.
  const pairs = new Set<string>()
  for (const g of groups) { const k = `${g.sku}|${g.rate}`; if (pairs.has(k)) return refuse("held_refund_basis_unresolved", `${g.sku} appears twice at rate ${g.rate}`); pairs.add(k) }
  const tax = groups.reduce((s, g) => s + g.tax, 0)
  return { ok: true, groups, net, tax, gross: net + tax, classed, taxData, qtyBySku }
}

/** What remains of every group's net (2i) and tax (2i+1) after earlier refunds, returns and a cancellation; a refusal when the credits cannot be placed on the invoice. */
export function remainingParts(basis: Basis, ctx: RefundContext): number[] | Refusal {
  if (ctx.priorUnsplit) return refuse("held_refund_basis_unresolved", "an earlier refund of this order is held or has no recorded split")
  const rem = basis.groups.flatMap((g) => [g.net, g.tax])
  if ((ctx.amountOnlyFils ?? 0) > 0) {
    if (basis.taxData) return refuse("held_refund_basis_unresolved", "an earlier refund of this order carried no split and the invoice recorded tax data")
    const take = apportion(rem, ctx.amountOnlyFils!, rem)
    if (!take) return refuse("held_refund_exceeds_invoice", "earlier refunds already exceed the invoice")
    take.forEach((t, k) => { rem[k] -= t })
  }
  const indexOf = (sku: string, rate: string) => basis.groups.findIndex((g) => g.sku === sku && g.rate === rate)
  for (const p of ctx.priors) {
    const i = indexOf(p.sku, p.rate)
    if (i < 0) return refuse("held_refund_basis_unresolved", `an earlier refund credited ${p.sku} at ${p.rate}, which the invoice does not carry`)
    rem[2 * i] -= p.net; rem[2 * i + 1] -= p.tax
    if (rem[2 * i] < 0 || rem[2 * i + 1] < 0) return refuse("held_refund_exceeds_invoice", `earlier credits of ${p.sku} already exceed the invoice line`)
  }
  if (ctx.cancelled) rem.fill(0)
  for (const lines of ctx.returns) {
    const bySku = new Map<string, number>()
    for (const l of lines) bySku.set(l.sku, (bySku.get(l.sku) ?? 0) + l.qty)
    for (const [sku, qty] of bySku) {
      const idx = basis.groups.map((g, i) => (g.sku === sku ? i : -1)).filter((i) => i >= 0)
      const ordered = basis.qtyBySku.get(sku) ?? 0
      if (!idx.length || !(ordered > 0)) return refuse("held_refund_basis_unresolved", `a return names ${sku}, which the invoice does not carry`)
      const q = Math.min(qty, ordered)
      const orig = idx.reduce((s, i) => s + basis.groups[i].net + basis.groups[i].tax, 0)
      // the returned value of the sku: its original gross x q / ordered, half up, exact (BigInt)
      const value = Number((BigInt(orig) * BigInt(Math.round(q * 1000)) * BigInt(2) + BigInt(ordered) * BigInt(1000)) / (BigInt(ordered) * BigInt(2000)))
      const parts = idx.flatMap((i) => [2 * i, 2 * i + 1])
      const take = apportion(parts.map((p) => rem[p]), value, parts.map((p) => rem[p]))
      if (!take) return refuse("held_refund_exceeds_invoice", `the returned value of ${sku} is above what remains of its invoice lines`)
      parts.forEach((p, k) => { rem[p] -= take[k] })
    }
  }
  return rem
}

/**
 * The refund's share of what REMAINS of the invoice (original per group, less earlier refunds, returns and a cancellation), each part exact. The
 * refund is spread over the remaining net and tax of every group by largest remainder, never above what remains of a part, so:
 *   - a refund of everything that remains reproduces the remainder to the fil, hence the refunds of one invoice, summed, equal its net, VAT and gross;
 *   - a refund above what remains is `held_refund_exceeds_invoice`;
 *   - a prior credit that is not a line of the invoice, or is larger than the line, is not resolvable (a person decides).
 */
export function refundSplit(basis: Basis, ctx: RefundContext, refundFils: number): SplitResult {
  if (!Number.isSafeInteger(refundFils) || refundFils <= 0) return { ok: false, reason: "invalid_amount", detail: "the refund amount is not a positive amount in fils" }
  const rem = remainingParts(basis, ctx)
  if (!Array.isArray(rem)) return rem
  const left = rem.reduce((s, x) => s + x, 0)
  if (refundFils > left) return refuse("held_refund_exceeds_invoice", `the refund ${decimalOf(refundFils)} is above what remains of the invoice (${decimalOf(left)})`)
  const share = apportion(rem, refundFils, rem)
  if (!share) return refuse("held_refund_basis_unresolved", "the refund cannot be split exactly over the invoice lines")
  // An invoice that recorded no tax at all (not VAT registered, or Core added none) is credited with an explicit empty list, as the contract says; the cap above still holds.
  const tax_lines: SplitLine[] = []
  if (!basis.taxData) return { ok: true, tax_lines }
  basis.groups.forEach((g, i) => {
    if (share[2 * i] === 0 && share[2 * i + 1] === 0) return
    tax_lines.push({ sku: g.sku, rate: g.rate, taxable_amount: decimalOf(share[2 * i]), tax_amount: decimalOf(share[2 * i + 1]) })
  })
  return { ok: true, tax_lines }
}

/** What the invoice still allows to be refunded in total, in fils (the cap the money side compares with), or the refusal that stops it being known. */
export function remainingFils(basis: Basis, ctx: RefundContext): number | Refusal {
  const rem = remainingParts(basis, ctx)
  return Array.isArray(rem) ? rem.reduce((s, x) => s + x, 0) : rem
}
