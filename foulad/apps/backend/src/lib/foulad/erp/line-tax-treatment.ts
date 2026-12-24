import { persistedTaxRate } from "./external-refund-event"

/**
 * Per-line tax treatment of `order.invoiced` (contracts issue 39, "per-line tax treatment on order.invoiced", proposal v1).
 *
 * Each invoiced line MAY carry `tax_class` (standard | zero | exempt) and `rate` (percent decimal string, 2 places), together or
 * not at all. They are derived from the order's PERSISTED Medusa tax lines, i.e. what the customer was actually charged, never
 * from current product data and never invented:
 *
 *   total rate of the persisted tax lines > 0                  -> standard, that rate
 *   tax lines present, every rate 0, code or name marks it     -> exempt, 0.00
 *   tax lines present, every rate 0, anything else             -> zero, 0.00
 *   no persisted tax line (business not VAT registered, or Core added none) -> unknown: neither field (Core never states a
 *   class it did not apply)
 *
 * OFF by default (SEDRA_ERP_LINE_TAX_CLASS); with the flag off the invoice is byte-identical to what it was. Held until ERP
 * confirms the two optional line fields (docs/contracts/erp-gateway.md). The product master (`product.upserted`) stays
 * `tax_class: standard`: Core has no product tax class (roadmap TXR-21), and the invoice line, not the item master, is the
 * authority for the class a sale was made under.
 */
export const LINE_TAX_CLASS_ENV = "SEDRA_ERP_LINE_TAX_CLASS"
export const lineTaxClassEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(String(env[LINE_TAX_CLASS_ENV] ?? "").trim())

/** Added to ORDER_FIELDS only when the flag is on. Medusa's order tax line has `code`, `description` and `rate` (no `name`). */
export const LINE_TAX_ORDER_FIELDS_EXTRA = [
  "items.tax_lines.code", "items.tax_lines.description", "items.tax_lines.rate",
  "shipping_methods.tax_lines.code", "shipping_methods.tax_lines.description", "shipping_methods.tax_lines.rate",
]

export const LINE_TAX_CLASSES = ["standard", "zero", "exempt"] as const
export type LineTaxClass = (typeof LINE_TAX_CLASSES)[number]
export type LineTaxTreatment = { tax_class: LineTaxClass; rate: string }

const EXEMPT_RE = /exempt/i

/** The treatment of one line from its persisted tax lines, or null (unknown: send neither field). Pure. */
export function lineTaxTreatment(taxLines: any[] | undefined | null): LineTaxTreatment | null {
  const lines = (Array.isArray(taxLines) ? taxLines : []).filter((t) => t && t.rate !== undefined && t.rate !== null)
  const rate = persistedTaxRate(lines)
  if (rate === null) return null
  if (/[1-9]/.test(rate)) return { tax_class: "standard", rate }
  const marked = lines.some((t) => EXEMPT_RE.test(String(t.code ?? "")) || EXEMPT_RE.test(String(t.name ?? "")) || EXEMPT_RE.test(String(t.description ?? "")))
  return { tax_class: marked ? "exempt" : "zero", rate: "0.00" }
}

/**
 * ERP capability mirror, NOT a Core rate: the only standard VAT rate the ERP template "Bahrain VAT 10% Sales" carries today
 * (sedra-erp endpoint/sedra_erp/events.py STANDARD_VAT_RATE). It is used only to HOLD an invoice whose persisted rate the ERP would
 * refuse for good (422 tax_treatment_mismatch). It never derives, substitutes or defaults a rate: the rate on the wire is always the
 * one persisted on the order by the Sedra VAT provider (modules/tax-sedra, lib/foulad/vat.ts). Update it when the ERP accepts more.
 */
export const ERP_ACCEPTED_STANDARD_RATE = "10.00"

/** Contract mirror of the two optional line fields: the first violated rule as `field: reason`, or null. */
export function lineTaxViolation(l: any, at: string): string | null {
  const hasClass = l.tax_class !== undefined, hasRate = l.rate !== undefined
  if (!hasClass && !hasRate) return null
  if (hasClass !== hasRate) return `${at}: tax_class and rate come together`
  if (!(LINE_TAX_CLASSES as readonly string[]).includes(l.tax_class)) return `${at}.tax_class: invalid`
  if (typeof l.rate !== "string" || !/^\d{1,3}\.\d{2}$/.test(l.rate)) return `${at}.rate: decimal string expected`
  // ERP: the rate must be the rate of the template of the class (standard 10.00, zero and exempt 0.00), else 422 tax_treatment_mismatch.
  if (l.rate !== (l.tax_class === "standard" ? ERP_ACCEPTED_STANDARD_RATE : "0.00")) return `${at}.rate: inconsistent with tax_class`
  return null
}

/**
 * Why an invoice with per-line treatments is HELD in Core instead of sent. Each is a state the ERP refuses for good (a permanent 422),
 * so Core keeps the invoice as a `held` outbox row with this reason (no event, nothing delivered) and a person decides. Core never
 * invents a VAT figure, never guesses one class for a group that has several, and never rewrites a rate.
 *
 *   held_unsupported_tax_rate  a line was taxed at a standard rate other than the one the ERP accepts (tax_treatment_mismatch)
 *   held_mixed_delivery_tax    delivery (one sku) would carry several treatments, or a classless group beside a classed one (line_tax_class_conflict)
 *   held_sku_tax_conflict      one item sku on several lines with different treatments (line_tax_class_conflict)
 *   held_total_drift           the total the ERP computes from these lines (erpModelTotalFils, rounding UNPROVEN) differs from what the customer was charged
 */
export const TAX_HOLD_REASONS = ["held_unsupported_tax_rate", "held_mixed_delivery_tax", "held_sku_tax_conflict", "held_total_drift"] as const
export type TaxHoldReason = (typeof TAX_HOLD_REASONS)[number]
export const isTaxHoldReason = (r: unknown): r is TaxHoldReason => (TAX_HOLD_REASONS as readonly string[]).includes(r as string)

type TreatedLine = { sku: string; tax_class?: string; rate?: string }

/** Mirror of the ERP's per-line rules over the FINAL lines of an invoice (sedra-erp events.py `_line_tax` and `_one_class_per_sku`): the hold reason, or null. */
export function invoiceTaxHold(lines: TreatedLine[], deliverySku: string): TaxHoldReason | null {
  for (const l of lines) if (l.tax_class === "standard" && l.rate !== ERP_ACCEPTED_STANDARD_RATE) return "held_unsupported_tax_rate"
  const seen = new Map<string, Set<string>>()
  for (const l of lines) {
    const k = l.tax_class ? `${l.tax_class}|${l.rate}` : "-"
    seen.set(l.sku, (seen.get(l.sku) ?? new Set<string>()).add(k))
  }
  let conflict: TaxHoldReason | null = null
  for (const [sku, kinds] of seen) if (kinds.size > 1) { if (sku === deliverySku) return "held_mixed_delivery_tax"; conflict = "held_sku_tax_conflict" }
  return conflict
}

/**
 * UNPROVEN ERP ROUNDING ASSUMPTION (Guardian #398 B1, owner decision 2026-12-22). Core MODELS the VAT the ERP books on an invoice whose every line
 * states its class: the standard-rated nets times the accepted rate, the WHOLE VAT row rounded ONCE to the fil, half up. Nothing in the ERP pins this
 * for exclusive invoices and no rounding-method setting was found, so a half-fil case (a standard net ending in 5 fils at 10 percent, for example
 * 1.005 -> 0.1005) may post one fil different on a real ledger. This model is the single place the assumption lives: the drift check at invoice time
 * (events.ts), the refund basis (refund-basis.ts) and the recorded-exchange expectations (fixtures/erp-exchange-line-tax.expect.json, half-fil cases
 * with `rounding_assumption: "unproven"`) all call it, so the ERP engineer can prove or disprove it on a real ledger by changing this one function.
 * Core's property specs reuse the same model and therefore CANNOT prove it. SEDRA_ERP_LINE_TAX_CLASS stays OFF until that bench run is recorded as evidence.
 */
export const ERP_VAT_ROUNDING_ASSUMPTION = "whole VAT row rounded once to the fil, half up (UNPROVEN on a real ledger)"
export function erpModelVatFils(standardNetFils: number): number {
  const rateHundredths = Math.round(Number(ERP_ACCEPTED_STANDARD_RATE) * 100)
  return Math.floor((standardNetFils * rateHundredths + 5000) / 10000)
}

/**
 * The invoice total in fils the ERP computes from these lines, for an invoice whose every line states its class (`null` when one does not:
 * the ERP then uses the item master, which Core does not model). The ERP posts net prices (Core sends no gross price) and computes the VAT
 * itself under the UNPROVEN rounding assumption of `erpModelVatFils`; zero and exempt lines add none.
 *
 * Core holds the invoice unless this equals what the customer was charged, summed from the order's components (item net plus tax, shipping net plus
 * tax), the figure the refund basis must reproduce. It is NOT compared with Medusa's `order.total` or `expected_invoice_total`: for the invoice the ERP
 * will post, the lines and this model are the authority, and the refund basis (refund-basis.ts) is built from them. On tax-inclusive prices the net of a
 * line is an irrational share of the gross, so rounding every line to fils and the VAT once can differ from the charge by a fil or two; a difference
 * would leave a receipt unallocated, or a full refund above the invoice total (permanent 422 `refund_exceeds_invoice`), so it is held.
 */
export function erpModelTotalFils(lines: { qty: number; price: number; tax_class?: string; rate?: string }[]): number | null {
  if (!lines.length || lines.some((l) => !l.tax_class)) return null
  let net = 0, standard = 0
  for (const l of lines) {
    const amount = Math.round(Math.round(l.price * 1000) * l.qty)
    net += amount
    if (l.tax_class === "standard") standard += amount
  }
  return net + erpModelVatFils(standard)
}
