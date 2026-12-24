import { buildRefundedEvent, erpContractViolation } from "../erp/events"
import { erpModelVatFils } from "../erp/line-tax-treatment"
import { REFUND_HOLD_REASONS, HELD_INVOICE_AMENDED, exactFils, invoiceBasis, refundSplit, remainingFils, type Basis, type PriorCredit, type RefundContext } from "../erp/refund-basis"
import { basisInputOf, fils, prng, randomOrder } from "./erp-mixed-tax-helpers"

/**
 * Property specs of the refund basis (owner decision 2026-12-22, item 1) over random mixes of 10 percent, zero and exempt lines, delivery, discounts and tax-inclusive
 * prices, seeded and reproducible (a failure prints its seed). Orders go through Medusa's own totals (erp-mixed-tax-helpers.ts); the invoice is produced by Core's REAL
 * invoice builder and the refund by Core's real refund builder.
 *
 * INDEPENDENT ORACLE. Core's allocator is not used to judge itself: `erpAccepts` below is a port of the ERP's acceptance rules for a refund credit note
 * (sedra-erp adapter `_refund_credit_note` and `tax_rates.closing_split`, PR #127 head 1f831fd9d3): the lines must name an invoice row by (sku, rate); the credit note
 * total is the sum of the lines and equals the refund; its VAT, as the ERP computes it on the credited nets, may differ from the stated VAT by no more than 0.005 plus a fil
 * per line; the invoice total is the cap on all credits; and the credit that closes the invoice must leave no fil of net or VAT behind. What the oracle does NOT prove is the
 * ERP's rounding of the INVOICE itself (the UNPROVEN model, B1): it takes the invoice figures Core recorded as given.
 */
type Inv = { rows: { sku: string; rate: string; net: number; tax: number }[]; net: number; vat: number; gross: number }
const invOf = (b: Basis): Inv => ({ rows: b.groups.map((g) => ({ sku: g.sku, rate: g.rate, net: g.net, tax: g.tax })), net: b.net, vat: b.tax, gross: b.gross })

function erpAccepts(inv: Inv, credited: { net: number; vat: number; gross: number }, amount: number, lines: any[]): string | null {
  if (credited.gross + amount > inv.gross) return "refund_exceeds_invoice"
  let net = 0, vat = 0, stdNet = 0
  for (const l of lines) {
    const row = inv.rows.find((r) => r.sku === l.sku && r.rate === l.rate)
    if (!row) return `tax_treatment_mismatch ${l.sku} ${l.rate}`
    if (!/^\d+\.\d{3}$/.test(l.taxable_amount) || !/^\d+\.\d{3}$/.test(l.tax_amount)) return "not exact 3-decimal strings"
    const n = fils(l.taxable_amount), t = fils(l.tax_amount)
    if (row.rate === "0.00" && t !== 0) return "tax on a zero-rated line"        // never credit VAT the invoice did not carry
    net += n; vat += t; if (row.rate !== "0.00") stdNet += n
  }
  if (net + vat !== amount) return "the credit note total differs from the refund amount"
  const erpVat = Math.floor((stdNet * 1000 + 5000) / 10000)   // what ERPNext computes on the credited nets at the invoice's 10 percent row (whole document, half up)
  if (Math.abs(erpVat - vat) > 5 + lines.length) return "the tax of tax_lines does not follow the invoice's tax treatment"
  // the credit that brings the credits up to the total leaves nothing behind
  if (credited.gross + amount === inv.gross && (credited.net + net !== inv.net || credited.vat + vat !== inv.vat)) return "closing credit leaves net or VAT behind"
  return null
}

const filsOfLines = (lines: any[]) => lines.reduce((a, l) => ({ net: a.net + fils(l.taxable_amount), vat: a.vat + fils(l.tax_amount) }), { net: 0, vat: 0 })
const HOLDS = [...REFUND_HOLD_REASONS, HELD_INVOICE_AMENDED] as string[]

function runSequence(seed: number, flag: boolean, stats: any) {
  const { order } = randomOrder(seed)
  const input = basisInputOf(order, { lineTaxClass: flag })
  if (!input) { stats.invoiceHeld++; return }
  const b = invoiceBasis(input.invoice, input.live)
  if (!b.ok) { expect(HOLDS).toContain(b.reason); stats.basisHeld++; return }
  stats.checked++
  const inv = invOf(b)
  // The recorded invoice reproduces its own lines to the fil, and its gross is net plus VAT.
  expect(b.net + b.tax).toBe(b.gross)
  expect(inv.gross).toBe(inv.rows.reduce((s, r) => s + r.net + r.tax, 0))
  if (flag && b.classed) expect(b.tax).toBe(erpModelVatFils(b.groups.filter((g) => g.cls === "standard").reduce((s, g) => s + g.net, 0)))
  if (b.gross <= 0) return
  // Random series of partial refunds to exhaustion, deducting earlier refunds line by line; the last one is exactly what remains.
  const r = prng(seed ^ 0x9e3779b9)
  const priors: PriorCredit[] = []
  const credited = { net: 0, vat: 0, gross: 0 }
  let steps = 0
  while (credited.gross < inv.gross) {
    const left = inv.gross - credited.gross
    const amount = steps >= 4 || r() < 0.25 ? left : 1 + Math.floor(r() * left)
    const ctx: RefundContext = { ...input.credits, priors: [...priors] }
    const ev: any = buildRefundedEvent({ id: `ref_${seed}_${steps}`, amount: amount / 1000, created_at: "2026-12-20T09:00:00Z" }, order.id, "bhd", { standalone: { basis: { ...input, credits: ctx } } })
    expect(ev.ok).toBe(true)
    if (!ev.ok) return
    expect(erpContractViolation(ev.event)).toBeNull()
    if (!b.taxData) { expect(ev.event.tax_lines).toEqual([]); credited.gross += amount; priors.push(); steps++; continue }
    const lines = ev.event.tax_lines
    expect(erpAccepts(inv, credited, amount, lines)).toBeNull()
    const f = filsOfLines(lines)
    credited.net += f.net; credited.vat += f.vat; credited.gross += amount
    for (const l of lines) priors.push({ sku: l.sku, rate: l.rate, net: fils(l.taxable_amount), tax: fils(l.tax_amount) })
    steps++
  }
  expect(credited.gross).toBe(inv.gross)
  if (b.taxData) {
    // Whatever the split, the credits of the whole invoice reproduce its net, VAT and gross, and each (sku, rate) its own figures.
    expect(credited.net).toBe(inv.net)
    expect(credited.vat).toBe(inv.vat)
    for (const row of inv.rows) {
      const mine = priors.filter((p) => p.sku === row.sku && p.rate === row.rate)
      expect(mine.reduce((s, p) => s + p.net, 0)).toBe(row.net)
      expect(mine.reduce((s, p) => s + p.tax, 0)).toBe(row.tax)
    }
    // Never above the eligible original amount: one more fil is held, whatever the credits so far.
    const after = invoiceBasis(input.invoice, input.live) as any
    expect(refundSplit(after, { ...input.credits, priors }, 1)).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
    expect(remainingFils(after, { ...input.credits, priors })).toBe(0)
  }
}

describe("a full refund of the whole eligible basis reconciles to the invoice, and cumulative refunds never exceed it", () => {
  const N = 700
  for (const flag of [true, false]) {
    describe(flag ? "per-line tax class ON (ERP model of the VAT)" : "no class on the lines (recorded VAT and persisted tax lines)", () => {
      const stats = { checked: 0, invoiceHeld: 0, basisHeld: 0 }
      it.each(Array.from({ length: N }, (_, i) => i + 1))("seed %i", (seed) => { runSequence(seed + (flag ? 0 : 50_000), flag, stats) })
      afterAll(() => { console.log(`refund basis stats (class ${flag ? "on" : "off"}): ${JSON.stringify(stats)}`); expect(stats.checked).toBeGreaterThan(N / 5) })   // eslint-disable-line no-console
    })
  }
})

describe("any discrepancy Core cannot resolve exactly is held with a reason, never adjusted", () => {
  const N = 400
  it.each(Array.from({ length: N }, (_, i) => i + 1))("seed %i", (seed) => {
    const { order } = randomOrder(seed + 90_000)
    const input = basisInputOf(order, { lineTaxClass: false })
    if (!input) return
    const base = invoiceBasis(input.invoice, input.live)
    if (!base.ok) return
    const taxedGroups = base.groups.filter((g) => g.tax > 0).length
    const liveTax = [...input.live!.bySku.values()].reduce((t, x) => t + x.tax, 0)
    // The recorded VAT disagrees with the persisted tax lines by more than the rounding of the taxed lines: not rounding, so held.
    const withVat = (vat: number) => ({ ...input.invoice!, item_tax_total: (vat / 1000).toFixed(3), shipping_tax_total: "0.000", expected_invoice_total: ((base.net + vat) / 1000).toFixed(3) })
    if (taxedGroups > 0) {
      expect(invoiceBasis(withVat(liveTax + taxedGroups + 1), input.live)).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
      // within the rounding of the taxed lines it is resolved, deterministically, to the recorded VAT exactly
      const near: any = invoiceBasis(withVat(liveTax + taxedGroups), input.live)
      expect(near.ok).toBe(true)
      expect(near.tax).toBe(liveTax + taxedGroups)
      expect(invoiceBasis(withVat(liveTax + taxedGroups), input.live)).toEqual(near)
    }
    // The recorded total is not the lines plus the recorded VAT.
    expect(invoiceBasis({ ...input.invoice!, expected_invoice_total: ((exactFils(input.invoice!.expected_invoice_total)! + 1) / 1000).toFixed(3) }, input.live)).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
    // An amended order, a missing invoice, an earlier refund that is held or names a line the invoice does not carry, a refund above what remains.
    expect(invoiceBasis({ ...input.invoice!, lines: input.invoice!.lines.map((l, i) => (i === 0 ? { ...l, qty: l.qty + 1 } : l)) }, input.live)).toMatchObject({ ok: false })
    expect(refundSplit(base, { ...input.credits, priorUnsplit: true }, 1)).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
    expect(refundSplit(base, { ...input.credits, priors: [{ sku: "GHOST", rate: "10.00", net: 1, tax: 0 }] }, 1)).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
    expect(refundSplit(base, input.credits, base.gross + 1)).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
    expect(refundSplit(base, { ...input.credits, cancelled: true }, 1)).toMatchObject({ ok: false, reason: "held_refund_exceeds_invoice" })
    expect(refundSplit(base, input.credits, 0)).toMatchObject({ ok: false, reason: "invalid_amount" })
  })

  it("priors from an older split (any distribution within the lines) are deducted: the remainder still reconciles exactly", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const { order } = randomOrder(seed + 120_000)
      const input = basisInputOf(order, { lineTaxClass: true })
      if (!input) continue
      const b = invoiceBasis(input.invoice, input.live)
      if (!b.ok || b.gross < 10) continue
      const r = prng(seed)
      const priors: PriorCredit[] = b.groups.map((g) => ({ sku: g.sku, rate: g.rate, net: Math.floor(r() * g.net * 0.7), tax: Math.floor(r() * g.tax * 0.7) })).filter((p) => p.net + p.tax > 0)
      const used = priors.reduce((s, p) => s + p.net + p.tax, 0)
      const left = remainingFils(b, { ...input.credits, priors }) as number
      expect(left).toBe(b.gross - used)
      if (left <= 0) continue
      const s = refundSplit(b, { ...input.credits, priors }, left) as any
      expect(s.ok).toBe(true)
      const f = filsOfLines(s.tax_lines)
      expect(f.net + f.vat).toBe(left)
      expect(priors.reduce((t, p) => t + p.net, 0) + f.net).toBe(b.net)
      expect(priors.reduce((t, p) => t + p.tax, 0) + f.vat).toBe(b.tax)
    }
  })

  it("every hold reason is a code, never free text, and none is ever a dead-letter reason", () => {
    for (const r of REFUND_HOLD_REASONS) expect(r).toMatch(/^held_refund_[a-z_]+$/)
  })
})
